# GWP-784: "Pair this browser" without a terminal (installer-bound pairing)

## Question

At the end of an install the installer opens the runner's local approvals page ("Pair this browser"). The page shows a
long command to paste into a terminal, while the installer terminal asks for a code that is only the last word of that
command. How do we let a person who never uses a terminal pair the browser by comparing a short check text and typing
`yes`, without weakening the pairing's safety, and keep the manual code/command path for everything else?

## Findings (confirmed in the code)

| Part | Where | Today |
|---|---|---|
| The page | `apps/runner/src/window/static/window.js` `showSignIn()` (l.348) and `pairSteps()` (l.407) | Button "Pair this browser" makes a browser key, `POST /api/pair {spki}`, then shows `commandBox(p.command)` and "Fingerprint …". Polls `signIn()` every 3 s and opens the main page once paired. |
| Page server | `apps/runner/src/window/server.ts` `/api/pair` (l.412-445) | Body must be exactly `{spki}`. `DeviceStore.addPending` makes the code; answer `{code, fingerprint, command, expiresAt}`. Command from `localCommand(cli, 'approvals pair', [code])`. |
| Pending/devices store | `apps/runner/src/window/pairing.ts` `DeviceStore` | `window/pending/<code>.json` (600, 10 min, max 10). `fingerprint` = first 8 hex chars of sha256(SPKI). `confirmPending` moves the key into the sealed `devices.json`. |
| Terminal confirm | `apps/runner/src/window/cli.ts` `approvalsPair` (l.59) | Needs a TTY; prints fingerprint and user agent, asks `Did you click "Pair this browser" … type "yes"`. Only an exact `yes` pairs. |
| Installer step | `apps/server/src/installer/templates/common.sh` `open_approvals_page` (l.2015-2041), `pair_browser` (l.2013) | Opens the plain URL with `xdg-open`/`open`, then `ask_text "Type the pairing code the page shows"` up to 3 times. Accepts only a bare code by regex, so a pasted command is refused. Called from `linux.sh` l.374 and `macos.sh` l.248. |
| Windows | `apps/server/src/installer/templates/windows.ps1` step 7 (l.1111-1129) | It has **no pairing step of its own**. It runs the Linux installer (linux.sh + common.sh) inside the runner's WSL distro, and `open_approvals_page` runs there. Interop is off in that distro (`/etc/wsl.conf`, l.547-561), so there is no `xdg-open`/`wslview`. The installer prints the URL and asks for the code. |
| Code grammar | `packages/shared/src/security/local-steps.ts` `PAIR_CODE_RE` (l.30) | `^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{2}$`. |
| Existing one-time-token precedent | `server.ts` `writeOfficeToken` and `/office#<token>`, `cli.ts` `beginPasskey` with `#passkey-new=<token>` | A token in the URL fragment is never sent to a server; the page removes it at once with `history.replaceState`. |

These are **not** involved: `apps/web/src/pages/Pair.tsx`, the Workstations `PairDialog`, the server's
`createPairingCode`/`normalizePairingCode` (workstation pairing), the desktop app API pairing and codespace enrolment. They stay
unchanged.

Constraints that come from existing tests and E2E specs (these must keep passing, so the design keeps them true):

- `apps/server/test/installer-easy-setup.test.ts` "opens the plain URL (no # and no secret)": `xdg-open` must never get a URL that
  holds a token. Its argv can be read by every local account (`/proc/<pid>/cmdline`), and so can the browser's argv.
- `e2e/tests/approval-passkey.spec.ts` (l.437-475) is the coexistence test. On a page opened by hand it clicks the
  **"Pair this browser"** button, reads `{code, fingerprint}` from `/api/pair`, expects `getByText(fingerprint)` to be
  visible, and runs `approvalsPair(code)` with a question that contains the fingerprint. l.575 expects the heading
  "Pair this browser".
- `e2e/combined/support/approvals-page.ts` posts `/api/pair {spki}` only, then calls `DeviceStore.confirmPending(code)`.
- `apps/runner/test/window-server.test.ts` l.456: `{spki, code:'AAAA-AA'}` returns 400, and a body over 1 KB returns 413.
- `apps/runner/test/window-page.test.ts` l.268: `pairSteps` shows the command and the text "Fingerprint 3fa9c210".

So no E2E spec needs to change. No `aom e2e-change` is recorded.

## Options compared

### How the installer's own browser is told apart from any other

| Option | Binding | Safety | Fit |
|---|---|---|---|
| A. No token: the installer accepts the first request that arrives while it waits, and the check text is the only guard | none | Weaker: any local program that posts in that window is *offered*. Requirement 2 forbids this. | rejected |
| B. Token in the URL given to `xdg-open`/`open` | one-time token | The token is readable in the process list by other local accounts (agents run as the runner user). It breaks the existing "no secret on xdg-open" test. | rejected |
| C. **Token in the URL fragment, handed over through a private redirect file** (Jupyter does the same for its token). The installer writes `open.html` (600, in a fresh 700 folder) holding `<meta http-equiv="refresh" content="0;url=http://127.0.0.1:<port>/#pair=<token>">` and opens the *file path*. | one-time, 10-minute, single-use token; only its sha256 is stored | No secret in any argv, log or server request. The fragment is never sent over HTTP. The page strips it with `history.replaceState`. | **recommended** |
| D. The installer polls the page and the page shows a code that the installer reads back | none | Same problem as A | rejected |

Option C, details for each OS:

- **Linux desktop.** Ubuntu's default Firefox is a *snap* and cannot read `/tmp` or hidden folders. So the folder is
  `mktemp -d "$HOME/guildwise-pairing.XXXXXX"`: visible, under the person's home, removed when the step ends. If that
  fails, it falls back to `mktemp -d` in `$TMPDIR`.
- **macOS.** `open <file>` works the same way.
- **Windows (WSL).** There is no opener because interop is off, so the installer *prints* the one-time link. Windows
  Terminal makes it Ctrl+clickable. The screen is not a log, `report()` never gets the link, and the link works once for
  10 minutes. This is the only place the token is shown, and only on the person's own console.
- **Headless Linux** (no `xdg-open`, not WSL). The browser cannot be on "this computer", so there is no link. It goes
  straight to the code prompt (today's behaviour, now paste-tolerant).

### The check text

| Option | Notes |
|---|---|
| **The existing fingerprint** (8 lowercase hex chars of sha256(SPKI)) | **Recommended.** Already shown by `approvals pair`, `approvals devices` and the E2E spec. It comes from the request (the browser's own public key), and the page can compute it locally from its own `keyHash`. So if anyone swaps the pending key, the two sides no longer match, and the mismatch is visible. It is short and the same everywhere. |
| A word list | Needs a bundled list and a second representation of the same thing. Not worth it. |
| The pairing code | It is also typed in the manual path. Using it as the check text mixes "what to type" with "what to compare". |

### Who waits and asks in the terminal

The question and the wait live in the **runner CLI** (TypeScript, unit-testable, already has the TTY handling and the
pending store), not in bash. The installer only orchestrates two CLI calls. `windows.ps1` needs no change because the
step already runs inside WSL through `common.sh`, so the bash and Windows installers show the same wording by
construction.

## Recommendation and design

### 1. Runner: an installer pairing session (`apps/runner/src/window/installer-pair.ts`, new)

There is one session at a time, kept in the folder `window/installer-pair/` (700). Each file inside has **a single
writer**, so the CLI heartbeat and the page's bind never race:

| File (600) | Writer | Content |
|---|---|---|
| `session.json` | CLI `installer-link` (once) | `{id, tokenHash, createdAt, expiresAt}`. `id` = 16 hex chars (not secret). `tokenHash` = sha256 hex of the 43-char base64url token (32 random bytes). `expiresAt` = now + `PENDING_TTL_MS` (10 min). |
| `seen` | CLI `pair --installer` | epoch ms, rewritten every second while it waits or asks (liveness) |
| `bound.json` | window server | `{id, code, keyHash, at}` or `{id, known: true, keyHash, at}`. Created with `writeFileSync(..., {flag: 'wx', mode: 0o600})`, so **a second bind fails with EEXIST: single use**. |
| `state` | CLI `pair --installer` | `asking` \| `paired` \| `refused` \| `closed` |

`class InstallerPairStore(policyRoot, now)`:

- `start(port)` removes the whole folder, writes `session.json` and returns
  `{id, token, url: 'http://127.0.0.1:<port>/#pair=<token>', expiresAt}`. Starting a new session invalidates the older one.
- `session()` returns the zod-parsed session, or null when it is missing, malformed or expired (an expired folder is removed).
- `live()` is true when the session is valid, `seen` is within `INSTALLER_ALIVE_MS = 15_000`, and `state` is absent or `asking`.
- `bind(token, what)` returns `'ok' | 'used' | 'none'`:
  - `'none'` unless `live()` holds and sha256(token) matches `tokenHash` (compare with `timingSafeEqual` on the hash buffers).
  - Otherwise it does the exclusive create of `bound.json`; EEXIST gives `'used'`.
- `heartbeat(id)`, `setState(id, s)`, `bound(id)` and `view(code)`.
  - `view(code)` gives the page its state: `'waiting'`, `'asking'`, `'refused'`, `'paired'` or `'none'`. It answers `'none'` unless `bound.code === code` and the session is the current one; `'waiting'`/`'asking'` also need `live()`.
- `DeviceStore` gets `dropPending(code)`, which removes `pending/<code>.json`, for a refused request.

### 2. Runner CLI (`apps/runner/src/window/cli.ts`)

- New `approvals installer-link`:
  - Runs `assertNotAgentSession()`, then `readPort` (no port: error, exit 1).
  - Prints **one line** `<id> <url>` on stdout. The installer reads it through `$(...)`, never through argv.
  - Needs no TTY: under `curl | bash` stdin is the script.
- `approvals pair <code>` becomes `approvals pair [code]` with `--installer <id>`. Exactly one of the two is required.
- `approvalsPair(d, code)` (the manual path):
  - Normalises with the new shared `pairCodeFrom(code)` (section 5), so `approvals pair " k7m2-q9 "` works.
  - Otherwise unchanged: the same output and the same question (the E2E spec and window-server.test l.313 assert it).
- New `approvalsPairInstaller(d, id, {waitMs = 180_000, answerMs = 120_000})` returns an exit code. It runs
  `needTty` and `assertNotAgentSession()` first.
  1. If the session is missing, expired or has another id: print "This pairing link has expired." and return **3**.
  2. Print `Waiting for the page in your browser (up to 3 minutes). Press Enter to type a code instead.`
  3. Loop every 500 ms: `heartbeat`, then check `bound(id)`.
     - A line read from the terminal (Enter) means skip: `setState closed` and return **3**.
     - Running past `waitMs` does the same: closed, return **3**.
     - **Only the bound request is ever looked at. Other pending requests are never read or shown.**
  4. When `bound.known` is set (an already-paired browser opened), check `devices.device(keyHash)` exists, print
     `This browser is already paired with <instance>.` and return **0**.
  5. Otherwise take `p = devices.findPending(bound.code)`. It must exist with `p.keyHash === bound.keyHash`; if not,
     refused, return **2**.
  6. `setState asking`. Keep the heartbeat on a 1 s interval while asking.
  7. Print `Your browser shows a check text. Answer yes only if it is exactly the same.`
  8. Ask `Pair the browser that shows <p.fingerprint>? (yes/no) ` with `AbortSignal.timeout(answerMs)`.
  9. Only `answer.trim().toLowerCase() === 'yes'` pairs. Enter, `n`, `y`, any other text, the timeout, an aborted ask,
     a closed input, or Ctrl+C (readline `SIGINT`) all lead to:
     `dropPending`, `setState refused`, audit `{action: 'pair.refused', target: 'fingerprint <fp>', method: 'cli'}`,
     print `Not paired.`, return **2**.
  10. On yes: `confirmPending`, `setState paired`, audit `{action: 'pair', target: 'fingerprint <fp>', method: 'cli'}`,
      print `Paired. The page in your browser opens by itself.`, return **0**.
  11. On `SIGTERM`/`SIGHUP` while running: write `refused` (when asking) or `closed`, then exit.
- `ApprovalsCliDeps.ask` widens to `(q, opts?: {signal?: AbortSignal}) => Promise<string>`. The default uses
  `rl.question(q, {signal})` and adds `rl.on('SIGINT', …)`, which rejects so that Ctrl+C reads as "no". Without it,
  readline pauses and the process can exit 0. Existing callers pass no opts and behave as before.
- Exit codes are set with `process.exitCode` in `registerApprovalsCommands`. Update the `approvals` command list
  assertion in window-server.test l.1051 for `installer-link`.

### 3. Page server (`apps/runner/src/window/server.ts`)

- `POST /api/pair` accepts `{spki}` (unchanged) **or** `{spki, install}`, where `install` matches `^[A-Za-z0-9_-]{43}$`.
  Any other key or shape returns 400 as today; `PAIR_BODY_MAX` 1 KB stays. The flow:
  1. `rec = devices.addPending(...)` runs **always** (the same rate limits and expiry).
  2. With `install`, call `installer.bind(install, {code: rec.code, keyHash: rec.keyHash})`.
  3. Answer `{code, fingerprint, command, expiresAt, installer: 'waiting' | 'none'}`, adding `installNote: 'used'` when the
     link was already used.
  4. Audit target `fingerprint <fp>` plus ` (installer)` when bound. The token is never logged or audited.
- `POST /api/pair/state {code}` (same Origin/Content-Type checks, no session, `PAIR_BODY_MAX`) answers
  `{state: installer.view(code)}`. The code is not a secret, and the answer reveals only a state.
- `POST /api/pair/known {install}` **needs a session** (bearer, device principal). It calls `bind(install, {known: true, keyHash})`
  and answers `{ok}`. It lets an already-paired browser tell the waiting installer so it does not wait 3 minutes.
- The "page moved to another port" 409 check applies to all three routes.

### 4. Page (`apps/runner/src/window/static/window.js`, `window.css`)

- `start()`: parse `^#pair=([A-Za-z0-9_-]{43})$` beside `#passkey-new=`. Immediately `history.replaceState`, then keep the
  token in memory (`S.installToken`) only.
  - If the browser is already paired and `signIn()` succeeds: `POST /api/pair/known`, then `showMain()`.
  - Otherwise, **start pairing automatically** (no click): make or load the key, `POST /api/pair {spki, install}`.
- When `installer === 'waiting'`, show the new `installerSteps(p, checkText)`. The check text is computed from the page's own
  `S.key.keyHash.slice(0, 8)` (it equals `p.fingerprint`). The view has:
  - `h1` "Pair this browser".
  - "Your installer asks: Pair the browser that shows".
  - **The check text, large** (`.check-text`).
  - "If the installer shows the same, type yes there and press Enter. This page opens by itself."
  - Polling: `/api/pair/state` every 1.5 s, and `signIn()` every 2 s (as today).
  - `asking`: same view.
  - `refused`: "This browser was not paired. The installer did not get a yes." plus a button "Pair with a code instead",
    which makes a fresh plain request and shows `pairSteps`.
  - `none` (installer closed, killed or expired): switch to `pairSteps(p)` with the note "The installer is no longer waiting.
    This browser is not paired yet." The pending code stays valid for manual pairing.
  - signed in: `showMain()`.
  - With `installNote === 'used'`: show `pairSteps` and the notice "This pairing link was already used. If the installer
    asks about a browser, answer no."
- Without a token (opened by hand, or Windows/headless): keep the "Pair this browser" button (the E2E clicks it). After the
  click, show the new `pairSteps(p)`:
  - "Type this code where the installer asks for it:", then **the code large** (`.pair-code`) with **its own Copy button
    that copies only `p.code`**.
  - `h2` **"No installer open?"**, then "Paste this command into a terminal on this computer and press Enter. Type yes
    when it asks.", then `commandBox(p.command)`.
  - `Fingerprint <fp> (the terminal shows the same). The code works for 10 minutes.` This keeps the existing
    "Fingerprint …" text and the E2E `getByText(fingerprint)`.
- Factor `copyButton(text)` out of `commandBox`. Everything stays text-only: no `innerHTML`, as window-page.test enforces.
- Export `installerSteps` (and `pairSteps`) on `self.gwApprovals` for the render tests.
- Plain words only: "installer", "check text", "code". No jargon.

### 5. Paste-tolerant code input

- **Shared:** `pairCodeFrom(input: string): string | null` in `packages/shared/src/security/local-steps.ts`, next to
  `PAIR_CODE_RE`. Steps: strip `"'\``, split on whitespace, uppercase each token, and return the **last** token that fully
  matches `PAIR_CODE_RE`. If none matches, return null. The last full token is used because instance names such as
  `guildwise-runner-uat` never match as a whole token, and the code is always the last word of the command.
- **Bash:** a `pair_code_from` in `common.sh` with the same rule:
  ```bash
  # pair_code_from <text>: the pairing code in what was typed or pasted (the bare code or the whole command), or nothing
  pair_code_from() {
    local w last="" words=()
    read -r -a words <<<"$(printf '%s' "$1" | tr -d "\"'\`" | tr '[:lower:]' '[:upper:]')"   # read -a: no globbing
    for w in "${words[@]}"; do [[ "${w}" =~ ^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{2}$ ]] && last="${w}"; done
    [ -n "${last}" ] && printf '%s' "${last}"
  }
  ```
  The prompt becomes `Type the code the page shows, or paste the whole line (press Enter to skip):`. Input with no code
  keeps the existing `That is not a pairing code (like K7M2-Q9).`, and nothing runs.
- Both use the same table of test cases:
  - bare code
  - lowercase code
  - spaces around the code
  - `"K7M2-Q9"`
  - `'k7m2-q9'`
  - the plain-path command
  - the `sudo -u guildwise-runner-uat -H …` command
  - the `wsl -d Guildwise -u guildwise-runner -- …` command
  - `; rm -rf ~`, `*` and empty input (rejected)

### 6. Installer (`common.sh` `open_approvals_page`)

```text
[app mode] return                                    # unchanged
port discovery, APPROVALS_URL                        # unchanged
--yes / not interactive: note (wording: "…then run the command the page shows under 'No installer open?'") ; return
if installer_pair_supported (runner approvals --help lists installer-link):
    read -r id link < <(runner approvals installer-link 2>/dev/null)
    validate id ^[0-9a-f]{16}$ and link ^http://127\.0\.0\.1:[0-9]{4,5}/#pair=[A-Za-z0-9_-]{43}$ (else: code prompt)
    if have xdg-open|open: open_pair_link "$link"   # redirect file, opens the FILE path; PAIR_OPEN_DIR remembered
       say "Approvals on this computer opened in your browser. This window asks you to compare a short check text."
    elif WSL (WSL_DISTRO_NAME set): say "Open this link in your browser on this computer (Ctrl+click, or copy it):"; say "    $link"
    else: skip to code prompt
    runner approvals pair --installer "$id" </dev/tty ; rc=$?
    rm -rf "$PAIR_OPEN_DIR"
    0 -> good "This browser can now open Approvals on this computer"; return
    2 -> note "Not paired. Open ${url} any time; the page shows what to do."; return
    * -> fall through to the code prompt
code prompt loop (3 tries) with pair_code_from, then pair_browser "$code" (unchanged)
```

- `open_pair_link` writes the HTML inside `( umask 077; … )`: the meta refresh plus a plain `<a>` fallback link, using
  only the validated link.
- Add `rm -rf "${PAIR_OPEN_DIR:-}"` to the installer's EXIT cleanup next to `stop_keepalive` (l.508), so an aborted run
  leaves no file behind.
- The link and the token never go into `report()`, `note`-to-server or any file other than the 600 redirect file.
- **PowerShell:** no change to the flow, because `windows.ps1` runs this same `common.sh` inside WSL. Only the WSL branch
  above applies. Say so in the docs, and add a render test that `windows.ps1` has no pairing prompt of its own.
- **Group note (GWP-796, same builder next):** this wait already follows "what it waits for, its time limit, a skip key".
  GWP-796 should reuse the wording, not reword it.

### 7. Docs

Update these:

- `apps/web/src/help/articles/workstations-and-installer.md` l.309: the installer flow (compare the check text, type
  yes), then the manual flow (the code, or "No installer open?" with the command).
- `apps/web/src/help/articles/install-troubleshooting.md` l.83.
- `docs/RUNNER.md` l.1133-1149: `approvals installer-link`, `approvals pair --installer <id>`, the `#pair=` link and the
  redirect file, and that the code prompt accepts the pasted command.

## Data model / API summary

- New files under `<policy dir>/window/installer-pair/` (above). There is no server (apps/server) DB change and no
  `packages/shared` API type change. The page API is local to the runner, and its types live in `server.ts`/`window.js`.
- `POST /api/pair` adds the optional `install` field and the response fields `installer` and `installNote`.
- New routes: `POST /api/pair/state` and `POST /api/pair/known`.
- New CLI: `approvals installer-link` and `approvals pair --installer <id>`.
- New shared helper: `pairCodeFrom`.

## Risks

- **Snap browsers and `/tmp`:** handled by the visible folder under `$HOME`, with a fallback. The tester should check
  Ubuntu with snap Firefox at UAT.
- **The installer killed hard** (window closed): the page sees `none` after 15 s with no heartbeat and falls back to the code view.
- **The runner user can write the policy dir** (agents run as it, if the sandbox let them). That is no worse than today's
  pending files. The check text is computed by the page from its *own* key, so a swapped key shows a mismatch, and
  pairing still needs a typed yes on a TTY. `installer-link` and `pair --installer` both refuse agent sessions.
- **Ctrl+C in readline:** the new `SIGINT` handler is required. Without it the process may exit 0 and bash would print
  "can now open Approvals". Test it.
- **Concurrency:** single-writer files plus the exclusive create make bind single-use without locks.
- **An older runner with a newer template** (or the other way round): `installer_pair_supported` feature-checks, and old
  runners get the paste-tolerant code prompt.
- **Group overlap:** GWP-796 edits the same `common.sh` wait section. The same builder does both in order.

## Acceptance criteria → design → tests

| # | Criterion | Design | Tests (builder) |
|---|---|---|---|
| 1 | Installer-opened page, nothing typed; the terminal asks by itself | §1 bind, §2 `approvalsPairInstaller`, §4 auto-start with `#pair=`, §6 redirect file | new `apps/runner/test/window-installer-pair.test.ts`: `installer-link`, then `POST /api/pair {spki, install}` returns `installer:'waiting'`, and the CLI's fake `ask` gets exactly `Pair the browser that shows <fp>? (yes/no) ` with no input before it. `window-page.test.ts`: `installerSteps` renders the check text. |
| 2 | The check text is short and identical on both sides | fingerprint = `keyHash.slice(0,8)`, computed by the page itself | same test: page check text (from the browser stand-in's keyHash) === the fingerprint in the CLI question === the `/api/pair` fingerprint |
| 3 | Only an explicit yes pairs; otherwise unpaired and the page says so | §2 step 9, §3 `/api/pair/state`, §4 refused view | `it.each(['', 'n', 'no', 'y', 'YES please', <abort>, <SIGINT reject>, <timeout>])`: not paired, `devices()` empty, pending dropped, `/api/pair/state` returns `refused`, exit 2. `'yes'`/`' YES '` pairs. Render test of the refused text. |
| 4 | Another browser, computer or session is never offered | token hash and exclusive `bound.json`; the CLI reads only the bound code; 127.0.0.1 binding | a second browser with the same token gets `installer:'none', installNote:'used'`; a wrong token, an expired session (clock +10 min), a stale heartbeat, or a token from a replaced (older) session all get `none`; a plain `/api/pair` from browser B while waiting means `ask` is never called with B's fingerprint; `pair --installer <old id>` exits 3; unit test of `bind` single use |
| 5 | After the yes the page moves on without a reload; the terminal confirms | the existing `signIn` poll; "Paired. …" output | in the new runner test, a signed `/api/session` succeeds after yes, and the CLI prints "Paired." (the browser flow is left to the tester's E2E) |
| 6 | No installer: large code, its own Copy (code only), "No installer open?" plus the command | §4 `pairSteps` | `window-page.test.ts`: the `.pair-code` text === the code; the Copy button's click writes exactly the code (extend the fake DOM to keep listeners and fake `navigator.clipboard`); an `H2` "No installer open?"; the command text; "Fingerprint …" |
| 7 | A pasted full command works like the code; with no code, the same error | §5 | shared `local-steps` test table for `pairCodeFrom`; `installer-easy-setup.test.ts` with `ask_text` returning each pasted form gives `runner approvals pair K7M2-Q9`, and garbage gives "That is not a pairing code" with nothing run; runner `approvalsPair` with `" k7m2-q9 "` |
| 8 | Other pairing paths unchanged | `approvalsPair` question and output unchanged; `/api/pair {spki}` unchanged; desktop, workstation and codespace untouched | the existing `window-server`, `window-page`, `window-passkey`, `pairings`, `pair-relink`, `pair-link-token-stdin`, `office-pair`, `installer-*` and `approvals-local-steps` suites stay green |
| 9 | Tests cover 1-7 | rows above | plus `installer-render.test.ts` content checks: `installer-link`, `pair --installer`, `pair_code_from`, the redirect file written under umask 077, no `#pair=` in any `xdg-open`/`open` argument, and `windows.ps1` without a pairing prompt |

E2E for the tester (new spec, no change to existing specs):

- **Happy path:** start `installer-link`, open `url` in a page, run `approvalsPairInstaller` with `ask` answering yes when
  the question holds the page's check text. Expect the page to reach the main view with no reload.
- **Second browser context:** a second context opening the same URL gets the code view with the "already used" notice and
  is never asked about.

Suites the builder must not run (they need a browser or server): `e2e/**`.
