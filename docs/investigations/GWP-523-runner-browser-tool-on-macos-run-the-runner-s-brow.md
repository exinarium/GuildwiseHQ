# GWP-523: the runner's browser tool on macOS (sandbox-exec box)

## Question

How should the runner run its own Chromium for `aom browser` on a Mac, so tester shifts (Codex on its native Seatbelt
sandbox in particular) get a browser there, with an isolation that matches the Linux browser box, without changing Linux and
without widening the Codex sandbox or the tester's permissions?

## How it behaves on macOS today (requirement 5, state this in the PR)

- `browserBoxTools()` (`apps/runner/src/browser/status.ts:77`) returns
  `{ ok: false, reason: "the runner's browser needs Linux with bubblewrap and socat" }` for every platform but Linux.
- `runner.ts:1246` computes it once; `browserToolStatus` returns `ready: false` with that reason, so `BrowserService.open`
  (`service.ts:85`) gives `{ available: false, reason }`.
- The supervisor (`supervisor.ts:2835`) still writes the "Browser" section of the shift note with that reason. The tool is
  **not offered** and nothing runs without a box. `aom browser ...` answers
  `the runner's browser is not available: the runner's browser needs Linux with bubblewrap and socat`.
- The Chromium build is already pinned for Mac: `toolchain/pins.ts` has `darwin-x64` and `darwin-arm64` checksums for
  revision 1254 (`chrome-headless-shell-mac-*`). So `resolveRunnerBrowser` already finds a verified Chromium on a Mac. Only the
  box is missing.
- Codex on macOS uses its native Seatbelt profile (`codex.ts:766`, `usesEgressProxy() === false`), so its shell cannot run
  a browser (`shellBrowserReason`). `aom browser` goes over the runner's IPC socket, which every runtime can reach. **No
  change is needed in `adapters/codex.ts` or in `supervisor.ts`.** Both were read for this design: the tool is runtime-blind
  and the supervisor already passes the reason through.

## Findings that shape the design

1. **Playwright already turns off Chromium's own sandbox.** `playwright-core` 1.65 adds `--no-sandbox` unless
   `chromiumSandbox: true` (coreBundle.js `_innerDefaultArgs`), and `--use-mock-keychain` and `--password-store=basic` by
   default (`chromiumSwitches`). So under `sandbox-exec` Chromium does not try to apply a nested Seatbelt profile, and it never
   touches the Keychain. The outer box is the only confinement, as on Linux (bwrap).
2. **Seatbelt has no network namespace and cannot remap ports.** On Linux the box has an empty loopback, and the launcher's
   `socat` listeners recreate `127.0.0.1:<envPort>` inside it. On a Mac, Chromium shares the host loopback. A profile that allows
   `localhost:<envPort>` directly would let Chromium reach whatever is on that port later (no per-connection
   `allowedPorts()` check), and it needs one rule per port.
3. **Playwright proxies loopback when no loopback bypass is given.** `shouldProxyLoopback(bypass)` adds `<-loopback>` when the
   bypass list names no loopback host. So on a Mac, if Chromium starts **without** `BROWSER_PROXY_BYPASS`, every request (loopback
   included) goes to the browser's own egress proxy. The proxy then needs one outbound port only, and the Seatbelt profile can
   allow **exactly one network destination: the proxy bridge port**. This answers planner trap 2 (Chromium cannot reach other
   loopback ports) and trap 3 (no `socat` on a Mac: `startTcpBridge` from `box/macos-launch.ts` bridges the TCP port to the
   proxy's Unix socket, as the DevOps Mac boxes do).
4. **The egress proxy already lets declared loopback test services through** (`testServices`, CONNECT and plain http,
   `egress-proxy.ts:516` and `:611`). Environment ports are not test services. They need the same path, but with the live
   `allowedPorts()` check the Linux forwards do per connection (`runs/forward.ts`).
5. **The screenshot file is written by the runner, not by Chromium.** `page.screenshot()` returns bytes over CDP and
   `writeScreenshot` (`rpc.ts:107`) writes `$AOM_E2E_DIR/browser/<name>.png` in the runner process with its link and
   `O_EXCL|O_NOFOLLOW` checks. **The box does not need write access to the evidence folder.** Granting it would only widen the
   box. This answers the planner's open point: a Mac shift uses the same evidence folder as Linux (`testerShiftEnv` is platform-blind).
6. **Seatbelt matches resolved paths.** `os.tmpdir()` on macOS is `/var/folders/...`, which really is `/private/var/folders/...`.
   Every path written into the profile must be `realpathSync`'d first, or the allow rules silently miss.
7. **`sandbox-exec` execs the target.** After `sandbox_init`, `sandbox-exec` replaces itself with Chromium, so `ps` shows
   `chrome-headless-shell` and no `sandbox-exec` parent. The AC's evidence must be the runner's log line that starts it, plus
   the "Sandbox" column in Activity Monitor (or `sudo launchctl procinfo <pid>`). It cannot be a `ps` tree.
8. **Chromium on macOS needs more than the DevOps `MACH_ALLOW`.** It needs font services, cfprefsd, and its own
   MachPortRendezvous name (bootstrap register and look-up, used between the browser and its child processes). Possibly also
   IOSurface and POSIX shm. None of this can be proven on Linux. The list below is a starting set that Mac QA confirms with the
   Sandbox deny log.
9. **`sandbox-exec` is marked deprecated in its man page but is still shipped and used** (Chromium's own tooling, Codex,
   Claude Code, the runner's DevOps Mac boxes). Same dependency as the existing `box/macos-*.ts`. No new risk class.

## Options compared

| | A. Direct loopback rules | B. Everything through the browser proxy (recommended) |
| --- | --- | --- |
| Profile network | `localhost:<proxy>` + one rule per env port + each test-service port | `localhost:<bridgePort>` only |
| Env-port check | Fixed at launch (no `allowedPorts()` per connection) | Per request in the proxy (`loopbackPorts()`), as the Linux forwards do |
| Port reuse after env stops | Chromium reaches whatever takes the port | Refused by the proxy |
| Code | Profile only | Profile + one optional proxy option (unused on Linux) |
| Linux change | None | None (option not passed on Linux) |

Option C, remapping ports (`--host-resolver-rules`), breaks absolute URLs, CORS and the URL scope. Rejected.

## Recommendation

Option B: a macOS launch path that starts the same pinned Chromium with
`sandbox-exec -f <runner-generated .sb>`. The `.sb` is `(deny default)`. It allows reading the browser build and system
folders, writing only a box-private data folder, and network only to the browser proxy's TCP bridge. Every request, loopback
included, goes to the browser's own egress proxy, which enforces the same scope as on Linux. Add a start probe so the status
can say "the box did not start" before a shift finds out. Linux code paths, profile text and messages stay byte-for-byte the
same.

## Design

### Files

| File | Change |
| --- | --- |
| `apps/runner/src/browser/status.ts` | `BoxTools` gets a macOS variant; `browserBoxTools` gets a darwin branch; `browserToolStatus` takes an optional box-start state and gives one reason per missing prerequisite on macOS. Linux branch and texts unchanged. |
| `apps/runner/src/box/macos-browser-profile.ts` (new) | `macBrowserProfile(input)`, `MACH_BROWSER`, `MACH_BROWSER_NEVER`, the ancestor/real-path helpers. Modelled on `macos-profile.ts`; reuses `MAC_SYSTEM_READ`, `MACH_NEVER`. |
| `apps/runner/src/browser/mac-box.ts` (new) | `macBrowserLauncherScript`, `macBrowserEnv`, `macBrowserLaunchOptions`, `launchMacBrowserWith(st, ctx, deps)`, `probeMacBrowserBox(st, deps)`. |
| `apps/runner/src/browser/service.ts` | `launchBoxedBrowser` dispatches on the tools variant. `BrowserSession` gains optional `boxLine`. `BrowserService` logs it (info) and records a macOS start failure. `log` type gains `info`. `launchBoxedBrowserWith`, `browserLaunchOptions`, `browserEnv`, `BROWSER_PROXY_BYPASS` unchanged. |
| `apps/runner/src/sandbox/egress-proxy.ts` | Optional `loopbackPorts?: () => ReadonlySet<number>` (see below). Not passed by any existing caller. |
| `apps/runner/src/runner.ts` (~1246) | Pass the deny list (runner data dir, account home) and the probe state into the status and the service. |
| `apps/runner/src/browser/box.ts`, `rpc.ts`, `scope.ts`, `note.ts`, `adapters/codex.ts`, `shifts/supervisor.ts` | **No change.** |
| `docs/RUNNER.md` "Runner browser tool (`aom browser`)" | macOS box, prerequisites, table rows, Mac QA commands. |
| Tests | New `apps/runner/test/browser-macos-box.test.ts`; additions to `egress-test-services.test.ts`. In `browser-rpc.test.ts` only the `darwin` expectation at line 426 changes (use `win32` for "not supported"). |

### Status (`status.ts`)

```ts
export type BoxTools = { bwrap: string; socat: string } | { sandboxExec: string };
export const seatbeltBox = (t: BoxTools): t is { sandboxExec: string } => 'sandboxExec' in t;

export function browserBoxTools(
  platform = process.platform,
  find = (n: string) => onPath(n),
  exists: (p: string) => boolean = existsSync,   // new, test hook
) {
  if (platform === 'darwin') {
    const missing = macBoxMissing(exists);       // box/macos-launch.ts
    return missing
      ? { ok: false, reason: `the runner's browser on macOS needs ${SANDBOX_EXEC}, which is missing on this workstation` }
      : { ok: true, tools: { sandboxExec: SANDBOX_EXEC } };
  }
  if (platform !== 'linux')
    return { ok: false, reason: "the runner's browser needs Linux (bubblewrap and socat) or macOS (sandbox-exec)" };
  // Linux branch: unchanged, same texts
}
```

Keep the Linux tools object shape `{ bwrap, socat }` (no `kind` field). Then the existing deep-equal assertions
(`browser-rpc.test.ts:435`) and the `ready` fixture (`:222`) stay as they are.

`browserToolStatus(build, box, boxStart?: { ok: false; reason: string } | null)`:
- Linux (`box.ok` with bwrap tools, or `!box.ok` on Linux): exactly today's order and texts. `boxStart` is never passed on Linux.
- macOS: collect the reasons, then join them with `'; '`:
  1. `sandbox-exec` missing: the `browserBoxTools` reason.
  2. Chromium not ready: the same texts as today (`missing` keeps the "installs it on start; `guildwise-runner pdf-renderer
     install`" hint; `unpinned`/`untrusted` keep `build.detail`).
  3. The probe failed: `the macOS browser box did not start: <first line of the error>`.
  - All present and the probe ok or still pending: `ready: true` with `tools: { sandboxExec }`.
  - A pending probe counts as ready. A real start failure is then caught at launch (below) and reported from then on.

### The profile (`box/macos-browser-profile.ts`)

```ts
export interface MacBrowserProfileInput {
  browserDir: string;   // real path of chromium_headless_shell-<rev> (browserDirOf(executable))
  dataDir: string;      // real path of <sessionDir>/box: Chromium's profile, HOME, TMPDIR
  proxyPort: number;    // the TCP bridge to the browser's egress proxy
  home: string;         // account home (userInfo().homedir), real path
  deny: string[];       // real paths: the runner data dir, this shift's agentDirs
}
```

Generated text, in this order. Seatbelt applies the **last** matching rule, and the order is part of the design:

```
(version 1)
(deny default)
(allow process-fork)
(allow process-exec (subpath "<browserDir>"))
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow sysctl-read)
(allow file-read* <MAC_SYSTEM_READ as subpaths> (subpath "/Library/Fonts")
                  (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (subpath "/dev/fd"))
(allow file-read-metadata <literal for every ancestor of browserDir and dataDir, and "/">)
(allow mach-lookup <MACH_BROWSER as global-name>)
(allow mach-lookup (global-name-regex #"\.MachPortRendezvousServer\.[0-9]+$"))
(allow mach-register (global-name-regex #"\.MachPortRendezvousServer\.[0-9]+$"))
(allow system-socket)
(allow network-outbound (remote ip "localhost:<proxyPort>"))
(allow network-bind network-outbound (local unix-socket (subpath "<dataDir>")) (remote unix-socket (subpath "<dataDir>")))
;; denials, after the allows: the account home, the runner data dir, the shift's agent folders
(deny file-read* file-write* (subpath "<home>") (subpath "<deny[i]>") ...)
;; the browser's own grants, after the home denial (the build lives under ~/.local/share/guildwise/toolchains)
(allow file-read* (subpath "<browserDir>"))
(allow file-read* file-write* (subpath "<dataDir>") (literal "/dev/null"))
;; never, whatever was allowed above
(deny file-write* (subpath "<home>/Library/LaunchAgents"))
(deny mach-lookup <MACH_NEVER + MACH_BROWSER_NEVER as global-name> (global-name-prefix "com.apple.lsd."))
```

- `MACH_BROWSER` (starting set, Mac QA confirms or trims): `MACH_ALLOW` plus `com.apple.fonts`,
  `com.apple.FontObjectsServer`, `com.apple.cfprefsd.daemon`, `com.apple.cfprefsd.agent`. Nothing else until a Sandbox deny
  line on a Mac shows it is needed.
- `MACH_BROWSER_NEVER` (new, checked by a test): `com.apple.pasteboard.1` (the user's clipboard),
  `com.apple.coreservices.quarantine-resolver`, `com.apple.windowserver.active`, `com.apple.tccd`. This is on top of
  `MACH_NEVER` (launchd, LaunchServices, AppleEvents, SecurityServer and securityd).
- IOKit (`IOSurfaceRootUserClient`) and `ipc-posix-shm*` are **not** in the starting profile. Add them only if Mac QA shows a
  deny line for them, with the narrowest filter (`iokit-user-client-class`, `ipc-posix-name-regex #"^/?org\.chromium\."`).
- Guard (throws, the launch fails with a clear message): `browserDir` or `dataDir` is inside any `deny` entry, or `dataDir`
  is inside an agent folder (`insideAny` from `box.ts`). The home denial is re-opened only for `browserDir` (read) and
  `dataDir`. If `AOM_RUNNER_HOME` puts the runner data dir outside home, it is still denied by `deny`.
- Not allowed (deliberately): the evidence folder (finding 5), `/tmp` and `/private/tmp`, `/var/folders` apart from
  `dataDir`, DNS (all names go through the proxy), any other loopback or remote IP, `process-exec` of `/bin/sh` or anything
  outside the build.
- Paths go into the text with `JSON.stringify` (`lit` in `macos-profile.ts`): export it or copy the one-liner.

### Launch (`browser/mac-box.ts`)

The session folder layout splits what the runner owns from what the box may write. This is tighter than Linux, where the
whole session folder is bound read-write:

```
<mkdtemp(tmpdir(), 'aom-br-')>  0700, runner only, not readable or writable by the box
  chrome-launcher.sh            launcherPath(sessionDir, ctx.agentDirs) – same check as Linux
  browser.sb                    0600, kept while the session is open (Mac QA reads it)
  proxy.sock                    the browser's egress proxy (only the runner-side bridge connects to it)
  box/                          dataDir: profile/, home/, tmp/   (the only box-writable folder)
```

`launchMacBrowserWith(st, ctx, deps)` follows `launchBoxedBrowserWith` step by step, with the same `deps` seams (`load`,
`startProxy`, plus `startBridge` defaulting to `startTcpBridge`):

1. `sessionDir = realpathSync(mkdtempSync(...))`. Then `launcher = launcherPath(sessionDir, ctx.agentDirs)`, and make
   `box/home` and `box/tmp` (0700).
2. `proxy = startProxy({ socketPath, allowedHosts: ctx.scope.targetHosts, testServices: ctx.scope.testServices,
   loopbackPorts: () => intersect(ctx.scope.envPorts, ctx.allowedPorts()), onDeny })`. This is the same call as Linux, plus
   `loopbackPorts`. No `startForwards`: env ports go through the proxy.
3. `bridge = startBridge(proxySocket)`. Write `browser.sb` with
   `macBrowserProfile({ browserDir: realpath(browserDirOf(exe)), dataDir, proxyPort: bridge.port, home, deny })`.
4. Launcher: `#!/bin/sh\nexec '/usr/bin/sandbox-exec' -f '<browser.sb>' '<executable>' "$@"\n`, mode 0700. Use the same
   `q()` quoting as `box.ts`. `exec` keeps Playwright's fds 3/4.
5. `launchPersistentContext(join(dataDir, 'profile'), macBrowserLaunchOptions(launcher, sessionDir, bridge.port))`:
   the same as `browserLaunchOptions` but `proxy: { server: 'http://127.0.0.1:<bridge.port>' }` (**no bypass**, so
   Playwright adds `<-loopback>`), and `env: macBrowserEnv(sessionDir)` =
   `{ HOME: box/home, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', TMPDIR: box/tmp, MAC_CHROMIUM_TMPDIR: box/tmp }`.
   Chromium's `GetTempDir` on macOS reads `MAC_CHROMIUM_TMPDIR`, and its profile-singleton socket goes there.
6. `boxLine: \`${SANDBOX_EXEC} -f ${profileFile} ${st.executablePath}\``. Cleanup closes the bridge, then the proxy, then
   removes `sessionDir`. On failure, clean up and rethrow, as on Linux.

The deny list (`home`, the runner data dir) reaches the launcher through the `BrowserService` options. For example
`macBox?: { home: string; deny: string[] }` is set in `runner.ts` from `accountHome()` and `this.paths.root`, and the
dispatcher adds `ctx.agentDirs`.

`launchBoxedBrowser` becomes
`(st, ctx) => seatbeltBox(st.tools) ? launchMacBrowserWith(st, ctx, macDeps) : launchBoxedBrowserWith(st, ctx)`. Narrow the
Linux function's tools type with `Extract<BoxTools, { bwrap: string }>` so `chromeLauncherScript` keeps its signature.

### Egress proxy option (`egress-proxy.ts`)

```ts
/** Loopback ports (127.0.0.1 / localhost) a CONNECT or plain http request may reach while they are in the set, asked on
 *  every request (the macOS browser box: the shift's environment ports). Absent: no such ports (every existing caller). */
loopbackPorts?: () => ReadonlySet<number>;
```

In both the plain-request branch (`:516`) and the CONNECT branch (`:611`), treat
`host ∈ {127.0.0.1, localhost} && o.loopbackPorts?.().has(port)` like a `testServiceListed` hit (same `testHit` and
`tunnel(normaliseTestServiceHost(host), port)` path). When the option is absent nothing changes. `[::1]` is not accepted,
which mirrors `urlProblem`.

### Box start probe and launch failure

- `probeMacBrowserBox(st, deps)`: build a throw-away session as above with a dummy proxy port, then run
  `sandbox-exec -f browser.sb <exe> --headless --no-sandbox --use-mock-keychain --user-data-dir=<box/profile>
  --dump-dom about:blank` with `macBrowserEnv`, a 30 s timeout and `reject: false`. It passes when the exit code is 0 and
  stdout has `<html`. Otherwise it fails with the first non-empty stderr line (for example `sandbox-exec: ...` for a profile
  error). Remove the session afterwards.
- `runner.ts`: on macOS, run the probe at runner start once the status is otherwise ready, and again when a later `status()`
  first sees Chromium ready (after an install). Keep the result. `status()` passes it as `boxStart`. Never probe on Linux.
- `BrowserService`: when the macOS launch throws, record `{ ok: false, reason }` as the box-start state (it shows in
  `status` and in the next shift's note), and return the usual `"<op> failed: ..."` from `browserRpc`'s catch. That text is
  produced by unchanged code, so it is identical to Linux. A later successful launch or probe clears the state.

### Log line (AC2)

`BrowserService.run` after a launch: if `session.boxLine` is set, log
`this.o.log?.info?.(\`browser of ${shiftId}: started Chromium in the macOS browser box: ${session.boxLine}\`)`. Linux sessions
have no `boxLine`, so the Linux log output is unchanged.

## Risks

1. **The Chromium allow-list is unverified until a Mac run** (mach names, rendezvous regex, unix-socket rule syntax, IOKit
   and shm). Mitigation: (a) the probe turns a bad profile into a clear status reason instead of a crash; (b) Mac QA uses
   `log stream --style compact --predicate 'sender == "Sandbox"'` while running the probe and adds only the names it denies;
   (c) a test keeps `MACH_NEVER` and `MACH_BROWSER_NEVER` out of the allows.
2. **The proxy bridge is a host loopback port** that any local process could connect to. It leads only to this shift's
   browser proxy, so to this shift's environment ports, test services and target. This exposure is the same one the DevOps
   Mac boxes accepted (`launchMacBox`). Follow-up (backlog suggestion): a per-session proxy credential.
3. **No PID or IPC namespace on macOS.** Chromium can list processes (`sysctl-read`) but only signal or inspect its own
   sandbox. The Linux box hides other processes; the Mac box does not. Document it.
4. **Real paths.** A missed `realpathSync` silently denies (fails closed). The probe catches this.
5. **The Linux regression surface** is `status.ts` (types) and `service.ts` (dispatch), plus one optional proxy option.
   Guarded by the unchanged `browser-rpc.test.ts` and `browser-tool.test.ts`, and the existing egress tests.
6. **GWP-524** (MCP facade, same group) reads `browserToolStatus` and `BrowserService.rpc`. Build this card first, then 524
   picks up the new status shape. Neither needs the other's code to start its design.

## Acceptance criteria mapped to the design

| AC | How it is met | Proof |
| --- | --- | --- |
| 1. Real Mac: Codex tester opens the app, screenshot to evidence and attached | macOS launch path + loopback through the proxy; screenshot written by the unchanged `writeScreenshot` and `attach` | **Mac QA only** (tester or DevOps on a Mac runner). Unit: launch composition with fakes. |
| 2. Browser runs under `sandbox-exec` with the generated profile | Launcher `exec sandbox-exec -f browser.sb ...`; runner log line `started Chromium in the macOS browser box: ...` | Mac QA: the runner log line, `browser.sb` contents, Activity Monitor "Sandbox: Yes" for `chrome-headless-shell` (no `ps` parent, finding 7). Unit: launcher text and log call. |
| 3. `file://` secret read, another agent's folder, writes outside are refused by the sandbox | `(deny default)`; home, runner data dir and agent folders denied; write only `box/` | Mac QA commands below. Unit: profile text assertions. |
| 4. Refusals identical to Linux | `rpc.ts` and `scope.ts` untouched; the same `BrowserService.run` path | Unit: the same refusal cases through `BrowserService` with a Linux-ready and a macOS-ready status give equal responses. |
| 5. Status: available, or one reason per missing prerequisite; no crash | `browserBoxTools` darwin branch + `browserToolStatus` reason list + probe | Unit: Chromium missing, sandbox-exec missing, both, probe failed, all present (and probe pending). `open()` returns `available: false` with the reason. |
| 6. Unit tests; all runner tests incl. Linux browser tests pass | New test file + proxy tests; only the darwin line in `browser-rpc.test.ts` changes | Full `apps/runner` unit suite on Linux. |
| 7. `docs/RUNNER.md` | Section update below | Review. |

### Unit tests (builder)

`apps/runner/test/browser-macos-box.test.ts` (generated text only: no Mac here, Mac QA required):
- Profile: starts with `(deny default)`; `process-exec` only the browser dir; `file-write*` allow only `dataDir` and
  `/dev/null`; the only `network-outbound` remote ip is `localhost:<proxyPort>`, and there is no `localhost:*` and no `*:`; the home,
  runner data dir and every agent dir appear in a `deny` placed **after** the system allows and **before** the browser and
  data grants (check the index order in the text); the `LaunchAgents` write deny and the `MACH_NEVER`/`MACH_BROWSER_NEVER` deny
  are at the end; none of them is in an allow; the evidence folder and `/private/tmp` appear nowhere; paths are the
  real paths given; it throws when `browserDir` or `dataDir` is inside a deny path or an agent dir.
- Launch with fakes (`load`, `startProxy`, `startBridge`): the launcher is `sandbox-exec -f <sessionDir>/browser.sb <exe> "$@"`;
  the proxy options include `loopbackPorts`, whose set follows `allowedPorts()`; Playwright options have no loopback bypass
  and `env` equals `macBrowserEnv` (no runner env leaks; reuse the `AOM_TEST_SECRET_FOR_BROWSER` pattern); `boxLine` is set;
  close removes the session folder and closes the bridge and the proxy; a failed launch cleans up.
- Status: the reasons listed above; Linux inputs give byte-identical results to today.
- Refusal parity (AC4): `open` of an out-of-scope URL, `file:///etc/passwd`, an invalid param, an unknown op → equal
  `IpcRpcResponse` for both statuses.
- Probe: a fake runner function for ok, a non-zero exit with stderr, and a timeout gives the right state.

`egress-test-services.test.ts`: with `loopbackPorts` a plain GET and a CONNECT to `127.0.0.1:<p>` pass while `p` is in the
set and are refused once it is removed; another loopback port is refused; without the option behaviour is as today.

### Mac QA (left for the tester or DevOps on a Mac runner; CI cannot close this card)

1. Codex tester shift on a card with a running local environment: `aom browser open http://127.0.0.1:<port>/`,
   `aom browser screenshot --name home`. Check the file in `$AOM_E2E_DIR/browser` and the card attachment.
2. Runner log: the `started Chromium in the macOS browser box` line. Activity Monitor (View > Columns > Sandbox) shows
   `chrome-headless-shell` sandboxed.
3. With the session open, copy `browser.sb` from the logged path and run:
   `/usr/bin/sandbox-exec -f browser.sb <chrome-headless-shell> --headless --no-sandbox --user-data-dir=<its box/profile>
   --dump-dom file://$HOME/.aom-runner/config.json`. Expect an empty or denied body and a `deny(1) file-read-data` line in the
   Sandbox log. Repeat for another agent's folder under `~/.aom-runner/agents/`, and for a write with
   `--screenshot=$HOME/Desktop/x.png` (denied).
4. `aom browser open https://example.com/` (out of scope), `aom browser open file:///etc/passwd`, an unknown op and a bad flag.
   Compare text and exit code with a Linux runner.
5. Rename the Chromium folder: the next shift note gives the "not in ... yet" reason. Run with a broken profile (for example a
   build with a bad rule): the status says `the macOS browser box did not start: ...`.

### Docs (`docs/RUNNER.md`, "Runner browser tool")

Add a bullet **"Where it runs on macOS: the Seatbelt browser box"** (`box/macos-browser-profile.ts`, `browser/mac-box.ts`).
Cover: `sandbox-exec -f` with a runner-generated `(deny default)` profile; read the build and system folders; write only
the box data folder; network only to the browser proxy bridge; all requests (loopback too) through the browser's own egress
proxy with per-request environment-port checks; home, runner data and agent folders denied; no Keychain, clipboard,
LaunchServices or AppleEvents. Prerequisites: macOS with `/usr/bin/sandbox-exec`, and the pinned Chromium for darwin-x64 or
darwin-arm64. Also note the start probe and its reasons; the known differences from Linux (shared loopback guarded by
Seatbelt, no PID namespace, the bridge port); and how to read Sandbox denials. Update the table: "Claude Code, macOS" and
"Codex, native (macOS ...)" → `aom browser`: the runner's browser box (sandbox-exec on macOS).

## Out of scope

The MCP facade (GWP-524). Any change to the Codex or tester sandbox. Downloading a browser at shift time. Linux box changes.
