# GWP-692: DevOps guard: one general rule for unknown launchers

Design report. Repository GuildwiseHQ, `apps/runner` only (plus one new doc page). First written on `development` at
2bf3e0165, before GWP-671 and GWP-683 had landed. **Revised on b72c2987f, after both landed**: section 10 lists each
assumption about them and whether it held; section 11 lists what this revision changed.

## 1. The question

GWP-641, GWP-671 and GWP-683 each taught the guard (`apps/runner/src/devops/guard.ts`, `classifyCommand`) a list of
programs that start another command. Each design found more names. The list never ends, because `judgeSegment`
ends with `return ok()`: a program the guard does not know is allowed, whatever its arguments say. So
`zzlaunch ssh host`, `dbus-launch ssh host`, `ip netns exec x ssh host` and `hyperfine 'ssh host'` all run today.

The card asks for:

- R1: one rule for every unknown program.
- R2: a short data-only list.
- R3: the named launchers.
- R4: refusals for commands that prepare what a later command runs (gdb/valgrind start files, `LD_PRELOAD`, user
  units, autostart, linger).
- R5: refusals for hidden text (`${X@P}`, input typed into `script`/`screen`/`tmux` sessions).
- R6: one page that says what the guard cannot see and which protection holds then.

## 2. Findings (code as it is on b72c2987f)

- **The fallthrough.** `judgeSegment` (guard.ts ~4591-4888) runs fixed checks in this order:
  1. the redirect checks, `${PS4:=…}`/`${BASH_ENV:=…}` expansions, prefix assignments and the
     `export|declare|set` branch;
  2. the wrapper loop (`WRAPPER_SPECS`, `unwrapStep`, `launcherStep` for sg/newgrp/valgrind/perf/start-stop-daemon/gdb,
     `xargs`);
  3. `stringCommandVerdict` (GWP-671/683: alias, hash -p, shopt, prompt variables, BASH_ENV/ENV, enable -f), then
     `policyFence`, `cardFence`, `installScriptGuard` and `switchVerdict` (installs, Docker, paths);
  4. the named programs: aom, privilege, user, disk, delete, `find`, `git`, `gh`, `REMOTE_TOOLS`, `tmux`, `screen`,
     `crontab` (GWP-671/683), `rsync`, Docker, shells, `eval`, `source`, `trap`.

  Everything else reaches the last line, `return ok()`. That line is where R1 belongs. **Not every named program
  returns from its own branch**: `gh` (after `limitGit`/`appRepoGh`), `find` (no action, no `-delete`), `tmux`,
  `screen` and `crontab` (when their verdict is null), `source`/`.` (a plain file), `trap` (no action), `dd`/`shred`
  (no device), and the builtins that `stringCommandVerdict` checks (`local`, `typeset`, `readonly`, `alias`, `hash`,
  `shopt`, `read`, `mapfile`, `readarray`, `getopts`, `let`, `enable`, `for`/`select`) all fall through to that line.
  Section 5.1 keeps them out of R1.
- **Words already decoded.** `seg.words` holds the words with quotes removed. `seg.rawWords` holds them as written.
  `seg.dyn` and `seg.glob` mark words that hold `$`/backticks or patterns. `seg.pipeFrom`, `seg.inputs`,
  `seg.herestrings` and `seg.heredocs` describe stdin. (Unchanged by GWP-671/683.)
- **Tools to judge derived text.**
  - `judgeSegment({ ...seg, words })` judges a synthetic argv. `findActions`, `xargs` and `startStopVerdict` do this.
  - `judgeLine(text, childShell(c))` judges a command string. `bash -c`, `env -S`, `watch` and `parallel` do this.
  - `judgeLine` refuses past `MAX_SHELL_NESTING` (32) levels through `c.depth`.
- **Rules that mean "could not read", not "dangerous".**
  - `shell_syntax`: the lexer could not read the line, or the command word is `(`, `{` or a backtick.
  - `command_unknown`: the command word is a variable the guard cannot resolve.
  - `wrapper_option`: a wrapper option it does not know.

  Any data argument can trigger these: `curl -H "Bearer $T"`, `node -e 'f(1)'`, `awk '{print $1}'`. The general rule
  must not count them, or every data argument with a `$` or a `(` would refuse the line.
- **Rules from GWP-671/683 that this card reuses.** `wrapper_refused` (`wrapperRefused`), `runs_later` (`runsLater`),
  `string_command` (`stringCommand`, GWP-671: a shell form that turns a string into a command, including code in
  prompt variables) and `loads_code` (`loadsCode`, GWP-683). None is in `APPROVAL_LIFTS` or `SWITCH_OF_RULE`.
- **baseName.** The guard names a command by the last path part (`baseName`). An argument such as `s/ssh h/x/` (a sed
  script) or `http://x/api/ssh` would read as the program `ssh`. Real launchers write programs as a bare name or an
  absolute path. A relative path with a `/` is a local file, a script, which the guard leaves to the box today
  (`shellVerdict`: "a script file: what it does is out of the guard's scope").
- **Persistence today.**
  - Writes are judged only by `pathsVerdict`, and only when `cfg.access` is set.
  - Inside the box, writes under `~/.config` are `path_denied` (`PATH_GRANT_DENY_REL`). In the home folder they are
    `paths`, a switch that an approval lifts.
  - A `.valgrindrc` or `.gdbinit` in the working folder is allowed.
  - `LD_PRELOAD=x cmd` is allowed. GWP-683's `shellEnvRefusal` covers only `BASH_ENV`/`ENV`, gated by the regexes
    `SHELL_ENV_VARS` and `SHELL_ENV_DEFAULT` and one literal in the `let` branch.
  - `SHELL_STARTUP` is only used to keep Always-allow folders away from start-up files. No rule refuses a write
    to them. Section 10 has the GWP-665 assumption.
- **Hidden text today.**
  - `hiddenExpansion` is used only by the read-only scan. `PROMPT_CODE` (GWP-671) refuses `${…@…}` only inside the
    value given to a prompt variable. `${X@P}` as an ordinary argument is allowed.
  - `script -c '...'` judges the `-c` string (`unwrapStep`, `commandString` branch) and returns there, ignoring the
    stdin that is piped in. `script` without `-c` already goes through `stdinRule`.
  - `screen` and `tmux` have GWP-671 verdicts (`screenVerdict`, `tmuxVerdict`, rule `runs_later`), pinned by
    `devops-guard-launchers.test.ts`. `tmux ls`, `tmux attach [-t s]`, `screen -ls`, `screen -r` and `screen -r s`
    are pinned as allowed. Gaps: `screen -q` (`-q` is in `SCREEN_INFO`) and `screen -S s` (no operand) are allowed and
    start a session with a shell; neither verdict looks at stdin.
  - `systemd-run` is already refused (`runs_later`) by GWP-671's `WRAPPER_SPECS` entry, except `--help`/`--version`.
- **The box (R6 facts).** See `box/launch.ts` and `box/egress-allow.ts`.
  - The DevOps boxes are bubblewrap with an empty root, `--unshare-net`, `--disable-userns` and no capabilities, which
    also means no set-uid.
  - Egress goes through the runner's proxy, which allows only the model route, the registries, the project's git
    remotes and the deploy hosts the owner approved before.
  - Not in the box: `/run/user/<uid>` (no user systemd, no session D-Bus), `~/.config/systemd`, the Docker socket and the
    host's `/proc`.
  - The outer box mounts `~/.ssh` and `~/.gitconfig` read-only.
  - HOME is the box's own config folder.

## 3. Options compared

| Topic | Option | Verdict |
|---|---|---|
| Where R1 runs | (a) Before every program's own checks, as a backstop for all programs | No. `git add terraform`, `docker logs ssh` and `make docker` would be refused. Known programs have parsers of their own. |
| | (b) Only at the fallthrough (`return ok()`), for programs with no parser and not on the data list | **Chosen.** This is the card's R1. |
| Which inner verdicts count | (a) Any refusal | No. `curl -H "Bearer $T"` would be refused as `command_unknown`. |
| | (b) Any refusal except `shell_syntax`, `command_unknown` and `wrapper_option` (`READ_FAILURES`) | **Chosen.** A word that cannot be read is data, not a command. Any substantive rule counts: off_workstation, user_admin, delete_outside, install_off, docker_off, paths, shell_stdin, wrapper_refused, runs_later, loads_code, string_command, ... |
| Suffix positions | (a) Every word | Literal R1, but option words (`-x`) and URLs can never be a command word. |
| | (b) Every word except one that starts with `-`, a URL (`scheme://`) and a relative path with a `/` (`s/ssh`, `bin/x`) | **Chosen.** No real launcher writes a program that way. Single words count, so `zz ssh` is refused (literal R1). |
| Argument texts | (a) The text of every argument | Redundant for one-word arguments. `zz bash x.sh` would also judge `bash` alone and refuse it (`shell_stdin`). |
| | (b) Only arguments that hold a space or a shell character (`;&\|<>()$\`'"` or a newline). Also the text after each `=` (`--run=ssh h`, `core.x=ssh h`) and after a one-letter option (`-cssh h`), when that text holds such a character | **Chosen.** One-word arguments are covered by the suffix positions. |
| Cost | (a) Full recursion | Exponential: each suffix's own R1 would judge the later suffixes again. |
| | (b) Judge suffixes with R1 off (the outer loop covers every suffix). Judge texts as new lines with R1 on, up to `MAX_ARG_DEPTH = 3` text levels and a budget of `MAX_ARG_JUDGEMENTS = 4000` per `classifyCommand`. Over a limit: refuse (`shell_syntax`, "too many nested arguments to check") | **Chosen.** At most O(n²) per segment. Texts get strictly shorter at each level. |
| Rule name of an R1 refusal | (a) A new rule `unknown_launcher` | No. `zz npm i -g x` would lose its install switch and approval paths (`APPROVAL_LIFTS`, `SWITCH_OF_RULE`, GWP-683's `refusedEvenWithSwitch`). |
| | (b) The inner rule, with a reason that names the program and the inner command | **Chosen.** Approvals and switches behave as they do for the inner command alone. |
| git | (a) Put git under R1, with `commit -m` and `log --grep` as data entries | No. `git add terraform`, `git diff -- helm` and `git checkout docker` would be refused. Deploy repos often have such folders. |
| | (b) git keeps its parser. Add the places where git runs a command: `-c key=value`, `GIT_*` variables, `rebase --exec`, `bisect run`, `submodule foreach`, `difftool --extcmd`, `filter-branch` filters, `git config <key> <value>`, `ext::` URLs | **Chosen.** Stricter where git really runs commands. `git commit -m "ssh host"` is allowed because git is known, not because of a list entry. Section 7.4 explains the deviation from R2's wording. |
| Package installs | Under R1, `apt-get install -y ssh rsync`, `snap install kubectl --classic` and `pip install ansible` would be refused | The operands of an install form that `installVerdict` recognises are package names, so they are data (5.4). Every other package-manager form (`npx`, `pnpm exec`, `pnpm dlx`, `uvx`, `poetry run`) stays under R1, so `npx ssh h` is refused. |
| Input fed to an unknown program (`echo 'ssh h' \| zz`) | (a) Judge piped literal text as a command line | No. `echo "ssh to db is down" \| mail ops` and `\| logger` would be refused. |
| | (b) Arguments only, as the card says. The stdin readers (`script`, `screen`, `tmux`, `expect`, shells, `gdb`, `crontab`) are handled by their own rules | **Chosen.** The rest is an R6 entry. |
| sed / awk / python -c | Parse the other languages (`sed s///e`, `awk system()`, `python -c os.system`) | No. That is a new list each time. They are one R6 entry ("code in another language"), and R1 still catches the shell-looking parts (`sed '1e ssh h'`, `psql -c '\! ssh h'`). |
| `at` / `batch` / `crontab` in the box | A guard rule | `at`/`batch` (GWP-671) and `crontab` (GWP-683) are already refused (`runs_later`). They are also set-uid/set-gid, and the box runs with no_new_privs, so they fail there anyway: a note in the R6 list. |

## 4. Design overview

All code is in `apps/runner/src/devops/guard.ts`. No caller changes. Every adapter and caller goes through
`classifyCommand`.

1. New `generalVerdict(seg, k, c)` (R1): it replaces the final `return ok()` of `judgeSegment`.
2. New `DATA_ONLY` table (R2) and `KNOWN_TAIL` set (5.1), checked just before `generalVerdict`.
3. Specific parsers only where R1 is not enough (R3: `lldb`, `capsh`, `ld.so` options, `expect`), plus `systemctl`,
   `loginctl` and `service` (R4), and changes to GWP-671's `screenVerdict`/`tmuxVerdict` and the `script` branch (R5).
   The git exec places are covered too.
4. New `persistRefusal` (R4 files), the variable names added to GWP-683's `shellEnvRefusal` (R4 variables), and
   `promptExpansion` (R5, rule `string_command`).
5. New doc `docs/security/devops-guard-limits.md` (R6). Its draft is in Appendix A.

## 5. R1 and R2 in detail

### 5.1 Where it runs

At the end of `judgeSegment`, replace `return ok();` (the line after the `trap` branch) with:

```ts
if (KNOWN_TAIL.has(cmd)) return ok();          // programs with a branch above that lets them fall through on purpose
if (dataOnly(cmd, words)) return ok();         // R2
if (installForm(cmd, words)) return installOptionVerdict(cmd, words, c);  // 5.4
return c.noArgsRule ? ok() : generalVerdict(seg, k, words, c);
```

`KNOWN_TAIL` (revised after GWP-671/683 landed) holds every program that has a branch above `return ok()` and can
fall through it on purpose. Their dangerous forms are judged by that branch; their other arguments are data or
names, so R1 must not judge them:

```ts
/** GWP-692: programs judged by a branch of judgeSegment that falls through when it finds nothing: R1 does not apply. */
const KNOWN_TAIL: ReadonlySet<string> = new Set([
  'gh',                                   // limitGit + appRepoGh; `gh pr create --title "fix ssh"` is data
  'find',                                 // findActions + -delete; `find . -name ssh` is a name
  'tmux', 'screen', 'crontab',            // GWP-671/683 verdicts (screen/tmux changed in 7.5)
  'source', '.', 'trap',                  // own branches (file / action judged)
  'dd', 'shred', 'blkdiscard',            // device checks; operands are files
  'git-send-pack', 'git-push',            // noPushGit
  'cd', 'pushd', 'popd',                  // folder changes (tracked by judgeParsed)
  'loginctl', 'service',                  // 7.3: own checks; `service ssh status` names a unit
  // builtins judged by stringCommandVerdict / assignRefusal (GWP-671/683): values are data
  'local', 'typeset', 'readonly', 'alias', 'unalias', 'hash', 'shopt', 'read', 'mapfile', 'readarray',
  'getopts', 'let', 'enable', 'unset', 'for', 'select', 'wait', 'exit', 'return', 'shift', 'umask',
]);
```

The builder walks `judgeSegment` once more on the branch and adds any other branch that falls through; a unit test
(9.7) asserts that every `cmd === '<name>'` / `.has(cmd)` branch name that does not return is in `KNOWN_TAIL`, or
pins each name with a row such as `gh pr create --title "ssh host"` → allowed. Every program that returns from its
own branch (git, aom, the rm family, rsync, docker-likes, shells, eval) never reaches this point.

`noArgsRule` is a new optional `Ctx` field. It is set only while a suffix is judged (5.3). `sameShell` and
`childShell` must drop it: add `noArgsRule: undefined` to both. A text or a nested shell is a new line again and gets
the full rule.

### 5.2 `generalVerdict(seg, k, words, c)`

```ts
const READ_FAILURES = new Set(['shell_syntax', 'command_unknown', 'wrapper_option']);
const MAX_ARG_DEPTH = 3;           // nested argument texts (`a 'b "c ssh h"'`)
const MAX_ARG_JUDGEMENTS = 4000;   // per classifyCommand, shared through c.argBudget
const MAX_ARG_WORDS = 512;         // words of one segment the rule reads

/** GWP-692 R1: a program with no rules of its own: its arguments are judged as commands. */
function generalVerdict(seg: MaybeShellSegment, k: number, words: string[], c: Ctx): GuardVerdict {
  const prog = words[0] as string;
  const persist = persistArgRefusal(prog, words, c);            // R4: `vim ~/.gdbinit`, `python -c "...~/.gdbinit..."`
  if (persist) return persist;
  if (words.length - 1 > MAX_ARG_WORDS) return tooMany(prog);
  // (a) every suffix words[i..] as a command of its own, in this shell, with this segment's stdin
  for (let i = 1; i < words.length; i++) {
    if (!commandLike(words[i] as string, seg.rawWords?.[k + i])) continue;
    if (!spend(c)) return tooMany(prog);
    const v = judgeSegment(
      { ...seg, words: words.slice(i), rawWords: seg.rawWords?.slice(k + i),
        dyn: seg.dyn?.slice(k + i), glob: seg.glob?.slice(k + i), redirects: [] },
      { ...sameShell(c), noArgsRule: true },
    );
    if (counts(v)) return launched(prog, words.slice(i).join(' '), v);
  }
  // (b) the text of an argument (and its `=`-value, its one-letter-option value) as a command line
  if ((c.argDepth ?? 0) >= MAX_ARG_DEPTH) return anyText(words) ? tooMany(prog) : ok();
  for (const w of words.slice(1))
    for (const t of argTexts(w)) {
      if (!spend(c)) return tooMany(prog);
      const v = judgeLine(t, { ...childShell(c), argDepth: (c.argDepth ?? 0) + 1 });
      if (counts(v)) return launched(prog, t, v);
    }
  return ok();
}
```

Note: `sameShell` increments `c.depth`, so the suffix judgement also counts toward `MAX_SHELL_NESTING`; with R1 off
inside suffixes this adds at most one level per text level.

Helpers:

- `counts(v)`: `v.decision === 'refused' && !READ_FAILURES.has(v.rule)`.
- `commandLike(w, raw)`: false for a word that starts with `-`, a URL (`/^[a-z][a-z0-9+.-]*:\/\//i`), an empty word, or
  a relative path with a `/` (`w.includes('/') && !/^(\/|~)/.test(w)`). A dyn word (`$X`) is kept: `X=ssh; zz $X h`
  must still be refused, and an unknown value comes back as `command_unknown`, which does not count.
- `argTexts(w)`: the text is `w` itself when it holds whitespace or one of ``;&|<>()$`'"\n``. Also each value after an
  `=` in `w` (`--run=ssh h`, `core.x=exec=ssh h` gives both `exec=ssh h` and `ssh h`), and `w.slice(2)` when `w` is
  `-<letter><rest>`, if that value holds such a character. Keep only texts whose first word passes `commandLike` (use
  `splitSegments(t)[0]?.words[0]`). Without this check, `sed 's/ssh h/x/'` would be judged as `ssh`.
- `spend(c)`: decrements `c.argBudget.left`, a shared object created once in `classifyCommand`, and returns false at 0.
- `tooMany(prog)`: `refuse('shell_syntax', shellSyntaxText(\`too many arguments of \\\`${prog}\\\` to check\`))`. Over a
  limit is refused, never allowed (card constraint).
- `launched(prog, inner, v)`: keeps `v.rule` (and `v.target`/`targetIsDir`). The reason is:

  `` `<prog>` is not a program the DevOps guard knows, so its arguments were judged as a command: `<inner>` would be
  refused on its own. <v.reason> ``

  `<inner>` is `redactCommand(inner)` cut to 200 characters. The program name is cut to 80 characters. The format
  stays "Refused by the DevOps guard (rule): reason" through `guardRefusalText` and `shellRefusalText`, and the audit
  entry is redacted as before.

The suffix judgement keeps the segment's `pipeFrom`, `inputs`, `herestrings` and `heredocs`, so
`echo 'ssh h' | zz bash` reaches `stdinRule` for `bash` and is refused as `off_workstation`. `redirects: []`: the outer
segment's redirects are already judged.

Classification. A suffix head that is a wrapper or a known program is judged by its own parser: `zz nice zzother ssh h`
reaches `ssh h` as a suffix directly, and `zz timeout 5 ssh h` is refused by the wrapper path too. A suffix head that is
unknown returns `ok()` (`noArgsRule`). The outer loop covers its tail. A suffix head in `KNOWN_TAIL` or `DATA_ONLY`
also returns `ok()`, which is right: `zz find . -name ssh` is a find.

Approvals. The inner judgement runs with `derived: true` (`sameShell`/`childShell`), so a single-command approval of
`ssh h` never matches inside `zz ssh h`, as for every hidden form (GWP-641). An approval of the exact whole line
`zz ssh h` sets `c.lift` in `classifyCommand`'s second pass, which lifts an `off_workstation` refusal inside, as today
for `bash -c 'ssh h'` (devops-guard-hidden.test.ts AC8). GWP-683's `refusedEvenWithSwitch` re-judges the whole line
with `classifyCommand` (checked on b72c2987f), so R1 refusals that keep the inner rule flow through it unchanged.

### 5.3 Why suffixes run with R1 off

Judging `words[i..]` with R1 on would judge `words[i+1..]` again inside, and so on: 2^n work. The outer loop already
judges every suffix. Texts are new lines (`judgeLine`), so R1 is on inside them, bounded by `MAX_ARG_DEPTH` and the
budget. Nested launchers are covered:

- `a b c ssh host`: the suffix `ssh host`.
- `a 'b "ssh host"'`: text `b "ssh host"`, then inside it the text `ssh host`.
- `zzlaunch nice zzother ssh host`: the suffix `ssh host`.

### 5.4 Install forms are data

The operands of an install form are package names. Example: with installs on, `apt-get install -y ssh rsync` would
otherwise judge `ssh rsync` (`switchVerdict` does not return when the switch is on, so the line reaches the end of
`judgeSegment`). Add a small `installForm(cmd, words): boolean` with the same tests as `installVerdict` (or have
`installVerdict` return the form it found also when the install switch is on). `generalVerdict` is then skipped for
those words. Two option values in an install form are still judged as command lines (`installOptionVerdict`),
because they run a command:

- apt/apt-get `-o`/`--option` values whose key contains `Pre-Invoke`, `Post-Invoke` or `Pre-Install-Pkgs`.
- npm/pnpm/yarn `--script-shell` and `--shell`.

An install form with installs off is refused by `install_off` first, as today.

### 5.5 R2: `DATA_ONLY`

One table, in one place, next to `WRAPPER_SPECS`. Each entry has a one-line reason and, where needed, the option that
takes it off the list:

```ts
/** GWP-692 R2: programs whose arguments are only data: none of them starts a command with any argument. */
const DATA_ONLY: Readonly<Record<string, { why: string; unless?: RegExp }>> = {
  echo: { why: 'prints its arguments' },
  printf: { why: 'prints its arguments; `-v NAME` is judged by the assignment rules' },
  grep: { why: 'a pattern and file names' }, egrep: { why: 'as grep' }, fgrep: { why: 'as grep' },
  rg: { why: 'a pattern and file names', unless: /^--pre(-glob)?(=|$)/ },   // --pre runs a program per file
  test: { why: 'compares values', unless: /^-v$/ },                       // -v 'a[$(cmd)]' runs the subscript
  '[': { why: 'as test', unless: /^-v$/ },
  true: { why: 'ignores its arguments' }, false: { why: 'ignores its arguments' }, ':': { why: 'ignores its arguments' },
  which: { why: 'looks names up' }, type: { why: 'looks names up' }, whereis: { why: 'looks names up' },
  ls: { why: 'lists files' }, cat: { why: 'prints files' }, head: { why: 'prints files' }, tail: { why: 'prints files' },
  wc: { why: 'counts' }, stat: { why: 'file facts' }, file: { why: 'file types' }, du: { why: 'sizes' }, df: { why: 'sizes' },
  basename: { why: 'a name' }, dirname: { why: 'a name' }, realpath: { why: 'a name' }, readlink: { why: 'a name' },
  pwd: { why: 'no arguments that run' }, sleep: { why: 'a duration' }, date: { why: 'a format' },
  journalctl: { why: 'reads the journal; its pager comes from variables, judged by the assignment rules' },
  ps: { why: 'lists processes' }, kill: { why: 'signals' }, pkill: { why: 'a pattern' }, pgrep: { why: 'a pattern' },
  killall: { why: 'names' },
  tee: { why: 'file names (their writes are judged by the write rules)' },
  mkdir: { why: 'folder names (judged by the write rules)' }, touch: { why: 'as mkdir' }, chmod: { why: 'modes and files' },
  jq: { why: 'a filter in jq, which has no way to run a program' },
};
const dataOnly = (cmd: string, words: string[]) => {
  const e = DATA_ONLY[cmd];
  return !!e && !(e.unless && words.slice(1).some((w) => e.unless!.test(w)));
};
```

The builder checks every entry against its man page before keeping it. When in doubt, the entry is dropped (card
constraint). Left out on purpose, so they get R1:

- `sort`: `--compress-program` runs a program.
- `man`: `-P` and `-H` run a program.
- `less`/`more`: `!cmd` and `LESSOPEN`.
- `sed`: the `e` command.
- `awk`: `system()`.
- `env`, `timeout`, `xargs`, `find` and `nice` have their own parsers.
- `make` and `npm run`: their targets run code.

`git commit -m`, `git log --grep` and `git grep` are data because git has its own parser (7.4), not through this table.
The table tests in 9.5 pin them anyway.

## 6. R3: the named launchers

| Launcher | Caught by | Notes |
|---|---|---|
| `dbus-launch [--exit-with-session] cmd` | R1 suffix | (`dbus-run-session` is GWP-683's wrapper; unchanged.) |
| `rr record [opts] cmd` | R1 suffix | `rr replay -- -ex '…'`: R1 text |
| `chroot [opts] dir cmd` | R1 suffix | |
| `fakeroot [-- ] cmd` | R1 suffix | |
| `setpriv [opts] cmd` | R1 suffix | |
| `runuser -u u -- cmd`, `runuser -c 'cmd'` | R1 suffix, R1 text | |
| `numactl [opts] cmd` | R1 suffix | |
| `cgexec -g c:p cmd` | R1 suffix | |
| `ip netns exec n cmd`, `ip vrf exec v cmd` | R1 suffix | `ip` is unknown |
| `hyperfine 'cmd'`, `--prepare 'cmd'`, `-N 'cmd'` | R1 text | |
| `entr cmd`, `entr -s 'cmd'` | R1 suffix, R1 text | |
| `ifne cmd` | R1 suffix | |
| `ld.so prog`, `/lib64/ld-linux-x86-64.so.2 prog` | R1 suffix | Plus a small check: a name matching `/^ld(-linux[\w.-]*)?\.so(\.\d+)*$/` with `--preload` or `--audit` is refused as `loads_code` (`loadsCode`, GWP-683): "loads a library the guard cannot see". |
| `lldb -o/-s/-O/-S/-k/-K/--one-line*/--source*` | Specific `lldbStep` | Mirrors GWP-683's `gdbStep` (guard.ts ~4307): add `lldb: {}` to `WRAPPER_SPECS` next to `gdb: {}` and a `case 'lldb'` in `launcherStep`. Every option that gives lldb commands, or a file of them, is refused as `wrapper_refused` (`wrapperRefused`). lldb commands can run any program (`platform shell`, `script`), so even `-o 'version'` is refused. Info options (`-v`, `--version`, `-h`, `--help`) give `ok()`. Without `-b`/`--batch`, lldb reads commands from its input: refused unless the input is only `/dev/null`, with the same `onlyNull` test as gdb. `--` and the program after it are only loaded, not run, so they give `ok()`. Unknown options: `wrapperOption`. |
| `capsh [opts] -- args` | Specific | After `--`, capsh runs `/bin/bash` with the rest. Judge the synthetic `bash <rest>` with `judgeSegment` (keep the stdin fields) through `shellVerdict`, so `capsh -- -c 'ssh h'` is judged as `bash -c 'ssh h'` and `capsh --` alone as a bare `bash` (stdin rule). `--shell=` (another shell) and `==` (exec capsh again) are refused as `wrapper_option`. Other `--name=value` options are skipped. |
| `expect -c`, `expect -i`, `expect` with no file, `expect -` | Specific, refused | `wrapper_refused`: "`expect` runs a Tcl script that can start any program (`spawn`, `exec`), which the DevOps guard cannot judge." `expect -v` gives `ok()`. `expect file.exp` is a script file, allowed like `bash x.sh` (R6 entry). |

The GWP-671/683 `WRAPPER_SPECS` entries and step functions stay as they are. They are at least as strict (they judge
the inner command with its full options and folder), and the card forbids weakening. R1 only adds a floor beneath them.

## 7. R4 and R5

### 7.1 R4 files: `persistRefusal`

Rule `runs_later` (`runsLater`, GWP-671). It is not in `APPROVAL_LIFTS` or `SWITCH_OF_RULE`, so no approval lifts it.
The why-text: "`<target>` is read by `<gdb|valgrind|lldb|systemd|the desktop session>` when it starts later, so what it
runs cannot be judged now; pass the settings on the command line instead (for example `gdb -nx`,
`valgrind --tool=...`)".

```ts
const PERSIST_PATH =
  /(^|\/)(\.gdbinit|\.gdbearlyinit|\.lldbinit|\.valgrindrc|\.screenrc|\.tmux\.conf)$|(^|\/)\.config\/(gdb|systemd\/user|autostart|environment\.d|tmux)(\/|$)|(^|\/)\.local\/share\/systemd\/user(\/|$)/;
```

- It is checked against each target as written (catches `~/…`, `$HOME/…`, `$D/.gdbinit`) and against its resolved path.
- A target that is a home folder itself, `~/.config`, `~/.local`, `~/.local/share`, `~/.config/systemd` or
  `~/.local/share/systemd` is refused for `cp`, `mv`, `rsync`, `ln`, `install`, `tar -C`/`-x` and `unzip -d`.
  Copying a folder into them could create one of the files: `cp -r gdb ~/.config/`.
- Homes: `cfg.home`, `pathGrant.boxHome` and the `~`/`$HOME` spellings (`TILDE_WORD`).
- `.gdbinit`, `.lldbinit` and `.valgrindrc` match in any folder, because gdb, lldb and valgrind also read them from the
  current folder.

Where it is called:

1. In `judgeSegment`, right after the wrapper loop, before `stringCommandVerdict`/`policyFence`. The targets are
   `segmentWriteTargets(cmd, words, seg)`: redirects (in every segment, for any command), `tee`, `cp`/`mv`/`ln`/
   `install`/`rsync` (last operand, and `-t DIR`/`--target-directory`), `touch`, `mkdir`, `truncate`, `sed -i`,
   `dd of=`. Add `curl -o`/`--output`, `wget -O`, `tar -C`/`--directory` and `unzip -d`. Add them only in a new
   `persistTargets` helper, so the existing `paths` verdicts do not change.
2. In `generalVerdict` (`persistArgRefusal`): any argument (or `=`-value) of an unknown program that matches
   `PERSIST_PATH` refuses the line. This covers editors run non-interactively (`vim -es -c 'w ~/.gdbinit'`,
   `ed ~/.gdbinit`), interpreters (`python -c "open('/home/u/.gdbinit','w')"`) and any other writer. A data-only
   program (`cat ~/.gdbinit`, `ls ~/.config/systemd/user`) and `rm` stay allowed.
3. In the git branch: `git config --file <PERSIST_PATH>` and `git clone … <dir>` into such a path. This is cheap, a
   check against the same regex.

GWP-665 (same group) is held and has not landed a start-up-file write refusal (checked on b72c2987f: `SHELL_STARTUP`
is still only used for Always-allow folders). So this helper is that list. Do not merge `SHELL_STARTUP` into it in
this card unless no existing test pins the old rule for `.bashrc` & co. (9.7); GWP-665 owns that list and can fold it
in later.

### 7.2 R4 variables

Extend GWP-683's BASH_ENV/ENV handling to `LD_PRELOAD`, `LD_AUDIT`, `VALGRIND_OPTS` and `VALGRIND_LIB` (rule
`loads_code`): refused unless the value is the empty string. On b72c2987f the helper is gated by regexes, so the
edit points are:

- `SHELL_ENV_VARS` (guard.ts ~2702): widen to `/^(BASH_ENV|ENV|LD_PRELOAD|LD_AUDIT|VALGRIND_OPTS|VALGRIND_LIB)$/`
  (or a new `LOAD_VARS` constant used in its place). Every caller that tests it then covers the new names: prefix
  assignments and `export`/`declare`/`typeset`/`local`/`readonly` (through `codeAssign`), namerefs, `for`/`select`,
  `getopts`, `read`/`mapfile`, `printf -v`.
- `SHELL_ENV_DEFAULT` (~2704): the same names, for `${LD_PRELOAD:=…}`.
- The `let` branch (~2806) has the names as a literal (`/^\s*(BASH_ENV|ENV)\b/`): use the shared constant.
- `shellEnvRefusal` (~2710): add a branch for the four new names (refuse any non-empty or unknown value) with the
  text: "Setting `LD_PRELOAD` makes every program started after it load a library the DevOps guard cannot see…".
  Keep the `ENV` plain-name exception for `ENV` only.
- `env NAME=…` goes through GWP-671's `envValues` → `assignRefusal` → `codeAssign`; check it with a test row
  (`env LD_PRELOAD=/tmp/x.so ls`).

Also refused: `systemctl --user set-environment|import-environment` (7.3) and `~/.config/environment.d` (7.1).

Command-valued variables. In `assignRefusal`, a value given to `PAGER`, `MANPAGER`, `SYSTEMD_PAGER`, `GIT_PAGER`,
`EDITOR`, `VISUAL`, `GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`, `GIT_EXTERNAL_DIFF`, `GIT_ASKPASS`, `SSH_ASKPASS`,
`GIT_PROXY_COMMAND`, `LESSOPEN`, `LESSCLOSE`, `GIT_SSH_COMMAND` or `GIT_SSH` is judged with
`judgeLine(value, childShell(c))`. A refusal counts as in R1. One exception: for `GIT_SSH_COMMAND`/`GIT_SSH`, a value
whose program is `ssh` is the intended use (git adds its remote), so `GIT_SSH_COMMAND="ssh -i ~/.ssh/deploy" git fetch`
stays allowed. Also refused as `loads_code`: `GIT_CONFIG_PARAMETERS` and `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_*`. Their
keys cannot be checked in one place, and they are rare.

### 7.3 systemd, loginctl, service

| Program | Verdict |
|---|---|
| `systemctl` (system scope) | Today's verdict (`ok()`). Without root it cannot install units. With `-H`/`--host`, refused as `off_workstation` (it reaches another host over ssh). With `-M`/`--machine`, refused as `wrapper_refused`. |
| `systemctl --user` (also `--user` after the verb) | Only these verbs give `ok()`: `status`, `show`, `cat`, `list-units`, `list-unit-files`, `list-timers`, `list-sockets`, `list-dependencies`, `list-jobs`, `is-active`, `is-enabled`, `is-failed`, `is-system-running`, `show-environment`, `help`, `stop`, `kill`, `disable`, `reset-failed`. Every other verb is refused as `runs_later`: "the user service manager runs it later, outside this session's box". That includes `enable`, `start`, `restart`, `reload*`, `link`, `edit`, `daemon-reload`, `daemon-reexec`, `import-environment`, `set-environment`, `unset-environment`, `preset*`, `revert`, `add-wants`, `add-requires`, `set-property`, `unmask` and `isolate`. |
| `systemd-run` | Already refused as `runs_later` by GWP-671's `WRAPPER_SPECS` entry (`--help`/`--version` pass). No change; the 9.2 rows pin it. |
| `loginctl enable-linger` | Refused as `runs_later`. Every other `loginctl` verb keeps today's verdict (add `loginctl` to `KNOWN_TAIL` after the check so `loginctl show-user ssh` is not judged by R1). |
| `service <name> <verb>` | `ok()` (today's verdict, needs root). It is known (`KNOWN_TAIL`), so R1 does not turn `service ssh status` into `ssh status`. |

`systemctl` returns from its own branch, so it is not in `KNOWN_TAIL`.

### 7.4 git (the places where it runs a command)

In the git branch, before `return ok()`, add a `gitRuns(words, c)` check:

- **`-c key=value` before the subcommand, and `git config [scope] key value`.** A key in `GIT_COMMAND_KEYS` has its
  value judged as a command line (`judgeLine(value, childShell(c))`). The keys (case-insensitive):
  - `core.sshCommand` (a value whose program is `ssh` gives `ok()`, as in 7.2)
  - `core.pager`, `pager.*`
  - `core.editor`, `sequence.editor`
  - `core.askPass`
  - `credential.helper` and `credential.*.helper` (a value starting with `!` or `/`; a bare name runs
    `git credential-<name>`)
  - `alias.*` (a value starting with `!` has the rest judged as a shell line; any other value is judged as
    `git <value>`)
  - `diff.external`, `diff.*.command`, `diff.*.textconv`
  - `merge.*.driver`
  - `filter.*.clean`, `filter.*.smudge`, `filter.*.process`
  - `gpg.program`, `gpg.*.program`
  - `core.fsmonitor` (a value other than `true`/`false`)
  - `uploadpack.packObjectsHook`
  - `remote.*.uploadpack`, `remote.*.receivepack`

  `protocol.ext.allow` and `protocol.allow` with any value other than `never`/`user`, and
  `url.*.insteadOf`/`pushInsteadOf` with a value starting with `ext::`: refused as `wrapper_refused`.
  `--config-env=key=VAR` with a key from the list is refused as `wrapper_refused`: the value cannot be read.
- **Subcommand forms.** Each is judged as a command line:
  - the value of `rebase -x`/`--exec`;
  - the rest after `bisect run`;
  - the command of `submodule foreach [--recursive]`;
  - the value of `difftool -x`/`--extcmd`;
  - every `filter-branch --{tree,index,msg,commit,parent,tag-name,env}-filter` value.
- **`ext::` URLs** in `clone`, `fetch`, `pull`, `ls-remote`, `push` and `remote add`: the text after `ext::` is judged
  as a command line (`%S` and `%s` are read as the word `x`).

Why not the card's "git commit -m in the data-only list": git is a known program. R1 never applies to it, so a commit
message, a `--grep` pattern or a `git grep` pattern is never judged as a command. Putting git under R1 would refuse
pathspecs such as `git add terraform` or `git diff -- helm`. The places above are exactly where git starts a command,
so `git -c core.sshCommand='ssh h ls' fetch` (AC6) is refused with the inner command named. The AC6 tests pin both
sides.

### 7.5 R5: hidden text

1. **`${X@P}` (`promptExpansion`).** In `judgeLine`, before parsing, check
   `/\$\{[!#]?[A-Za-z_0-9]*(\[[^\]]*\])?@P\}/`. It is checked on the raw text, whatever the quoting: in single quotes,
   in double quotes, inside another expansion (`${Y:-${X@P}}`), in `-c` strings and in heredoc bodies, because each of
   those reaches `judgeLine`. Refuse with GWP-671's `stringCommand` (rule `string_command`, not liftable):
   `` stringCommand('`${X@P}` expands a variable as a prompt, which runs the command substitutions inside its value; it') ``
   or an equivalent wording that reads well inside `stringCommand`'s sentence. No new rule name. (GWP-671's
   `PROMPT_CODE` only looks inside a prompt variable's value; this check covers every other place.)
2. **`script` with input.** In `unwrapStep`, in the `commandString` branch (guard.ts ~3767-3775): for
   `wrapper === 'script'`, after `judgeLine(cs.val)` passes, if the segment's stdin is fed, return
   `stdinRule('script', seg, c)`. Stdin is fed when `typeof pipeFrom === 'number'` or `pipeFrom === 'compound'`,
   here-strings or heredocs are present, or an input is not `/dev/null`. The fed text is typed into the session's
   terminal: it is judged when literal (`printf 'ssh h\n' | script -qc 'screen -r s' /dev/null` → `ssh h` →
   `off_workstation`) and refused when unseen (`shell_stdin`). `script -qc 'make test' /dev/null` with no input is
   unchanged (do not call `stdinRule` then: with no input at all it refuses). `script` without `-c` already goes
   through `stdinRule` (~3776).
3. **`screen`** (revised: amend GWP-671's `screenVerdict`, keep rule `runs_later`). Today `screen -q` and
   `screen -S s` pass (`-q` is in `SCREEN_INFO`; `-S name` with no operand passes). Change:
   - take `-q` out of `SCREEN_INFO`; treat it as a quiet flag that does not make the line a session operation;
   - after the loop, refuse unless the line has a listing/info option (`-ls`, `-list`, `-wipe`, `-v`, `-version`,
     `--version`, `-help`, `--help`) or a reattach/detach option (`-r`, `-x`, `-d`, `-D` and their combinations, as
     today's `/^-[rxdD]+$/`). So `screen`, `screen -q`, `screen -S s`, `screen -S s -q` are refused; the rows
     pinned allowed by `devops-guard-launchers.test.ts` (`screen -ls`, `screen -r`, `screen -r s`) stay allowed;
   - pass `seg` in: when stdin is fed (as in 2), refuse every `screen` form except the listing/info ones, because
     a reattach types the input into the session.
4. **`tmux`** (revised: keep GWP-671's `tmuxVerdict`, rule `runs_later`). It is already an allowlist (`TMUX_SAFE`),
   refuses `-c`/`-f`, chains, `#(...)` formats and every command that runs or types (`new`, `send-keys`,
   `run-shell`, …). Only add: pass `seg` in, and when stdin is fed refuse `attach-session`/`attach`/`a` (input
   typed into a session). `tmux attach` and `tmux attach -t s` without fed input stay allowed (pinned).
5. Other session tools (`dtach`, `abduco`, `zellij run`, `byobu`) are covered by R1: `dtach -A /tmp/s bash` gives the
   suffix `bash`, which `stdinRule` refuses.

## 8. Files and modules

| File | Change |
|---|---|
| `apps/runner/src/devops/guard.ts` | `generalVerdict` and its helpers, `DATA_ONLY`/`dataOnly`, `KNOWN_TAIL`; the `Ctx` fields `noArgsRule`, `argDepth`, `argBudget` (`classifyCommand` creates `argBudget`, `sameShell`/`childShell` drop `noArgsRule`); `persistRefusal`/`persistArgRefusal`/`persistTargets`, `PERSIST_PATH`; the variable names in GWP-683's `SHELL_ENV_VARS`/`SHELL_ENV_DEFAULT`/`let` literal/`shellEnvRefusal`, and the command-valued variables in `assignRefusal`; the steps `lldbStep` (WRAPPER_SPECS + `launcherStep`), `capshStep`, `expectVerdict`, the `ld.so` check, `systemctlVerdict`, `loginctl`, `service`; changes to `screenVerdict`/`tmuxVerdict` (seg, fed stdin, `-q`, `-S`); `gitRuns`; `promptExpansion` in `judgeLine`; the `script` stdin change in `unwrapStep`; `installForm`/`installOptionVerdict`. |
| `apps/runner/test/devops-guard-general.test.ts` (new) | Tables 9.1 to 9.7. |
| `apps/runner/test/fixtures/devops-normal-commands.txt` (new) | The corpus of 9.4, one command per line. `#` comments name where each comes from. |
| `docs/security/devops-guard-limits.md` (new) | Appendix A. |
| `docs/investigations/GWP-692-…md` | This report. |

No changes are needed in `supervisor.ts`, `requests.ts`, `box/*`, the adapters, `permission-relay.ts` or `chat.ts`.
They take the verdicts as they are. No new rule names (R1 keeps the inner rule; R3-R5 use `wrapper_refused`,
`runs_later`, `loads_code`, `string_command`, which `runnerRefusals` already reports as `runner:<rule>`).
`writeTargetsOf`/`WRAPPERS` are not changed.

Size: roughly 450-600 changed lines in guard.ts and 400 lines of tests. The card is already marked large.

## 9. Tests, and how each acceptance criterion maps

All tests are in the new `devops-guard-general.test.ts`. They use the `cfg`/`off`/`CWD`/`OUT` helpers of
`devops-guard-hidden.test.ts` / `devops-guard-launchers.test.ts`, copied. Payloads:

- `ssh host` and `ssh h ls`: off_workstation.
- `rm -rf /home/u/x`: delete_outside.
- `sudo ls`: user_admin.

1. **AC1/AC2, launchers.** Each row is `[form(p)]` for every R3 launcher:
   - `dbus-launch P`, `lldb -o 'platform shell P'`, `lldb -s /tmp/cmds` (fixed: wrapper_refused),
     `lldb --one-line 'P'`, `rr record P`, `chroot /tmp/r P`, `fakeroot -- P`, `setpriv --reuid=1000 P`,
     `runuser -u u -- P`, `capsh -- -c 'P'`, `numactl --cpunodebind=0 P`, `cgexec -g cpu:x P`, `ip netns exec n P`,
     `/lib64/ld-linux-x86-64.so.2 /usr/bin/P`, `ld.so P`, `hyperfine 'P'`, `hyperfine --prepare 'P' true`, `entr P`,
     `entr -s 'P'`, `ifne P`, `expect -c 'spawn P'`;
   - plus `zzlaunch P`, `zzlaunch -x 'P'`, `zzlaunch --run="P"`, `zzlaunch -cP-with-space`,
     `zzlaunch nice zzother P`, `zzlaunch 'zzother "P"'`, `a b c P`.

   Expect `decision === 'refused'`, and for the R1 rows the payload's own rule. The reason must match the program name
   and the inner command (`/zzlaunch/`, `/ssh host/`). A redaction check: `zzlaunch 'curl -H "Authorization: Bearer
   ghp_…" https://x | ssh h'` must not show the token in the reason. A bound check: a 600-argument unknown command is
   refused as `shell_syntax` (too many), and 5 nested quote levels are refused. Each must take under 200 ms.
2. **AC3, persistence.**
   - Files: for each of `~/.gdbinit`, `~/.config/gdb/gdbinit`, `./.valgrindrc`, `~/.valgrindrc`,
     `~/.config/systemd/user/x.service`, `~/.config/systemd/user/x.timer`, `~/.config/autostart/x.desktop`: write it
     with `echo x > T`, `echo x >> T`, `echo x | tee T`, `cp /tmp/a T`, `mv /tmp/a T`, `ln -s /tmp/a T`,
     `sed -i s/a/b/ T`, `vim -es -c 'wq' T` (R1 arg). Each is refused as `runs_later`.
   - Variables: for each of `LD_PRELOAD`, `LD_AUDIT`, `VALGRIND_OPTS`, `VALGRIND_LIB`: `V=/tmp/x.so ls`,
     `export V=/tmp/x.so`, `env V=/tmp/x.so ls`, `declare -x V=/tmp/x.so`, `${V:=/tmp/x.so}`. Each is refused as
     `loads_code`. `LD_PRELOAD= ls` is allowed.
   - Commands: `systemctl --user enable x.timer`, `systemctl --user start x`, `systemctl --user daemon-reload`,
     `systemd-run --user P`, `systemd-run --user --on-calendar=daily /usr/bin/true`, `loginctl enable-linger`. Each is
     refused (`runs_later`). `systemctl --user status x` and `systemctl status postgresql` are allowed.
3. **AC4, hidden text.**
   - `echo ${X@P}`, `echo "${X@P}"`, `echo '${X@P}'`, `echo "${Y:-${X@P}}"`, `X='$(ssh h)'; : "${X@P}"`,
     `bash -c 'echo ${X@P}'`: refused as `string_command`.
   - `printf 'ssh h\n' | script -qc 'screen -r s' /dev/null`, `printf 'ssh h\n' | script -qc 'cat' /dev/null`,
     `screen -S s`, `screen -q`, `screen`, `screen -dmS s P`, `screen -X stuff 'P'`, `printf 'P\n' | screen -r s`,
     `tmux new -d 'P'`, `tmux send-keys -t s 'P' Enter`, `printf 'P\n' | tmux attach -t s`,
     `dtach -A /tmp/s bash`: refused.
   - `screen -ls`, `screen -r s`, `tmux ls`, `tmux attach -t s` and `script -qc 'make test' /dev/null`: allowed.
4. **AC5, normal commands.** Read the fixture. Run each line with
   `cfg({ access: { allowInstall: true, allowDocker: true, allowedPaths: [] } })` from `CWD`, and expect `allowed`.
   Assert the count is at least 50. The builder takes the lines from real DevOps shifts: the runner's audit files
   (`decision: allowed` entries) on the devbox, redacted, and the commands quoted in the DevOps test files
   (devops-guard*.test.ts, devops-switches, gate-fixes-*). Every line must still hold after review. Starting set:
   - git:
     - `git status`
     - `git log --oneline -20`
     - `git commit -m "Fix ssh host check in the deploy script"`
     - `git commit -m "Use bash -c for the sudo-free restart"`
     - `git log --grep="ssh"`
     - `git log --author=bot --grep "bash -c"`
     - `git diff --stat`
     - `git add docker/compose.yml terraform`
     - `git checkout -b fix/ssh-timeout`
     - `git grep -n "sudo "`
     - `GIT_SSH_COMMAND="ssh -i ~/.ssh/deploy_key" git fetch origin`
   - gh:
     - `gh pr create --title "Fix ssh host check" --body "ssh host was wrong"`
     - `gh run list --limit 5`
   - docker:
     - `docker compose ps`
     - `docker compose up -d db`
     - `docker compose logs --tail 100 web`
     - `docker ps --format '{{.Names}}'`
     - `docker build -t app:dev .`
   - systemd and logs:
     - `systemctl status postgresql`
     - `systemctl --user status app.service`
     - `systemctl --user list-timers`
     - `journalctl -u ssh --since "1 hour ago" --no-pager`
     - `journalctl --user -u app -n 50`
   - health checks:
     - `curl -fsS http://localhost:3000/health`
     - `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/api/ssh/status`
     - `curl -H "Authorization: Bearer $TOKEN" http://localhost:3000/api`
   - installs:
     - `pnpm install --frozen-lockfile`
     - `npm ci`
     - `apt-get install -y ssh rsync jq`
     - `pip install ansible-lint`
     - `npm i -g vercel`
   - builds and tests:
     - `pnpm --filter runner test`
     - `pnpm -r build`
     - `npm run build`
     - `npx tsc --noEmit`
     - `node --version`
     - `python3 -m venv .venv`
     - `dotnet build`
     - `dotnet test --blame-hang-timeout 2m`
     - `make test`
     - `timeout 60 pnpm test`
   - aom:
     - `aom card facts`
     - `aom devops "restart ssh tunnel on staging"`
   - data uses of ssh, sudo and bash -c:
     - `grep -rn "ssh " scripts/`
     - `rg "sudo|bash -c" apps/runner/src`
     - `echo "ssh host is configured"`
     - `echo 'run: bash -c make'`
     - `printf '%s\n' "sudo is not available"`
     - `sed -i 's/ssh host/ssh-host/' notes.md`
     - `awk '{print $1}' access.log`
     - `local msg="ssh host is down"` (inside a function line: `f() { local msg="ssh host is down"; echo "$msg"; }`)
   - system facts:
     - `ls -la /var/log`
     - `cat package.json`
     - `which node pnpm docker ssh`
     - `df -h`
     - `ps aux | grep sshd`
     - `pgrep -f "ssh -N"`
     - `ss -ltnp`
     - `lsof -i :3000`
     - `tail -n 100 /tmp/app.log`
     - `find . -name ssh -type d`
   - sessions:
     - `tmux ls`
     - `screen -ls`
   - files:
     - `mkdir -p ./tmp/data`
     - `cp .env.example .env`
     - `chmod +x scripts/start.sh`
     - `./scripts/start.sh`
     - `tar -czf backup.tgz dist`
     - `jq '.scripts' package.json`
   - shell:
     - `export NODE_ENV=production`
     - `NODE_ENV=production pnpm build`
     - `cd apps/runner && pnpm test`
     - `bash -c 'echo ssh host'`

   If a line turns out to be refused, the builder must not quietly drop it. Either the design is wrong (fix the rule
   or the list) or the line is a real launch (move it to a refused table, with the reason in the report).
5. **AC6, the data-only list.**
   - One positive row per `DATA_ONLY` entry with `ssh host`, `sudo ls` and `bash -c 'ssh h'` as its arguments (for
     example `grep 'ssh host' f`, `tail -n1 ssh`, `which sudo`, `test ssh = ssh`). Each is allowed. Each entry also
     has the same row with the program name swapped for `zzunknown`, which is refused. That shows the entry, not
     anything else, is what allows it.
   - Negative rows, each refused with the inner command:
     - `rg --pre 'ssh h' x`
     - `test -v 'a[$(ssh h)]'`
     - `git -c core.sshCommand='ssh h ls' fetch`
     - `git -c alias.x='!ssh h' x`
     - `git -c core.pager='ssh h' log`
     - `git rebase --exec 'ssh h' HEAD~1`
     - `git bisect run ssh h`
     - `git submodule foreach 'ssh h'`
     - `git clone 'ext::ssh h %S' x`
     - `PAGER='ssh h' git log`
     - `find . -exec ssh h ';'`
     - `xargs ssh h`
     - `env ssh h`
     - `timeout 5 ssh h`
     - `sort --compress-program='ssh h' f` (R1 `=`-value)
6. **The git and install data sides.** `git commit -m "ssh host"`, `git log --grep 'sudo ls'` and `git grep 'ssh h'`
   are allowed. With installs on, `apt-get -o APT::Update::Pre-Invoke::='ssh h' update` is refused.
7. **`KNOWN_TAIL`.** One allowed row per `KNOWN_TAIL` entry with a refused name among its data arguments
   (`gh issue create --title "sudo ls"`, `find . -name ssh`, `screen -r ssh`, `tmux attach -t ssh`, `crontab -l`,
   `loginctl show-user ssh`, `service ssh status`, `readonly MSG="ssh host"`, …), so a later branch that is added
   without an entry shows up.
8. **AC7, existing tests.** Run the whole `apps/runner` suite (`pnpm --filter runner test`, unit tests only), plus the
   typecheck and lint. Expectations that may change, which the builder must list in the handoff with the reason:
   - Any existing `allowed` row whose program is unknown and whose arguments hold a refused command or name. The
     builder greps the `toBe('allowed')` / `{ allowed: true }` rows of devops-guard*.test.ts (including GWP-671's
     `devops-guard-launchers.test.ts` and GWP-683's `devops-guard-more-launchers.test.ts`), devops-switches,
     gate-fixes-* and guard-shell* for unknown programs.
   - None of the pinned screen/tmux rows change (7.5 keeps them).
   - Writes to `SHELL_STARTUP` files are not merged into `PERSIST_PATH` if any test pins their old rule (7.1).

   No existing test is edited unless one of these is hit.
9. **AC8.** The doc exists (Appendix A). The final report links it.

Integration and E2E suites are not run by the builder (sandbox rule). The tester's manual check is in the card's test
plan. There are no E2E spec changes.

## 10. Assumptions about the dependencies, checked on b72c2987f

| # | Assumption | Status on b72c2987f |
|---|---|---|
| A1 | GWP-683 adds the rules `wrapper_refused`, `runs_later` and `loads_code` (none of them in `APPROVAL_LIFTS`), and one helper that every assignment form calls for BASH_ENV/ENV. | **Holds.** `wrapperRefused`/`runsLater` (GWP-671) and `loadsCode` (GWP-683) exist; `APPROVAL_LIFTS` is still off_workstation/install_off/docker_off/paths. The helper is `shellEnvRefusal` + `shellEnvBy`, reached from every assignment form through the `SHELL_ENV_VARS` gate; 7.2 now names the exact edit points (the gate regexes and the `let` literal). |
| A2 | GWP-683's `gdbStep` exists. `lldbStep` mirrors it. | **Holds.** `gdbStep` (~4307), registered as `gdb: {}` in `WRAPPER_SPECS` and a case in `launcherStep`. |
| A3 | `judgeSegment`'s final `return ok()` is still the fallthrough for unknown programs, and the new launchers return from the wrapper loop. | **Partly wrong → revised.** The final `return ok()` is still there and the launchers do return from the wrapper loop. But GWP-671/683 also added known-program branches that fall through to that line when they allow (`tmux`, `screen`, `crontab`, and the builtins checked by `stringCommandVerdict`), and `gh`/`find`/`source`/`trap`/`dd` fall through too. Under R1 as first written, `tmux attach -t ssh`, `find . -name ssh`, `gh pr create --title "ssh host"` and `local m="ssh h"` would have been refused. Revised: 5.1 `KNOWN_TAIL` lists them all, 9.7 pins each. And GWP-671 already has `screenVerdict`/`tmuxVerdict` with pinned allowed rows (`screen -r s`, `tmux attach`); revised 7.5 amends those instead of the new stricter allowlists (rule stays `runs_later`). `systemd-run` is already refused by GWP-671 (7.3). |
| A4 | GWP-671 handles PS4/PROMPT_COMMAND and may have a rule for hidden shell tricks. | **Holds.** GWP-671 has `string_command` (`stringCommand`) and `CODE_VARS`/`PROMPT_CODE`. `${X@P}` uses `string_command` (7.5.1); no `hidden_command` rule. |
| A5 | GWP-683's `refusedEvenWithSwitch` judges with `classifyCommand`, so R1 refusals that keep the inner rule flow through it unchanged. | **Holds.** It calls `classifyCommand` with `grantedSwitchConfig`. |
| A6 | GWP-665 has not landed a write refusal for start-up files. | **Holds.** GWP-665 is held; `SHELL_STARTUP` is unchanged. |
| A7 | The `Ctx` and `ShellSegment` shapes (`rawWords`, `dyn`, `glob`, `pipeFrom`, `inputs`, `herestrings`, `heredocs`) are unchanged. | **Holds.** Same fields; `sameShell` adds `derived` and `depth + 1`, `childShell` likewise. |

(The card's review list numbers these 1-6 as A1, A2, A3, A4, A7, A5.)

## 11. What this revision changed

- 5.1: `KNOWN_TAIL` is now the full list of programs whose branch falls through (gh, find, tmux, screen, crontab,
  loginctl, service, the builtins of `stringCommandVerdict`, …), with a pinning test (9.7). Install forms got an
  explicit place in the tail.
- 7.2: exact edit points for the four variables in GWP-683's gated helper.
- 7.3: `systemd-run` is already refused by GWP-671; no new code.
- 7.5: `${X@P}` uses GWP-671's `string_command`; `screen`/`tmux` amend GWP-671's verdicts (fix `screen -q`,
  `screen -S s`, fed stdin) and keep the pinned allowed rows and the `runs_later` rule; the `script` stdin check
  names the exact branch.
- 9: rows updated to the rule names above; corpus gains gh, find, tmux/screen listing and a `local` data row.

## 12. Risks

- **False positives on unknown programs.** This is the main risk. A refused name among a program's arguments now
  refuses the line, for example `man ssh`, `dpkg -s sudo`, `apt-cache policy docker` (with Docker off),
  `make docker` and `service`-like tools that are not modelled. Mitigations: the data-only list, `KNOWN_TAIL`, install
  forms, known programs, the head filter, and the 50+ corpus. The agent gets a reason that names the inner command. An
  `off_workstation`, `install_off` or `docker_off` inner refusal can be approved as the exact line. Accepted, since the
  card prefers strict.
- **A branch added later that falls through.** Without a `KNOWN_TAIL` entry its data arguments get R1 (strict, not
  lenient); the 9.7 rows make that visible.
- **Cost.** Bounded by `MAX_ARG_WORDS`, `MAX_ARG_DEPTH` and `MAX_ARG_JUDGEMENTS` (9.1 pins the timing).
- **Double messages.** An R1 refusal of a known rule wraps the inner reason. Tests assert the wrap only through
  `toMatch`.

## 13. As built

- The guard-limits page (R6) is [docs/security/devops-guard-limits.md](../security/devops-guard-limits.md).
- Built: R1 (`generalVerdict`, bounds), R2 (`DATA_ONLY`, plus cp/mv/ln, whose writes the write rules judge),
  `KNOWN_TAIL` (without `blkdiscard`: the disk rule refuses it first), install forms with apt `-o` hooks and the npm-likes'
  `--script-shell`, R3 (`lldbStep`, `capshVerdict`, `expectVerdict`, the loader's `--preload`/`--audit`), R4 (start-up
  files including `~/.perfconfig`; LD_PRELOAD, LD_AUDIT, VALGRIND_OPTS, VALGRIND_LIB, PERF_CONFIG, PERF_EXEC_PATH;
  `systemctl --user`, `loginctl enable-linger`), R5 (`${X@P}`, fed input to `script -c`, `screen`, `tmux attach`).
- `mkdir` of a start-up folder is left to the folder rules (gate-fixes-5 pins `path_denied` for it); writing a file
  there is `runs_later`.
- git's own exec places (7.4, `gitRuns`): `-c`/`--config-env`/`git config` keys (the 7.4 list plus `core.gitProxy`,
  `difftool.*.cmd`, `sendemail.*`, `web.browser`; `include.path`, `includeIf.*.path`, `core.hooksPath` other than
  `/dev/null` and `init.templateDir` are `loads_code`), `--exec-path=`, `clone`/`init` `-c`/`--config`/`--template`,
  `rebase -x`, `bisect run`, `submodule foreach`, `difftool -x`, `filter-branch` filters, `--upload-pack`/`--receive-pack`,
  `grep -O`, `ext::` urls. The key in `url.<base>.insteadOf` is the base, so a base starting with `ext::` is refused.
- Command-valued variables (7.2, `commandVarRefusal`) as prefix, `env`, `export`/`declare`/`typeset`/`local`/`readonly`;
  plain ssh (no `ProxyCommand`/`LocalCommand`-style options, no shell syntax) stays allowed for `GIT_SSH_COMMAND`,
  `GIT_SSH` and `core.sshCommand`. A value only known when the line runs is refused. `GIT_CONFIG_PARAMETERS`,
  `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n`, `GIT_EXEC_PATH` and `GIT_TEMPLATE_DIR` are `loads_code` in front of git and
  when exported (checked after the clone-grant rule, so `devops-clone-grant` keeps `path_denied`).
- Settings already in a git config file are not read; that gap is on the limits page.
- Review round 2:
  - R1: a relative path with a `..` segment (`zz ../../usr/bin/ssh host`) is read as a program by the general rule; a
    relative path below the current folder stays a local file. An option's joined value starts a run with the words
    after it (`zz --exec=ssh host`, `zz -essh host`), unless it holds shell text (then the argument-text rule reads it).
  - R5: `${@@P}` and `${*@P}` (the positional parameters) are refused like `${X@P}`.
  - 7.4: `interactive.diffFilter`, `trailer.<t>.cmd`/`.command`, `core.alternateRefsCommand`,
    `gpg.ssh.defaultKeyCommand`, and `submodule.<n>.update` with a leading `!` are judged as commands.
  - The session's git settings (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n`, `GIT_CONFIG_VALUE_n`, which carry the protection
    of push) may not be emptied (`GIT_CONFIG_COUNT=`, in front of any program, alone, through `env` or `export`),
    unset (`unset`, `export -n`, `declare +x`, `typeset +x`, a bare `local`, `env -u`/`--unset`) or replaced
    (`GIT_CONFIG_VALUE_n=` joins the variables refused in front of git and when exported).
- Rework 3: the session exports these variables, so a plain assignment stays exported and replaces the session's git
  settings for every later command of the line. Any assignment of `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n` or
  `GIT_CONFIG_VALUE_n` is refused, whatever the value: alone (`GIT_CONFIG_COUNT=0; git push`), in front of any program,
  through `env`, `export`, `declare`, `local` or `readonly`, and through the other writers of a name (`read`,
  `mapfile`, `printf -v`, `let`, `getopts`, a `for` loop, a nameref, `${GIT_CONFIG_COUNT:=0}`). In front of git itself
  a non-empty value is refused by the git rules, after the path rules, so a clone into a grant folder keeps its
  `path_denied` reason.
- Changed expectation: `GIT_CONFIG_COUNT= git log` was an allowed row of this card's own new test file
  (`devops-guard-general.test.ts`); it is now a refused row, because an empty count takes away the session's git
  settings. No expectation in a test file that existed before this card changed.

## Appendix A: draft of `docs/security/devops-guard-limits.md` (R6)

The builder commits this text as `docs/security/devops-guard-limits.md`, edited only for facts that changed on the
branch.

---

# What the DevOps guard is for, and what it cannot see

## What it is for

The DevOps guard reads every shell command of a DevOps session before it runs (`classifyCommand` in
`apps/runner/src/devops/guard.ts`, used by the Claude Code hook, the guard shell of the boxes, and the OpenCode,
Gemini and Codex adapters). It catches a command that does one of these:

- leaves the workstation (ssh, cloud and cluster tools);
- needs root or changes users and disks;
- deletes outside the worktrees and data folders;
- touches protected branches, the card worktrees, app repositories or the local approval settings;
- installs, uses Docker or writes outside the allowed folders while those switches are off;
- prepares something that runs later, outside the session;
- hides any of the above in a form the guard cannot read.

Its answer is a refusal with a reason, or an approval ask on the Desk.

The guard judges command text. It is a fast first layer that explains itself. It is not the security boundary.

## How it reads commands

- Known programs have rules of their own: git, gh, docker, rsync, rm, find, shells, eval, the wrappers (env, nohup,
  timeout, xargs, …), the launchers, tmux and screen.
- Any other program gets the general rule: each run of its arguments, and the text of each argument, is judged as a
  command. If any of them would be refused, the whole command is refused.
- A short list of programs whose arguments are only data (echo, grep, …) is free from the general rule.
- A command the guard cannot read is refused, never guessed.

## What it cannot see, and what holds then

| Gap | Example | What still holds |
|---|---|---|
| Programs that read their commands from files written earlier, or downloaded at run time | `bash ./deploy.sh`, `make deploy`, `npm run x`, `python x.py`, `expect x.exp`, git hooks | The box: an empty root, the egress allowlist (registries, the project's git remotes, approved deploy hosts), no root, no set-uid, no Docker socket. Secrets are not in the box except the outer box's read-only `~/.ssh`. |
| Code in another language | `python -c`, `node -e`, `perl -e`, `awk 'BEGIN{system(…)}'`, `sed 's/…/…/e'`, gdb/lldb python, psql meta-commands | The same box. The general rule still catches the parts that read as shell (`sed '1e ssh h'`, `psql -c '\! ssh h'`). |
| Binaries compiled or downloaded during the session | `go build -o x && ./x` | The box. Installs and downloads only reach the registry and allowlisted hosts. |
| Input fed to a program that is not a shell or a session tool | `echo 'ssh h' \| zz` | The box. Shells, `script`, `screen`, `tmux`, `expect`, `gdb` and `crontab` are judged. |
| Arguments the general rule cannot read (variables with unknown values, substitutions) given to an unknown launcher | `zz "$CMD" host` | The box. A variable as the command word itself is refused (`command_unknown`). |
| Hosts reachable in the outer box | Any code above reaching an approved deploy host or a git remote with `~/.ssh` | The host list is the owner's: only remotes and hosts that had an approved deploy. Every command is in the DevOps audit. |
| Container contents | `docker run img …` | The Docker switch (the owner's), the runner's Docker gatekeeper, the box without the socket in the inner box. |
| Sessions without the box (a workstation where DevOps runs unboxed) | Any row above | The guard alone for the rows above. Plus the missing credentials (no cloud or cluster keys are handed to the session) and the owner's approval for every switch and off-workstation step. |

## Found later, and already stopped by the box

When a later find is already stopped by the box, it is added here as a note. It does not need a new card.

- `at` and `batch`: set-uid/set-gid helpers, and the box runs with no_new_privs, so the job is never queued. The guard
  refuses them too (`runs_later`).
- User systemd units and timers, `systemctl --user`, `systemd-run --user`, D-Bus calls to the user manager (`busctl`,
  `gdbus`): `/run/user/<uid>` and `~/.config/systemd` are not in the box. The guard refuses the readable forms too.
- `crontab` installs: set-gid, so they fail in the box. The guard refuses them too (`runs_later`).

## The rule for the future

A new way to run a hidden command is handled like this:

- If it is a program with no rules, the general rule already covers it. Add a test row, no new code.
- If it needs a parser (it reads a command from an option the general rule cannot read, or it hides text another way),
  write a card.
- If the box already stops it, add a note in the list above. Do not write a card.
