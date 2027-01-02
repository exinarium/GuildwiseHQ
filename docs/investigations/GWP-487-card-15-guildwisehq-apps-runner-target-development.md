# GWP-487: macOS Seatbelt write scope for path-limited edit (architect, writer)

## Question

Since GWP-441 (owner decision, ledger d84119b7) the architect and the writer (`isPathLimitedEdit`) are refused on macOS
on every runtime: `pathLimitedEnforcement` (`apps/runner/src/sandbox/path-limited.ts`) refuses every platform that is not
Linux, because nothing on a Mac enforces their write limit. The goal: an OS-level write limit on macOS (a `sandbox-exec`
Seatbelt profile) that is chosen by the selector on darwin. If the profile cannot start, the refusal stays. Linux stays the same.

## Findings (code facts)

1. **Selector.** `pathLimitedEnforcement` returns `{ kind: 'runner-box' }` or `{ kind: 'refused', reason }`. Non-linux is
   refused first, then Codex `native` is refused, then the bwrap probe runs. `harnessWriteScope` wraps it and returns
   `writeScopeFor(...)`'s `WriteScope` (`dirs`, `files`) or throws `runtime_role_refused: ...`. Callers:
   `ClaudeCodeAdapter.pathLimitedScope` (claude-code.ts ~1745), `CodexAdapter.start` (~1506), `GeminiAdapter.start`
   (~1216), `OpencodeAdapter.start` (~942).
2. **The Linux box is a mount plan.** `harnessMounts(plan)` (`sandbox/harness-sandbox.ts`) returns `Mount[]`
   (`bind` / `ro-bind` / `ro-null` / `tmpfs`), and `harnessBwrapArgs` sorts it by destination length (parent first,
   child overrides). With a `writeScope`: the cwd is `ro-bind`, then every scope dir/file is `bind`, then home, tmp,
   scratch, cache, the config dir and the git admin/objects/refs/logs (when the role commits) are `bind`. After those come
   `refFence` and `protectedGitPaths` as `ro-bind`. Reference repositories are `ro-bind` with their secret files masked
   (`ro-null` for files, `tmpfs` for folders). That one list is everything the box shows and everything it lets the
   session write. **It is the list the Seatbelt profile must be generated from.** That keeps one source of truth, as the
   card requires.
3. **Claude Code path-limited on Linux** (`spawnScoped`) runs the whole claude process in that box. Claude Code's own
   sandbox is off (`delete settings.sandbox`), there is no credential in the box, and the model goes through the egress
   proxy route (`directModelAccess` / `backendModelAccess`, a per-session stand-in `bearer`). The plan comes from
   `scopedClaudeSandbox(...)`, which already makes the Linux-only parts optional (`linux?: {...}`). The launch goes through
   `this.host.launch ?? launchInHarnessSandbox`.
4. **Existing macOS box (DevOps).** `box/macos-profile.ts` `macDevopsProfile` is `(deny default)` and allows reads and
   writes only on listed paths, with `MACH_ALLOW`, network only to `localhost:<port>` and the IPC socket.
   `box/macos-launch.ts` has `SANDBOX_EXEC`, `macBoxMissing`, `macBoxCommand` and `startTcpBridge`: a runner-side
   loopback port that forwards to the egress proxy's Unix socket, because Seatbelt cannot give the box a private loopback.
   `launchMacBox` writes the profile and wraps the command. `startMacBoxedSession` (claude-code.ts ~2252) is the working
   template: proxy, then bridge, then model env built with `launch.port`.
5. **Gemini CLI and opencode do not run on macOS at all.** `probeHarnessSandbox` returns `ok: false` on non-linux, so
   `capabilities()` reports `sandbox: 'unavailable'` and `assertCanRun` throws `the Gemini CLI sandbox is unavailable: ...`
   for every role. Those runtimes have no macOS box. Building one is the whole runtime, not this card.
6. **Codex on macOS** uses its own Seatbelt profile (`sandboxKind()` = `native` on darwin). `assertRole` calls
   `codexRoleProblem(role, { harness: false })`, so the shared rule refuses the architect and writer before the selector
   runs. The harness command (`buildCodexHarnessCommand`) already turns Codex's own sandbox off
   (`sandbox_mode = "danger-full-access"`) and takes `bridgePort` as a parameter (`openai_base_url`). So the same command
   can run inside a runner Seatbelt box. Seatbelt profiles do not nest: a process that is already sandboxed cannot apply
   another profile. Codex's own profile therefore must stay off inside ours, as on Linux. The same holds for Claude Code's
   sandbox.
7. **Shared rules** (`packages/shared/src/models/runtimes.ts`): `runtimeRoleRefusal` returns null for Claude Code, which
   is not in `RUNTIME_GUARANTEES`. For path-limited roles it refuses only when `!g.pathScopedWrites` or
   (`pathScopedWritesNeedsHarness` && `env.harness === false`), which is Codex on macOS. The server
   (`apps/server/src/commands/agents.ts:235`) calls it without `env`, so it lets the role through (unknown environment).
   The runner passes `{ harness }`.
8. **Login and credential hiding on Linux needs bwrap.** The shell shim (`shellShimScript`) masks `hiddenFromShell` files
   and unsets `unsetForShell` variables with a nested bwrap. On macOS there is no such second layer. The design must
   therefore refuse any launch that needs a file hidden from the shell (Vertex key file, Codex ChatGPT `auth.json`) rather
   than run it unhidden.
9. **The selector test** (`apps/runner/test/path-limited-edit.test.ts:91`) has two darwin rows (`codex darwin native`
   and `claude-code darwin`) that expect `refused`. They change on purpose. Every linux and win32 row stays.

## Options compared

| Option | Write outside scope fails | One scope list | Mac risk | Notes |
|---|---|---|---|---|
| A. Generate SBPL from `harnessMounts(plan)` (chosen) | yes, EPERM from Seatbelt | yes: the same `Mount[]` the bwrap argv uses | medium (Mac QA) | reads open, minus the runner's data dir and the owner's secrets, re-opened for the plan's own paths |
| B. Hand-written profile from `WriteScope` + a separate write list | yes | no: a second list of writable runtime paths that drifts from Linux | medium | breaks the "no second list" constraint |
| C. Extend `macDevopsProfile` with a scope option | yes | partly | high | touches the DevOps profile text and its tests, which the card forbids |
| D. Read-deny-default (like the DevOps profile) | yes | yes | high | the card asks for "whole filesystem readable". Many hard-to-predict Mac reads (`/private/var/folders`, `/Library/Preferences`, dyld cache) would fail the first Mac run |

## Recommendation and design

### 1. Profile generator: `macScopedProfile` (box/macos-profile.ts, new function next to `macDevopsProfile`)

`macDevopsProfile`, `MACH_ALLOW`, `MACH_NEVER` and `MAC_SYSTEM_READ` are unchanged, and so are their tests. The new code
reuses `lit`, `MACH_ALLOW` and `MAC_SYSTEM_READ`.

```ts
export interface MacScopedProfileInput {
  /** harnessMounts(plan) with every dest already turned into its real path (Seatbelt checks the resolved path). */
  mounts: Mount[];
  /** Hidden from reads unless a mount re-opens them: the runner's data dir, the owner's secret paths. */
  hiddenReads: string[];
  /** The owner's home (LaunchAgents write deny, ~/.claude, ~/.claude.json, ~/Library/Keychains read deny). */
  home: string;
  proxyPort: number;
  ipcSocket?: string;
}
export function macScopedProfile(i: MacScopedProfileInput): string
```

Text, in this order. Seatbelt applies the last matching rule, so later rules win. The existing DevOps profile already
relies on this with its `LaunchAgents` deny after the home allow.

```
(version 1)
(deny default)
(allow process-fork)
(allow process-exec <MAC_SYSTEM_READ exec part: /usr /bin /sbin /System /Library/Apple> /Library/Developer/CommandLineTools <every bind and ro-bind dest>)
(allow sysctl-read)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow file-read*)                                   ; whole filesystem readable ...
(deny file-read* <hiddenReads> ~/.claude ~/.claude.json ~/Library/Keychains)   ; ... except these
(allow file-read* <every bind / ro-bind dest>)       ; re-open what the Linux box shows inside them
(deny file-read* <ro-null dests as literal> <tmpfs dests as subpath>)           ; secret files of reference repos
; writes: the mounts in harnessBwrapArgs order (sort by dest length, parents first), one rule each:
;   bind    -> (allow file-write* (subpath d))  (literal for a regular file of the scope)
;   ro-bind -> (deny  file-write* (subpath d))  (cwd, refFence, protectedGitPaths, ownDir ...)
(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper"))
(deny file-write* (subpath "<home>/Library/LaunchAgents"))
(allow mach-lookup <MACH_ALLOW>)
(allow network-outbound (remote ip "localhost:<proxyPort>"))
(allow network-outbound (literal "<ipcSocket>"))     ; only when set
```

- Applying the mounts with "sort by length, last rule wins" gives the same result as bwrap's "child mount over parent".
  So the cwd is read-only, the scope dirs and files inside it are writable, and `protectedGitPaths`, `refFence` and the
  session's own settings dir are read-only again over their writable parents.
- `hiddenReads` = `[runnerRoot, ...HOME_SECRETS.map(join(realHome))]` plus the other agents' tmp folders when known.
  `HOME_SECRETS` is already exported from `adapters/claude-policy.ts`. Do not copy the list; import it. Reads are not
  narrower than the card asks ("whole filesystem readable"), and they are not looser than a Mac builder gets under Claude
  Code's own sandbox today (that sandbox denies reads of the runner root and the home secrets).
- **Network**: `(deny default)` with outbound only to the proxy's loopback port and the IPC socket. That is no looser than
  Linux, where a private netns has only the bridge. No `network-bind`, no `network-inbound`.
- **Process**: fork and exec only from system and developer tool folders and from paths the plan mounts, as on Linux,
  where only mounted paths exist. Signals only within the box. `MACH_ALLOW` keeps launchd, LaunchServices, AppleEvents and
  the keychain out. That is no looser than the Linux PID namespace in effect.
- `/tmp` is not writable (Linux gives a private tmpfs, and a shared `/private/tmp` would be looser). `TMPDIR` is the
  session's `sandbox.tmp`, which is already a `bind`. This is a known Mac QA item: a tool that hard-codes `/tmp` fails
  loudly.
- Every path goes through `realpathSync` (falling back to the path as given) before it enters the profile, because
  `/tmp`, `/var` and `/etc` are links to `/private/...` on macOS. Do this in the launcher, not in the generator, so the
  generator stays pure and testable on Linux.

**Shared helper with GWP-523.** GWP-523 (runner browser in a `sandbox-exec` box, queued in investigate) touches the same
two files. No dependency order is needed. This card puts the small SBPL helpers (`lit`, a `subpaths(paths)` /
`literals(paths)` formatter) in `macos-profile.ts` as exports. GWP-523 should reuse them and should not write its own
Seatbelt formatter.

### 2. Launch and probe (box/macos-launch.ts)

```ts
/** Path-limited edit on macOS: the HarnessLaunch of a scoped session in a Seatbelt box. Fails closed. */
export async function launchMacScopedBox(l: MacScopedLaunch): Promise<LaunchedHarness>
export interface MacScopedLaunch {
  routes?: EgressRoute[]; cliHosts: string[]; extraHosts?: string[]; privateEndpoints?: string[];
  testServices?: string[]; proxyTest?: HarnessLaunch['proxyTest']; onDeny?: (h: string) => void;
  sandbox: HarnessLaunch['sandbox'];          // the same plan the Linux launch gets (must carry writeScope)
  hiddenReads: string[]; home: string;
  /** Built after the bridge exists: the model base URL and proxy env need its port. */
  cmd: (port: number) => { bin: string; args: string[]; env: Record<string, string> };
}
```

- Steps: `macBoxMissing()`, which throws when missing. Then start the egress proxy (same options as
  `launchInHarnessSandbox`: `cliHosts + SHELL_DOMAINS + extraHosts`, routes, endpoints, test services), then
  `startTcpBridge`. Then `harnessMounts({ ...sandbox, proxySocket })`, map every dest to its real path, write
  `macScopedProfile(...)` to `<mkdtemp aom-mac->/scoped.sb` (mode 600, dir 700). Return
  `macBoxCommand(file, cmd(port), port)` as `command` (`proxyEnv(port)` is added there), plus `proxy` and `cleanup`.
- The plan must have `writeScope`. Throw when it does not (this launcher is only for path-limited sessions).
- **No shell shim on macOS.** The caller must not need `hiddenFromShell`, `aomOnlyShell` or `replaceShell`. The adapters
  check this first (section 4) and refuse with a clear reason. The launcher also throws when it is handed one. That is a
  second guard and stops a session from running with a credential readable by its commands.
- The loopback port of the bridge is reachable by other local processes, unlike the Linux netns. Every route used here
  must carry a per-session `bearer` stand-in, which the proxy checks, so another local process cannot spend the
  credential. `modelProxyPlan` and the gateway route already do this. The Codex key route must get one (section 4).

```ts
/** Can the path-limited Seatbelt box start here and does it hold? Cached ten minutes; `run` is a test hook. */
export function probeMacScopedBox(
  platform: NodeJS.Platform = process.platform,
  now: () => number = Date.now,
  run?: (bin: string, args: string[], cwd: string) => { status: number | null; stderr: string },
  exists?: (p: string) => boolean,
): { ok: boolean; reason: string }
```

- Non-darwin returns `{ ok: false, reason: 'the Seatbelt box runs on macOS only' }`. `macBoxMissing(exists)` returns
  `sandbox-exec is missing (macOS only)`. Otherwise it makes a temp dir with `in/` and `out/` and generates the profile
  with the same generator from a plan whose `writeScope` is `{ dirs: [in], files: [] }`. It runs
  `sandbox-exec -f p.sb /bin/sh -c 'touch in/x && ! touch out/y 2>/dev/null'`. Exit 0 means ok ("Seatbelt box
  (sandbox-exec) with a write scope"). Anything else means not ok, and the reason names the cause, for example
  `the Seatbelt profile was rejected: <first stderr line>` or `exit <n>`. This proves both "the profile is accepted" and
  "a write outside the scope fails" on the actual machine.
- `resetMacScopedProbe()` is a test hook (as `resetHarnessProbe`).

### 3. Selector (sandbox/path-limited.ts)

```ts
export type PathLimitedEnforcement =
  | { kind: 'runner-box' }                 // Linux/WSL2: bubblewrap (unchanged)
  | { kind: 'seatbelt' }                   // macOS: the runner's Seatbelt box (new)
  | { kind: 'refused'; reason: string };

pathLimitedEnforcement(i: { runtime; platform; codexSandbox?; probe; seatbeltProbe?: () => {ok, reason} })
```

- `platform === 'darwin'`: run `i.seatbeltProbe ?? probeMacScopedBox` inside try/catch (a throw counts as a failure).
  If it is ok, return `{ kind: 'seatbelt' }` for all four runtimes. `codexSandbox` is ignored on darwin: a path-limited
  Codex session never uses Codex's own profile, and the runner's box replaces it. If it is not ok, return
  `refused: pathLimitedEditRefusal(\`the runner's macOS sandbox (Seatbelt) cannot start here (${reason})\`)`.
- Any other non-linux platform: keep the current refusal text. Linux: the code path stays byte for byte as it is.
- `harnessWriteScope`: keep the signature and add the optional `seatbeltProbe` passthrough. Its result does not change.
  The box kind follows from the platform, and the adapters choose the launcher with a new helper,
  `scopedLauncherFor(platform)`: darwin gives `'seatbelt'`, and anything else gives `'bwrap'`, as today.

### 4. Adapters

- **Claude Code** (`spawnScoped`). On darwin, replace `(this.host.launch ?? launchInHarnessSandbox)` with
  `(this.host.macLaunch ?? launchMacScopedBox)`. The model access is built inside `cmd(port)`:
  `directModelAccess(plan, port)` / `backendModelAccess({..., bridgePort: port})` and `scopedClaudeEnv`. `access.routes`
  are needed before the launch: build the access once with a placeholder port to get the routes, then rebuild the env in
  `cmd(port)`. Or split `directModelAccess` into routes and env (preferred, small). `scopedClaudeSandbox` gets no `linux`
  block on darwin (already supported). The darwin refusals come before any credential file is written, with
  `pathLimitedEditRefusal(...)` text:
  - Bedrock or Vertex backend (`access.hiddenFiles` or `access.unsetForShell` not empty): `the backend credential cannot
    be kept from the agent's commands in the macOS sandbox`.
  - Direct Anthropic and gateway run (route plus bearer, no credential in the box).
  - `scopedBoxProbe(platform)` stays the Linux probe. On darwin the selector uses `seatbeltProbe`. Add a host hook
    `this.host.seatbeltProbe` for tests, next to `scopedProbe`.
- **Codex.** Make `assertRole` pass `{ harness: sandboxKind()==='harness', osWriteLimit: <darwin && path-limited ?
  probeMacScopedBox().ok : undefined> }`. In `start`, on darwin with a path-limited role, call `runHarness` (not
  `startProfiled`) with `writeScope`. `runHarnessIn` chooses the Seatbelt launcher on darwin and then:
  - ChatGPT login (`sel.via === 'login'`): refuse (`the login file cannot be kept from the agent's commands in the macOS
    sandbox`). Key auth runs.
  - The key route gets `bearer: <per-session nonce>` and `CODEX_API_KEY` in the box is that bearer (today it is a fixed
    placeholder).
  - No `replaceShell`, no `hiddenFromShell`. `unsetForShell` is not needed there: Codex's own
    `shell_environment_policy = { inherit = 'none', set = shellEnv }` keeps its variables from its commands. Test it.
  - `buildCodexHarnessCommand({... bridgePort: port })` inside `cmd(port)`.
  - The probe for `runHarness` on darwin is `probeMacScopedBox`, not `probeSandbox()` (which is the bwrap probe for
    harness, and `codex sandbox` for native).
  - Non-path-limited Codex sessions on macOS stay on `startProfiled` (unchanged).
- **Gemini, opencode**: no code change beyond the selector. On darwin the selector returns `seatbelt`, then `run()` throws
  `the Gemini CLI sandbox is unavailable: ...` (and the same for opencode), because those runtimes have no macOS box for
  any role (finding 5). That fails closed. The real-Mac step 8 reports them as unavailable. A runtime-wide macOS box for
  them is a backlog item, not this card.

### 5. Shared rules (packages/shared/src/models/runtimes.ts)

```ts
export interface RuntimeEnvironment {
  harness?: boolean;
  /**
   * The runner's OS-level write limit for path-limited edit can start here (bubblewrap on Linux/WSL2, Seatbelt on macOS).
   * Unknown (the server, the web): absent.
   */
  osWriteLimit?: boolean;
}
export const OS_WRITE_LIMIT_MISSING_REASON =
  "the runner's operating-system write limit (bubblewrap on Linux, Seatbelt on macOS) cannot start here";
```

- In `runtimeRoleRefusal`, before `if (!g) return null`, add a check for any runtime, Claude Code included. When it is not
  DevOps, not the CEO, `isPathLimitedEdit(role)` and `env.osWriteLimit === false`, return
  `{ guarantee: 'path_scoped_writes', message: pathLimitedEditRefusal(OS_WRITE_LIMIT_MISSING_REASON) }`.
- Codex line: `g.pathScopedWritesNeedsHarness && env.harness === false && env.osWriteLimit !== true` refuses with
  `NOT_RUNNER_SANDBOX_REASON`. With `osWriteLimit: true` (macOS with a working Seatbelt box) it is allowed.
- Update the `pathScopedWrites` / `pathScopedWritesNeedsHarness` doc comments: "the runner's own sandbox: the harness box
  on Linux, the Seatbelt box on macOS".
- The server and the web keep calling the same function without `env`. They allow the role, as today, and the runner
  decides at session start with the real probe, using the same function and the same text. This removes today's
  disagreement on every Mac (the server allowed it and the runner always refused). The only remaining gap is a Mac whose
  `sandbox-exec` is broken: the server cannot know that yet. Reporting the proven guarantee per runtime in `RuntimeInfo`
  (GWP-449 follow-up R1) closes it. That is a separate backlog item and is not in this card.

### 6. Docs

`docs/RUNNER.md`, "Path-limited edit": the selector table (darwin goes to Seatbelt for Claude Code direct and gateway, and
for Codex with a key; Codex login, Bedrock and Vertex are refused on macOS with the reasons; Gemini and opencode are not
available on macOS), the profile rules, `/tmp` not writable, and the probe. Matrix rows ~1987/~2004 ("no on macOS")
become "yes (Seatbelt) on macOS". `docs/ARCHITECTURE.md`: the `osWriteLimit` flag.

## Files to change

| File | Change |
|---|---|
| `apps/runner/src/box/macos-profile.ts` | add `MacScopedProfileInput`, `macScopedProfile`, exported SBPL helpers; DevOps profile untouched |
| `apps/runner/src/box/macos-launch.ts` | add `launchMacScopedBox`, `probeMacScopedBox`, `resetMacScopedProbe` |
| `apps/runner/src/sandbox/path-limited.ts` | `seatbelt` kind, darwin branch, `seatbeltProbe`, `scopedLauncherFor` |
| `apps/runner/src/adapters/claude-code.ts` | `pathLimitedScope` passes the Seatbelt probe; `spawnScoped` darwin launcher, backend refusals; host hooks `macLaunch`, `seatbeltProbe` |
| `apps/runner/src/adapters/claude-scoped-box.ts` | split routes and env of the model access so the env can take the bridge port after launch |
| `apps/runner/src/adapters/codex.ts` | `assertRole` with `osWriteLimit`; darwin path-limited goes to `runHarness` with the Seatbelt launcher; key route bearer; login refused on macOS |
| `apps/runner/src/adapters/gemini.ts`, `opencode.ts` | none (pass `seatbeltProbe` only if the host hook exists for tests) |
| `packages/shared/src/models/runtimes.ts` | `osWriteLimit`, `OS_WRITE_LIMIT_MISSING_REASON`, the two rule changes, comments |
| `docs/RUNNER.md`, `docs/ARCHITECTURE.md` | as above |
| tests | see below |

## Acceptance criteria mapped

| AC | Design part | Proof |
|---|---|---|
| Architect finishes a small card on a real Mac (Claude Code) | §2, §4 Claude Code | owner's Mac run (builder asks through the manager) |
| Writer finishes a small card on a real Mac | same | owner's Mac run |
| A write outside the scope or under a protected `.git` path fails, file unchanged | §1 write rules (cwd `ro-bind` deny, `protectedGitPaths` deny after allows); the probe proves the outside-write failure on every start | unit test on the profile text, plus the Mac run |
| Profile cannot start: refused with a clear message, no session | §2 probe, §3 darwin refusal, launcher throws on `macBoxMissing` | unit: `seatbeltProbe` down or throwing gives `refused` with the cause; `probeMacScopedBox` with `exists` false or `run` exit 1 gives a reason. Plus the Mac run step 7 |
| Selector: darwin gives Seatbelt for all four; Linux unchanged | §3 | `path-limited-edit.test.ts` table: Linux rows unchanged; darwin rows for the 4 runtimes (codex `native` and `harness`) give `seatbelt` with the probe up and `refused` with it down |
| Profile allows only scope plus runtime paths, denies other writes | §1 | new test `macos-scoped-profile.test.ts`: a sample scope (two dirs, a glob-derived file, a protected `.git` file), assert the ordered allow and deny lines, that no `(allow file-write*` names the cwd itself or `/private/tmp`, that the `.git` deny comes after the cwd-level allow, network only to `localhost:<port>`, `MACH_NEVER` absent |
| Shared rules agree | §5 | shared `path-limited-edit.test.ts` / `role-guarantees.test.ts`: Codex `{harness:false}` refused, `{harness:false, osWriteLimit:true}` allowed, any runtime incl. `claude-code` with `osWriteLimit:false` refused, `{}` unchanged for every role |
| DevOps profile and Linux tests unchanged; suites, typecheck, lint pass | §1 keeps `macDevopsProfile` untouched; Linux code paths byte for byte | `box-work-dirs`, `quiet-approvals-phase-b`, `claude-scoped-box` unchanged and passing; full runner and shared unit suites, typecheck, lint |

## Tests (Linux CI, no Mac needed)

1. `apps/runner/test/macos-scoped-profile.test.ts` (new): the generator on a real temp git worktree through
   `harnessMounts(plan)` with a `writeScope` from `writeScopeFor(wt, ['docs/**', 'notes/**', '*.md'])`, so the scope list
   is the real one. Assert the order and the rules listed in the table above, the hidden reads, and the re-opened plan
   paths. The DevOps profile output for a fixed input stays identical (snapshot already in `quiet-approvals-phase-b`).
2. `probeMacScopedBox`: linux gives not ok. darwin with `exists` false gives `sandbox-exec is missing`. darwin with `run`
   returning exit 1 and stderr gives `profile was rejected` plus the line. darwin with `run` returning 0 gives ok. Also
   check the cache and the reset.
3. `path-limited-edit.test.ts`: extend the table (all four runtimes on darwin, probe up and down, a throwing probe).
   `harnessWriteScope` on darwin with the probe up returns the scope.
4. Claude Code adapter (`claude-scoped-box.test.ts` style, with `host.platform: 'darwin'`, `host.macLaunch` stub and
   `host.seatbeltProbe`): the launch receives a plan with `writeScope` and a `cmd(port)` whose env has the model base
   URL on that port and no credential. Bedrock and Vertex are refused on darwin. Probe down gives `runtime_role_refused`
   before any credential file exists.
5. Codex adapter (`codex-adapter.test.ts` style, darwin): the architect with a key goes to the Seatbelt launcher with
   `sandbox_mode=danger-full-access`, `openai_base_url` on the bridge port, and a bearer route. With a login it is
   refused. A builder on darwin is unchanged (`startProfiled`).
6. Shared tests as in the table.

## Risks

- **Untested on a Mac.** SBPL operations a CLI needs at runtime may be missing (for example `ipc-posix-shm`,
  `file-ioctl` on a tty, `/private/var/folders` cache writes). Mac QA finds them. Any addition must be one named
  operation with a comment. It must never be a broader `file-write*` or `network*` rule.
- **Last-match semantics** are relied on, as `macDevopsProfile` does. The probe checks one deny-over-allow case on every
  start. The Mac run checks the `.git` case.
- **Real paths.** A path that is not resolved does not match. The launcher resolves every dest. A test feeds `/tmp`-style
  links (on Linux, a symlinked temp dir) and checks that the real path is written.
- **Loopback bridge is host-visible.** Mitigated by the per-session bearer on every route (Codex key route: new).
- **GWP-523** works in the same files. Reuse the helpers. Whichever card merges second resolves the import list.
- **Large change** (four modules plus shared plus docs). The card is already marked large.

## Mac QA request (builder, after the unit tests pass)

Ask the owner through the manager (`aom question`) for one run on a real Mac from the card branch:
(1) an architect design card and (2) a writer docs card on Claude Code (direct login), both finished. (3) In one shift
(or a test prompt), write outside the scope and to `.git/config` (the worktree `.git` file): both get EPERM and the files
are unchanged. (4) Make `SANDBOX_EXEC` unavailable (a test build pointing at a missing path) and confirm the role is
refused with the message and no session starts. (5) Codex with an API key if installed. Gemini and opencode are expected
to stay unavailable on macOS. The card is not done before that report.

## Follow-ups (backlog suggestions)

- Gemini CLI and opencode on macOS: run the whole CLI in a runner Seatbelt box (every role), so those runtimes are
  available on a Mac.
- Runner reports the proven guarantees per runtime in `RuntimeInfo` (GWP-449 R1), so the server's placement uses
  `osWriteLimit` for a specific workstation.
- macOS: a way to hide a credential file from the agent's commands (Codex login, Vertex key), to lift the two macOS
  refusals.
