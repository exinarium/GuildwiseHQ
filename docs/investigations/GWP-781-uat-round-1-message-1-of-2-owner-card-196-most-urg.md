# Mac: signing in to Claude during the installation fails

Design for the bug "Sign in to your AI ends with 'The sign-in ended without a token' on a real Mac" (UAT round 1,
owner card 196).

## 1. The question

On a real Mac the installer step "Sign in to your AI" showed no sign-in link. It went straight to
"The sign-in ended without a token. Use the terminal: run `claude setup-token` …". The owner then had to make a token by
hand and paste it in the browser. The card names three possible causes, and asks the design to confirm each one in the
code and to fix:

- R1: the Mac installer signs in on the person's own terminal;
- R2: a pseudo-terminal for the web route that also works on macOS;
- R3: full-token capture;
- R4: a real failure reason with one next step;
- R5: no first attempt that cannot work;
- R6: tests for all of this.

## 2. Findings (causes checked in the code)

### 2.1 Cause (a) confirmed, with a sharper cause: Node gives `script` a socket, not a pipe

`apps/runner/src/integrations/pty.ts` `spawnLoginProcess` wraps every `pty: true` spec with `ptyWrap`. On darwin this
gives `script -q /dev/null <cmd> <args>`, spawned by execa with `stdin: 'pipe'`.

On POSIX, libuv makes a `'pipe'` stdio a **socketpair**, not a pipe. The BSD/macOS `script(1)` calls `tcgetattr()` and
`ioctl(TIOCGWINSZ)` on its own fd 0 before it opens the pty. The current FreeBSD-derived code that macOS ships allows
only `ENOTTY`:

```c
if (tcgetattr(STDIN_FILENO, &tt) == -1 || ioctl(STDIN_FILENO, TIOCGWINSZ, &win) == -1) {
        if (errno != ENOTTY)
                err(1, "tcgetattr/ioctl");      /* a socket gives EOPNOTSUPP: exit 1 at once */
        openpty(&master, &slave, NULL, NULL, NULL);
} else { ttyflg = 1; ... }
```

A socket gives `EOPNOTSUPP`, so `script` prints `script: tcgetattr/ioctl: Operation not supported on socket` and exits
with status 1 before `claude` ever starts. Several public reports show the same failure on macOS 27 with Node's
`stdio: 'pipe'` (elecnix/your-attention#334, martin-conur/task-force#214, millionco/react-doctor#2405). The same reports
say a **real pipe or `/dev/null` (ENOTTY) is accepted**: `script` then opens a pty with no size and the child still gets
a real terminal.

This failure hits **both** routes on a Mac. The installer (`runner connect ai --terminal </dev/tty`) runs
`runTerminalLogin` → `LoginSession` → `spawnLoginProcess`, the same path as the web page. That fits the owner's report:
no link, an immediate failure, and the hint `claude setup-token`.

Two more darwin traps found in `ptyWrap`:

- **No terminal size.** With a non-TTY stdin the pty has a size of 0×0. Linux sets `stty cols 1000 rows 50` so a long
  token or URL never wraps; darwin does not.
- **The bare name `script` is looked up in PATH.** PATH includes the Homebrew directories (`BREW_BIN_DIRS`), so it could
  find a Homebrew util-linux `script`, which has a different argv. Use `/usr/bin/script`.

A known macOS pty behaviour adds a risk: output still in the pty buffer when the last slave fd closes can be lost (Apple
developer forum thread 663632, Ruby bug #20682). `claude setup-token` prints the token and exits, so the token is exactly
what could be lost. Mitigation: a small shell stays on the slave for one second after the CLI exits (see 4.1).

### 2.2 Cause (b) confirmed: the child's exit code and output are thrown away

- `ClaudeCodeIntegration.begin(…, 'setup_token').finish` ignores `exitCode` and `transcript`, and always returns the fixed
  sentence "The sign-in ended without a token. Use the terminal: …".
- `LoginSession.complete` passes `exitCode` and the transcript to `finish`, but no adapter uses them.
- `LoginProcess.done` resolves to a number only. A signal (the execa timeout, a kill) becomes `1`.
- `beginMainLogin` and `beginAccountLogin` say "Sign-in did not finish …" with no reason.
- Redaction: `LoginSession.end` runs `redact()`, which removes only the *registered* secrets. Child output may hold an
  unregistered partial token or a URL, so it needs `redactSecrets()` (registered secrets plus `redactSecretShapes`) and
  URL removal. `redactSecretShapes` does not remove `code=`/`state=` query values, and it does not catch a wrapped token
  line that no longer starts with `sk-`.
- `LoginSession.end` cuts the error to 300 characters. A long reason would cut off the next step, so the message has to be
  built to fit.

### 2.3 Cause (c) confirmed: `runnerUserMode` is never set on the CLI path, and on a Mac `claude_login` cannot work at all

- `headlessEnv` (`apps/runner/src/integrations/headless.ts`) never sets `runnerUserMode`. Only `runner.ts:2131` sets it,
  from `authority.policy().runnerUser?.mode`.
- `connectCommand` (`cli.ts:1587-1591`) always calls `begin('', 'claude_login')` first. `beginMainLogin` returns
  `'Sign in needs an account key.'` because `runnerUserMode` is missing, and `connectCommand` then falls back to
  `setup_token` without saying so. The first attempt can therefore never work in the installer. It fails silently, so
  the message the owner saw came from the second (`setup_token`) attempt failing in `script`, as 2.1 describes.
- A second fact the card does not name: **on macOS `claude_login` cannot work for the runner either**. Claude Code keeps
  its login in the macOS Keychain. The dedicated runner user is a daemon user (`sudo -u guildwise-runner`, a
  LaunchDaemon) with no login keychain. The installer already says so (`common.sh:1456`: "a daemon user has no login
  keychain: a subscription token"). In `current` mode the route is already `setup_token`. So on darwin the main account
  must always use `setup_token`.
- That is why the web route on a Mac in `dedicated` mode is broken today too: `runner.ts` sets `runnerUserMode` to
  `'dedicated'`, so `signInRoute` → `claude_login` → `claude auth login --claudeai` under the daemon user.

### 2.4 Token capture (R3): a partial token can be saved today

- `SETUP_TOKEN_RE = /sk-ant-oat01-[A-Za-z0-9_-]{20,}/g` accepts any 20 or more characters. Output arrives in chunks, and
  `LoginSession.onOutput` parses after every chunk. If a chunk ends in the middle of the token, `parseSetupToken`
  returns `done` with the **partial** token and registers it. The full token is added later in `complete()`, but
  `finish` picks `secrets.find(startsWith('sk-ant-oat01-'))`, which is the **first** one found, the partial one. That
  partial token is saved.
- A terminal that wraps the token (a person's 80-column terminal on the new direct route, or a 0-column pty on darwin
  today) breaks it across lines. `cleanTerminal` turns `\r` into a new line and trims each line, so the regex sees only
  the first piece.
- No recorded fixture holds a token (the fixtures have none on purpose), so the tests must build synthetic transcripts.

### 2.5 Other facts that matter for the design

- `ptyWrap` is used only in `pty.ts`. Only two places spawn for real: `IntegrationService.begin` (the web route) and
  `connectCommand` (the CLI and installer). The 38 dependants of `pty.ts` import types (`LoginSpawner`, `LoginProcess`),
  so they stay as they are as long as those types only gain optional members.
- On darwin every `pty: true` login (Claude, `claude mcp login`, the Codex and Gemini login runtimes) fails the same way
  on the web route. The darwin fix in 4.1 repairs them too. Linux and win32 plans stay byte-for-byte the same.
- The installer already runs `runner connect ai --terminal </dev/tty` (`common.sh:1437`), and nothing in the installer
  pipes its stdout through `tee`. stdin and stdout are therefore the person's terminal, and `process.stdin.isTTY` is
  already the signal `connectCommand` uses. No template change is needed for R1.
- The web page shows the session error as given (`AiSignIn.tsx:265/465`). No web change is needed.

## 3. Options

### 3.1 A pseudo-terminal for darwin when no person is at the terminal (the web route, R2)

| Option | Works on stock macOS | Paste into the CLI | Cost / risk |
|---|---|---|---|
| A. `/usr/bin/script` with stdin a **real pipe**: `/bin/bash -c 'exec /usr/bin/script … < <(exec /bin/cat 2>/dev/null)'` | yes (bash 3.2, cat and script are in the base system) | yes (Node → socket → cat → pipe → script → pty) | one extra `cat`; it ends when Node closes stdin at exit, or by the group kill |
| B. `/usr/bin/script` with stdin a **FIFO** (`/usr/bin/mkfifo`, Node opens the writer) | yes | yes | temp FIFO file to manage; a pending writer `open()` blocks a libuv thread if the shell dies before it opens: needs a release step |
| C. `node-pty` | no (native module; the runner ships without any) | yes | ruled out |
| D. `python3 -c 'import pty…'` | no (`/usr/bin/python3` is a stub that asks to install the Command Line Tools) | yes | ruled out by the constraints |
| E. `/usr/bin/expect` | Tcl and expect are still shipped, but marked legacy | yes | new language and more risk; no gain over A |
| F. `script` with stdin `/dev/null` | yes | **no** (stdin is at EOF, so nothing can be written) | rules out the paste step |

**Choice: A.** It is the smallest change: no files, no blocked threads, and the process group is killed as today. B is
the fallback if A shows a problem on the owner's Mac. Both are fixed per platform, not tried one after the other at run
time.

### 3.2 A person at the terminal on darwin (the installer and the CLI, R1)

| Option | The person types into Claude's own screen | Token captured | Notes |
|---|---|---|---|
| G. `stdio: 'inherit'`, run `claude setup-token` bare | yes | **no**, the token only reaches the screen | the person must copy it again; fails AC1's intent |
| H. stdin inherited, stdout piped | partly | yes | Claude's Ink screen without a TTY on stdout does not draw, or hangs (claude-agent-sdk-python#926) |
| I. `/usr/bin/script -q -t 0 <private file> …` with **all stdio inherited** from the person's terminal | yes, the real TTY: `script` copies its modes and size | yes, from the private session file | `script` with a TTY stdin is the normal, long-tested use on a Mac; the file is in a 0700 folder and deleted at once |
| J. Same as the web route (3.1 A) and Node shows the link and reads the code | no (Node relays) | yes | works, but it is not "uses that terminal directly", which R1 asks for |

**Choice: I.** It is the only option that both runs Claude on the person's real terminal and captures the token
without a copy by hand.

The test plan wording "inherited stdio and no `script` wrapper" needs a note. R1 rules out "`script` with a pipe". In I,
`script`'s stdin, stdout and stderr are the person's real TTY. No pipe and no socket is involved, and `script` is only the
recorder. The darwin test asserts `stdio: 'inherit'`, no `pipe` anywhere, no `detached`, and the exact argv. This is a
reasoned departure from the literal phrase; reviewers, please read this paragraph before reviewing that test.

### 3.3 The method order (R5)

| Option | Effect |
|---|---|
| K. Keep "try `claude_login`, fall back to `setup_token`" and only set `runnerUserMode` | On a Mac in `dedicated` mode it would now *start* `claude auth login` (no keychain) and fail visibly. That is worse. |
| L. Choose the method once from `signInRoute(provider, mode, platform)`, with darwin always giving `setup_token`, and remove the fallback | One attempt, always one that can work. |

**Choice: L.**

## 4. Design

### 4.1 `apps/runner/src/integrations/pty.ts`: a pure spawn plan, then the spawner

Add one optional field and a pure plan function. Keep `ptyWrap` as it is for linux, or fold it into the plan; it has no
other users.

```ts
export interface LoginSpawnSpec {
  // ...as now
  /** A person is at this process's terminal: on macOS the CLI runs on that terminal (not through a relay). */
  terminal?: boolean;
}

export type LoginSpawnPlan =
  | { via: 'plain'; cmd: string; args: string[] }                    // pty: false (as now)
  | { via: 'script-linux'; cmd: 'script'; args: string[] }           // as now: -qfec 'stty cols 1000 rows 50 …; exec …' /dev/null
  | { via: 'script-relay'; cmd: '/bin/bash'; args: string[] }        // darwin, nobody at the terminal (web, service)
  | { via: 'script-tty'; cmd: '/usr/bin/script'; args: string[]; record: string } // darwin, a person at the terminal
  | { via: 'none' };                                                  // win32 (as now)

export function loginSpawnPlan(
  spec: LoginSpawnSpec,
  opts: { platform?: NodeJS.Platform; record?: string } = {},
): LoginSpawnPlan
```

Exact darwin argv (no quoting of user values; every value is a positional argument):

```ts
// shared inner command: keep the pty slave open 1 s after the CLI exits so its last output (the token) is not lost
const DARWIN_INNER_TTY = '"$0" "$@"; s=$?; sleep 1; exit $s';
const DARWIN_INNER_RELAY = `stty cols 1000 rows 50 2>/dev/null; ${DARWIN_INNER_TTY}`;

// script-relay: stdin of script is a real pipe fed by cat (ENOTTY is accepted, a socket is not)
{ cmd: '/bin/bash', args: [
    '-c',
    'exec /usr/bin/script -q /dev/null /bin/sh -c "$1" "${@:2}" < <(exec /bin/cat 2>/dev/null)',
    'guildwise-login', DARWIN_INNER_RELAY, spec.cmd, ...spec.args ] }

// script-tty: the person's terminal is stdin/stdout/stderr; the session is recorded to a private file
{ cmd: '/usr/bin/script', args: ['-q', '-t', '0', record, '/bin/sh', '-c', DARWIN_INNER_TTY, spec.cmd, ...spec.args],
  record }
```

Rules in `loginSpawnPlan`:

- `!spec.pty` → `plain`.
- linux → `script-linux` (exact current argv).
- darwin && `spec.terminal` → `script-tty`.
- darwin → `script-relay`.
- other (win32) → `none`.

`spec.terminal` is ignored on linux and win32, so Linux and Windows do not change.

Every flag used on darwin (`-q`, `-t 0`, `file`, `command…`) exists in BSD `script`. `-t 0` makes `script` flush the file
after every write, so the token is seen while Claude is still running. If the real-Mac check shows `-t` is not there,
drop it: the final read after exit still finds the token. No GNU-only flags (`-c`, `-e`, `-f`) are used on darwin.

Spawner: `makeLoginSpawner(deps: { platform?; run?: typeof execa; stty?: … } = {}): LoginSpawner` and
`export const spawnLoginProcess = makeLoginSpawner()`. Tests inject `platform` and a fake `run` that records
`(cmd, args, options)`. By plan:

- `plain` and `script-linux`: the current code, unchanged: `stdin: 'pipe'`, `detached: process.platform !== 'win32'`,
  the group kill, the same env.
- `script-relay`: the same options as linux (`stdin: 'pipe'`, detached, the group kill, which also ends `cat`).
  `write()` goes to `child.stdin` as now.
- `script-tty`:
  - Create the record folder with `mkdtempSync(join(spec.cwd ?? tmpdir(), 'login-'))` and `chmod 0700`. `spec.cwd` is
    `<root>/tmp/integrations` for every Claude spec. The record file is `<dir>/screen`.
  - Spawn with `stdio: 'inherit'`, **not** `detached` (the child stays in the terminal's foreground process group), and
    no `timeout` (the session's own limit kills it).
  - Before spawning, save the terminal modes: `stty -g` with `stdio: ['inherit', 'pipe', 'ignore']`.
  - `output()` returns the record file's content. Poll it every 300 ms while the process runs, and call the `onOutput`
    callbacks when it grew.
  - `write()` does nothing: the person types into Claude's own screen.
  - `done` resolves only **after** a last read of the file. Then restore the modes with `stty <saved>` (stdin inherited)
    and `rmSync(dir, { recursive: true, force: true })`.
  - `kill()` sends `SIGTERM` to `script`. The mode restore above repairs the terminal, because BSD `script` does not
    restore the modes when it is killed.
  - The file holds the token for at most the length of the session. It is never logged, and it is deleted in a
    `finally` that runs on every exit path.
- `none`: as now, but use `exitReason` wording (4.3) for the line.

Optional, for R4: add `signal?(): string | undefined` to `LoginProcess`. Set it from execa's `result.signal`, or from the
inherited child's exit signal. Fake spawners in tests need not set it.

### 4.2 Token capture: `claude-code.ts` (`parseSetupToken`, `finish`) and `session.ts`

New helpers in `claude-code.ts` (exported for the tests):

```ts
export const SETUP_TOKEN_PREFIX = 'sk-ant-oat01-';
/** Characters after the prefix in a whole token. Real tokens are longer (about 95); anything shorter is cut. */
export const SETUP_TOKEN_MIN_BODY = 80;
const TOKEN_CHARS = /^[A-Za-z0-9_-]+$/;

/** The setup token in cleaned terminal text, joined across lines a narrow terminal wrapped. */
export function findSetupToken(text: string, ended: boolean):
  { token: string } | { partial: true } | { pending: true } | undefined
```

The algorithm runs on `cleanTerminal(raw)` (escapes and `\r` already removed, each line trimmed). It keeps the **last**
candidate, because Ink redraws its screen.

1. Take each line that contains the prefix. The token starts at the prefix and runs over `[A-Za-z0-9_-]*`.
2. If the token reaches the end of its line, join the following lines while each one is made **only** of token
   characters. Stop at a blank line or at a line with any other character. Never join more than 4 lines or 300
   characters. Optional guard: every joined line except the last has the same length, because a wrapped line fills the
   width.
3. The token is *terminated* when any text comes after it in the transcript, or when the process has `ended`. A token at
   the very end of the output of a running process is `pending`: wait for more output.
4. A terminated token with a body of at least `SETUP_TOKEN_MIN_BODY` characters is a `token`. A terminated one that is
   shorter is `partial`.

`parseSetupToken(t)`:

- `token` → `{ done: true, secrets: [token] }`.
- `partial` → `{ failed: <cut-short sentence, 4.3> }`.
- `pending` → `{}` (keep waiting).
- Otherwise the current `OAuth error` and URL logic, unchanged.

`Transcript` gets `ended?: boolean`. `LoginSession.complete()` sets it to `true` in its re-parse; every other caller
leaves it unset, so the existing tests behave the same.

`finish` for `setup_token`: choose `secrets.filter(isWholeSetupToken).sort(by length desc)[0]` and **never** the first
match. With no whole token it returns the error from 4.3, and **nothing is saved** (`claudeStore.save` and
`saveAccountToken` are not called).

Also in `connect()` (a token pasted on the web page): when the value starts with `SETUP_TOKEN_PREFIX` and its body is
shorter than `SETUP_TOKEN_MIN_BODY`, refuse with "This token is cut short. Copy the whole line `claude setup-token`
printed." before the probe. That way a cut-short token is never saved, even offline, when the probe gives `unknown`.

`LoginSession` changes stay small:

- pass `signal` (when the process gives one) and `ended: true` into `finish` and the last parse;
- in `complete()`, keep the current rule (`again.failed && code !== 0`), and also fail on a `partial` result when
  `code === 0`, so a partial token is never handed to `finish` as success.

### 4.3 Error reason with one next step: new `apps/runner/src/integrations/login-failure.ts`

```ts
/** "claude setup-token stopped (exit code 1): script: tcgetattr/ioctl: Operation not supported on socket" */
export function exitReason(r: { what: string; exitCode: number | null; signal?: string; text: string }): string;
/** The one next step that works on this platform when a Claude sign-in fails. */
export function claudeNextStep(platform: NodeJS.Platform = process.platform): string;
/** reason + ' ' + next step, with the reason cut so the whole fits in 300 characters (LoginSession.end's limit). */
export function failureMessage(reason: string, next: string, limit = 300): string;
```

`exitReason` takes the relevant output like this:

- From the cleaned text, take the **last two meaningful lines**. Skip blank lines and lines with no letter or digit (box
  drawing, spinners).
- Drop any line that is a run of 16 or more token characters with no space: that is a wrapped token piece.
- Replace every `https?://\S+` with `(link)`.
- Run `redactSecrets()` from `secrets/redact.ts`: registered secrets plus the shapes, which covers `sk-ant-…`.
- Cut each line to 120 characters and join them with ` / `.
- No meaningful output → "it printed nothing". A signal → `stopped by SIGTERM`. Otherwise `stopped (exit code N)`.
  Exit 0 with no token → "ended without printing a token".

`claudeNextStep` returns exactly one sentence:

- darwin: "Next: open Terminal, run `claude setup-token`, then paste the token under "A token made elsewhere" on the AI
  sign-in page."
- win32: the same with "PowerShell".
- other: "a terminal".

This step works on every platform and in every mode, because a token is tied to the Claude account, not to the OS user.
Keep the existing "Anthropic did not accept the code. Start the sign-in again and paste the new code." for the OAuth
error: it is already one reason and one step.

Use it in:

- `ClaudeCodeIntegration.begin(setup_token).finish`:
  - no whole token and the output shows a partial one → `failureMessage('Claude printed a token that was cut short, so nothing was saved.', next)`;
  - otherwise → `failureMessage(\`The sign-in failed: ${exitReason({ what: 'claude setup-token', … })}.\`, next)`.
- `beginMainLogin` and `beginAccountLogin` finish: when `exitCode !== 0`, add the same `exitReason` before the existing
  next step. Keep their existing next step ("Run <hint> on the workstation."); do not add a second one.
- `pty.ts` `none` plan: the line it feeds stays. The finish turns it into "… stopped (exit code 127): This workstation has
  no pseudo-terminal support (script is missing)." plus the next step.

`runTerminalLogin` prints `failed: <detail>`. The detail is now this message. The existing "waiting: sign in later with
… connect ai --terminal" status line stays as it is: it is the installer's step status, not part of the failure message,
and `connect-terminal.test.ts` pins it.

### 4.4 R5: one method, chosen once

- `ai-connect.ts`:

  ```ts
  export function signInRoute(provider, mode, platform: NodeJS.Platform = process.platform): SignInRoute
  ```

  Claude: `platform === 'darwin' ? 'setup_token' : mode === 'dedicated' ? 'claude_login' : 'setup_token'`. Write the
  reason in the doc comment (no login keychain for the runner's user on a Mac).
- `types.ts` `AdapterEnv`: add `platform?: NodeJS.Platform` (default `process.platform`). `ClaudeCodeIntegration.mainSignInMethod`
  passes it through, so the tests inject darwin.
- `headless.ts` `headlessEnv`: add

  ```ts
  runnerUserMode: () => { try { return new PolicyStore().get().runnerUser?.mode ?? 'current'; } catch { return 'current'; } },
  ```

  This is the same source and default as `runner.ts:2131`. The `...overrides` spread stays last, so tests can replace it.
  Read the policy lazily (a function), as `runner.ts` does, so commands that never sign in do not pay for it.
- `connect-terminal.ts`: add and export

  ```ts
  aiSignInMethod(mode, platform) = signInRoute('claude-code', mode, platform).method
  ```

  (or call `signInRoute` directly from `cli.ts`), so the method choice is tested.
- `cli.ts connectCommand`:
  - Take `env` from `headlessAdapters`.
  - For `ai`: `begin('', signInRoute('claude-code', env.runnerUserMode?.() ?? 'current').method, {})`. **Remove the
    claude_login→setup_token fallback.**
  - `const atTerminal = process.platform === 'darwin' && !!process.stdin.isTTY && !!process.stdout.isTTY;`
  - `spawn: atTerminal ? (s) => spawnLoginProcess({ ...s, terminal: true }) : spawnLoginProcess`
  - Pass `terminalOwnsInput: atTerminal` to `runTerminalLogin`.
- `connect-terminal.ts` `TerminalLoginDeps`: add `terminalOwnsInput?: boolean`. When it is true, `oneTry`:
  - prints once "Sign in to your AI … Claude opens in this terminal: open the link it shows in any browser, sign in, and
    paste the code there";
  - does **not** print the link and does **not** call `d.secret` (Claude reads the code itself; two readers on one TTY
    would fight);
  - keeps every other line (done, failed, retry, later) as now. When it is false, nothing changes.
- Effect by platform:
  - Mac, `dedicated` and `current`: `setup_token` on the person's terminal.
  - Linux `dedicated`: `claude_login` (`claude auth login --claudeai`) through the same `script -qfec` pty and the same
    link and code prompts. This is the method the web route already uses in `dedicated` mode, and its `finish` checks
    `claude auth status`. Its credentials land in `~/.claude/.credentials.json`, which `claude_signed_in` in the
    installer already checks.
  - Linux `current`: `setup_token` as before.
  - Windows (WSL is linux): unchanged.

`accountsLogin` (`accounts login <key>`) already runs `claude auth login` with `stdio: 'inherit'`, which is the direct
terminal; it needs no change. On a Mac it uses the person's keychain session, which works in `current` mode. Additional
accounts under a daemon user on a Mac are not in this card (see 6).

### 4.5 Installer templates

No change is needed: `sign_in_runner_user` already runs `runner connect ai --terminal </dev/tty` when `connect_supported`.
The old Darwin branch (`claude setup-token`, then paste) runs only for an old runner without `--terminal`. Pin this
with a server test (5).

### 4.6 Data model and API

There is no stored-data or protocol change. Only the TypeScript interfaces gain optional members:

- `LoginSpawnSpec.terminal?`
- `LoginProcess.signal?()`
- `Transcript.ended?`
- the `finish` argument's `signal?`
- `AdapterEnv.platform?`
- `TerminalLoginDeps.terminalOwnsInput?`

`signInRoute` gains an optional `platform` parameter.

## 5. Tests (map to the test plan and the acceptance criteria)

All runner tests use vitest in `apps/runner/test`. The darwin cases inject `platform`; CI runs on Linux.

1. **Spawn plan** (new `test/login-pty.test.ts`):
   - `loginSpawnPlan` for darwin with `terminal: true`: `/usr/bin/script`, argv
     `['-q','-t','0',<record>,'/bin/sh','-c',…,'claude','setup-token']`.
   - darwin without `terminal`: `/bin/bash`, the exact relay argv; assert that it contains `< <(exec /bin/cat` and
     `/usr/bin/script -q /dev/null`, and none of `-c`/`-e`/`-f` passed to `script`.
   - linux with and without `terminal`: equal to the current argv.
   - win32: `none`.
   - `pty: false`: plain.
   - `makeLoginSpawner({ platform: 'darwin', run: fake })`:
     - `terminal`: options `stdio: 'inherit'`, no `detached`, no `stdin: 'pipe'`; `done` resolves only after the record
       file was read; the folder is removed after exit;
     - relay: `stdin: 'pipe'`, `detached: true`.
   - One test with linux and a fake `run` asserts the current options (`stdin: 'pipe'`, `detached`, `timeout`).
2. **Token capture** (`integrations-terminal.test.ts` or a new `setup-token.test.ts`), with synthetic tokens of 95 body
   characters:
   - wrapped at 80 columns across 2 lines;
   - interleaved with `\r`, `\x1b[2K`, `\x1b[1G`, and OSC sequences;
   - Ink indentation;
   - a redraw that prints it twice;
   - arriving in 3 chunks through a fake `LoginProcess` in a real `LoginSession`: no `done` while it is `pending`, and
     the whole token at the end;
   - partial cases: a terminated 30-character body → `failed`, the `finish` error says "cut short", and
     `ClaudeCredentialStore` / account token store untouched (no file written);
   - the existing "only a real one" test stays green;
   - `connect('', 'oauth_token', { oauthToken: <cut> })` → refused, nothing saved.
3. **Error reason** (new `test/login-failure.test.ts`, plus one end-to-end test through `ClaudeCodeIntegration.begin` +
   `LoginSession` with a fake process that exits at once with code 1):
   - the output is `script: tcgetattr/ioctl: Operation not supported on socket\n` plus a fake
     `sk-ant-oat01-<95 chars>` and a URL with `code=abc123`;
   - assert the message contains `exit code 1` and `Operation not supported on socket`;
   - assert it does not contain the token, `abc123` or `https://`;
   - assert it ends with exactly one sentence starting `Next:`; for darwin it names Terminal;
   - assert length ≤ 300 with the next step intact;
   - a signal case gives `stopped by SIGTERM`.
4. **Method choice** (`ai-connect.test.ts`, `connect-terminal.test.ts`, a headless test):
   - `signInRoute('claude-code','dedicated','darwin')` → `setup_token`; the existing two-argument cases are unchanged;
   - `headlessEnv(paths)` with a policy file holding `runnerUser.mode: 'dedicated'` gives `'dedicated'`; with none it
     gives `'current'`; an override wins;
   - `ClaudeCodeIntegration` with `platform: 'darwin'` and `dedicated`: `begin('', 'claude_login')` is refused and the
     status `signInMethod` is `setup_token`;
   - `runTerminalLogin` with `terminalOwnsInput`: never calls `secret`, never prints the URL, prints the "opens in this
     terminal" line, and ends `done` on `connected`.
5. **Server** (`apps/server/test/installer-claude-signin.test.ts`), a macOS case:
   - stub `uname` to print `Darwin`, set `interactive` to return 0, stub `connect_supported` to return 0 and `runner` to
     log;
   - run `sign_in_runner_user` with no credentials;
   - assert the log has `runner connect ai --terminal` exactly once, the output has no `claude setup-token` /
     "Paste the token Claude showed", and no failure line comes before the connect call.
6. **Regression:**
   - run the whole `apps/runner` suite, in particular `connect-terminal`, `integrations-terminal`, `claude-accounts`,
     `ai-connect`, `provider-login-integrations` and `integrations-service`;
   - run the whole `apps/server` suite, in particular `installer-claude-signin`;
   - run `pnpm typecheck`.

| Acceptance criterion | Where in the design | Test |
|---|---|---|
| Mac installer, person at the terminal, ends connected | 4.1 `script-tty`, 4.4 method choice and `terminalOwnsInput`, 4.2 capture | 1, 4, 5; the real Mac check is the owner's (not blocking) |
| Mac web page gives URL and token; no `script` with a socket or pipe that exits at once | 4.1 `script-relay` (a real pipe, accepted by BSD `script`), 4.4 darwin → `setup_token` | 1, 2 |
| Linux and Windows unchanged; existing tests green | plan for linux/win32 identical; `terminal` ignored off darwin; Linux `dedicated` now takes the web route's `claude_login` (R5 asks for this) | 1 (linux/win32 cases), 6 |
| Long token whole; partial rejected, nothing saved | 4.2 | 2 |
| Real reason, redacted, one next step | 4.3 | 3 |
| `runnerUserMode` set; no impossible first method | 4.4 | 4, 5 |
| Tests for darwin plan, capture, message | section 5 | 1-3 |

## 6. Risks and notes

- **No real Mac in CI.** The darwin argv rests on the BSD `script` source and public reports, not on a run. The owner's
  check on a Mac comes later. If `-t 0` is missing there, drop it (4.1). If the relay shows a problem, use the FIFO
  (option B), the same plan otherwise.
- **The terminal left in raw mode** if `script` is killed: handled by saving `stty -g` and restoring it on every exit
  path.
- **Linux `dedicated` installer changes method** (from `setup_token` to `claude_login`), as R5 asks. The `parseClaudeAuthLogin`
  wording is marked UNVERIFIED in the code, but its `finish` decides by `claude auth status`, and the web route already
  uses it in `dedicated` mode. If the builder or tester finds this risky, the safe fallback is to keep Linux on
  `setup_token` in `connectCommand`. That would be a scope decision for the owner, so do not do it silently.
- **Additional accounts on a Mac under a daemon user** (`beginAccountLogin`, `claude auth login` with `CLAUDE_CONFIG_DIR`)
  face the same keychain problem. They are not in this card. Suggest a backlog item.
- **Secret on disk:** the `script-tty` record file holds the token for the length of the session, in a 0700 folder under
  the runner root, deleted in `finally`. It is never logged.
- **Size:** about 250-350 changed product lines across 8 runner files, plus about 400 test lines. Recorded as large.

## 7. Sources

- [elecnix/your-attention#334: script calls tcgetattr on Node's socketpair stdin (macOS 27)](https://github.com/elecnix/your-attention/issues/334)
- [martin-conur/task-force#214: BSD script tolerates ENOTTY (pipe, /dev/null), aborts on a socket](https://github.com/martin-conur/task-force/pull/214)
- [millionco/react-doctor#2405: script refuses the socket Node gives a child as its input](https://github.com/millionco/react-doctor/issues/2405)
- [anthropics/claude-agent-sdk-python#926: the claude binary hangs when stdout is not a TTY](https://github.com/anthropics/claude-agent-sdk-python/issues/926)
- [Apple developer forums 663632: PTY output discarded on child exit](https://developer.apple.com/forums/thread/663632)
- [Ruby bug #20682: slave PTY output lost after a child exits on macOS](https://bugs.ruby-lang.org/issues/20682)
- [FreeBSD usr.bin/script/script.c (the code macOS script derives from)](https://iris.cs.tu-dortmund.de/freebsd-lockdoc/lockdoc-v12.0-0.3/source/usr.bin/script/script.c)
