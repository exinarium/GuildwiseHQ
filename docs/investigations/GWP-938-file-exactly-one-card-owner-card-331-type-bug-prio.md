# GWP-938: a Seatbelt private space for runs, steps, checks and suites on macOS

Status: design, ready to build. Repository GuildwiseHQ, module `apps/runner` (base `release/guildwise2.0`).

## 1. Question

On a Mac with the default sandbox setting `required`, nothing that `RunManager` launches can start: a test copy's
`install` step fails in 0.3 s with exit 127. The same gate refuses handoff checks, worktree installs and regression
suites. How do we give these processes a macOS box that is no weaker than the Linux bubblewrap profile, built from the
existing `apps/runner/src/box` generators, without changing Linux and without running anything outside a box?

## 2. Findings (read in the code, base `e592b3b62`)

### 2.1 The cause

- `RunManager.sandboxKind` (`runs/manager.ts:1519`) returns `sandboxed` only when `launcher.sandboxAvailable()` is
  true. Otherwise, with `required`, it throws: `the private space for services (bubblewrap) is not available on this
  computer: install bubblewrap (apt install bubblewrap) ...`.
- `ServiceLauncher.sandboxAvailable` (`runs/sandbox.ts:301`) returns `false` on every platform that is not `linux`
  (line 303). So on darwin the throw is certain.
- `runStep` (`manager.ts:1923`) catches the throw and calls `finish(127, 'could not start: <message>')`. The reason
  goes into the step log only. `replayPlan` (`manager.ts:1024`) then reports `step "install" failed (exit 127)`, and
  that is the text the run page and the DevOps engineer see (`run.replay.failed`, then server
  `applyRunReplayFailed` puts it into `run_environments.last_error`).
- `checkLaunch` (`manager.ts:1570`) calls the same `sandboxKind`. Every caller depends on it: the supervisor's handoff
  checks (`supervisor.ts:4580, 4640, 4991, 5036, 8089, 8243, 8445, 8858, 8889`), `prepareNewWorktree` and
  `ensureE2eBuild` (through `toolchain/prepare-worktree.ts`, which turns the throw into "skipped"), `suiteLaunch`
  (sandbox suites), post-merge checks (`checks/post-merge.ts`), CI (`ci/executor.ts` via `run-jobs.ts`), and
  maintenance prep (`runner.ts:3379`). On a Mac, handoff checks fail with `error` and the bubblewrap text, and worktree
  installs are silently skipped.
- `checksIsolated` (`manager.ts:1531`) also needs `networkIsolationAvailable` (Linux only). That stays false on macOS,
  which is correct (see 4.5).
- `release-docs-prep-exec.ts:207-215` refuses any non-Linux platform, and its text names "Linux bubblewrap" and `apt`.
- `ci/executor.ts:234` returns `CI_NO_SANDBOX` ("... the sandbox (bubblewrap) is not available ...") when
  `sandboxAvailable()` is false. `CI_SANDBOX_REQUIRED` (`manager.ts:223`) also names bubblewrap, but it is raised when
  the mode is `off` or `best_effort`, so bubblewrap is the wrong cause to name there on any platform.

### 2.2 What the Linux run box guarantees (the bar to meet)

From `bwrapSetup` (`runs/sandbox.ts:140`):

| Rule | Linux mechanism |
| --- | --- |
| Whole filesystem readable, read-only | `--ro-bind / /` |
| Unreadable: runner data dir, credential folders of the real home (`homeSecretsOf`), owner sign-in folders, container runtime sockets/dirs (`containerRuntimeMasks`, incl. `/var/run/docker.sock`), `/run/user/<uid>`, `extraMasked` | `--tmpfs` / `--ro-bind /dev/null` over `maskedPaths(spec)` |
| Readable again, never writable: the clones' git dirs, `readOnly` | `--ro-bind` after the masks |
| Writable: the run worktrees, the shared cache root, the private run tmp dir (bound over `/tmp`), a unit run's test root | `--bind` |
| No Docker socket | mask + Unix sockets not reachable |
| Network: `host` for steps/services, `none` for checks (private namespace, loopback only) | `--unshare-net` when `network: 'none'` |
| Env not on the command line | `--args 3` + `--clearenv --setenv` over fd 3 |
| HOME/TMPDIR | `/tmp/home`, `/tmp` (inside the bound run tmp) |
| Honest fallback | when `--unshare-net` fails: a one-time warning, checks run with the host network and offline env |

### 2.3 What the macOS generators give us already

- `box/macos-profile.ts` `macScopedProfile(MacScopedProfileInput)` is the path-limited edit profile (GWP-487). It is built
  from a `Mount[]` list, which is the same model as the Linux mounts:
  - `(deny default)`; all reads allowed, then `hiddenReads` + `hiddenReadPatterns` + `~/.claude*` + keychains denied,
    then every `bind`/`ro-bind` dest re-opened. This is bubblewrap's "mask, then re-bind" order.
  - Writes are allowed only for `bind` dests and the standard devices, and denied for `ro-bind`/masks (parents first).
    `~/Library/LaunchAgents` is never writable.
  - `mach-lookup` is limited to `MACH_ALLOW`. That list has no launchd, LaunchServices, AppleEvents or keychain.
  - Signals and process info reach only processes in the same sandbox.
  - Programs may start only from `MAC_SCOPED_EXEC` and the mounted paths.
  - The only network is `(remote ip "localhost:<proxyPort>")` plus the IPC socket.
- `box/macos-launch.ts` has `SANDBOX_EXEC`, `macBoxMissing()`, `realOrSelf()`, `resolvedMounts()`,
  `macHiddenReads()`, `macHiddenReadPatterns()`, `probeMacScopedBox()` (a real `sandbox-exec` trial with a write
  scope) and `launchMacScopedBox()`. `launchMacScopedBox` does not fit runs: it starts an egress proxy and refuses any
  launch without a write scope.
- So the generator is reusable. What runs need and it does not have is **network shape** (host IP network for steps and
  services, loopback only for checks, Unix sockets only inside the box's own folders, never a container socket) and
  **program start** (bubblewrap lets any readable binary run, e.g. `/opt/homebrew/...`, `~/.local/share/guildwise/toolchains/...`).

### 2.4 Toolchains on PATH (R6)

- `RunManager.baseEnv(true)` builds PATH from `deps.pathDirs()`. `runner.ts:1659` wires that to
  `this.toolchains.resolve().pathDirs`, and `ToolchainRegistry.resolve()` (`toolchain/registry.ts:556`) re-lists the
  persisted and detected entries **on every call**. A tool that was just installed is on the PATH of the next launch, with
  no runner restart. This already works. The card only asks us to prove it with tests (unit and on a real Mac).
- Guildwise's toolchains live in `~/.local/share/guildwise/toolchains/bin` (`toolchain/exec.ts:35`, `user-install.ts:41`).
  That is under the real home and not hidden. The Seatbelt profile therefore must let programs start from there, and
  from symlink targets below it (Seatbelt checks the resolved path). The `execAnywhere` switch in 4.2 covers this.

### 2.5 The failure text (R7)

- Steps: the reason is in the log only, and the run page gets `step "install" failed (exit 127)`. The `aom run step` answer
  to the DevOps engineer also says `failed (exit 127)`. It shows the reason only in the log tail.
- Services: `spawnService` puts the bare message into `lastError`, with no `could not start:` prefix.
- Web: `RunTestPanel.tsx:210` already shows `failureReason ?? lastError` (up to 800 characters). The server copies
  `msg.reason` into `last_error` verbatim. **No web change is needed**: fixing the runner's reason text is enough for the
  run page and the DevOps request.

## 3. Options

### A. Seatbelt run box from `macScopedProfile`, extended with a run network and exec mode (recommended)

Build a `Mount[]` from the same `SandboxSpec` the Linux box uses and feed it to `macScopedProfile`. Add two optional
inputs to it: `network` (in place of the proxy port) and `execAnywhere`. Existing callers pass neither, so their profile
text stays byte-identical. There is one generator and one source of what is visible and writable (the `SandboxSpec`).

- Pros: meets the card's "reuse the generators" constraint. It follows the Linux rules one to one (table in 4.3). There is
  no proxy process per run, and services keep running after the runner restarts.
- Cons: checks cannot get a private loopback on macOS (Seatbelt has no network namespace). We enforce loopback-only
  egress and show the honest warning that the loopback is shared.

### B. `launchMacScopedBox` as it is (egress proxy, write scope)

- Rejected. It needs a write scope and refuses launches without one. Services would need a long-lived proxy and bridge
  that the runner cannot re-adopt after a restart. Steps such as `npm install` would need an allowed-host list the Linux
  run box does not have (Linux steps use the host network). That would be a behaviour difference, not parity.

### C. A new hand-written run profile

- Rejected by the card's constraint, and it would be a second source of truth for the masks.

### D. Run outside the box on macOS, or change the default away from `required`

- Forbidden by the card.

## 4. Design (option A)

### 4.1 `ServiceLauncher` knows two boxes (`runs/sandbox.ts`)

```ts
export type RunBox = 'bwrap' | 'seatbelt';

constructor opts += {
  /** darwin: a real trial of the run profile (test hook). */
  probeSeatbelt?: () => Promise<{ ok: boolean; reason: string }>;
}

/** The box this computer gives runs, or null. Probed once per process. */
box(): Promise<RunBox | null>
//   linux  -> today's bwrap probe (unchanged code path)        -> 'bwrap' | null
//   darwin -> macBoxMissing() === null && probeMacRunBox().ok   -> 'seatbelt' | null
//   other  -> null

sandboxAvailable(): Promise<boolean>        // = (await box()) !== null   (API kept for every caller)
networkIsolationAvailable(): Promise<boolean> // unchanged: needs 'bwrap' (false on darwin)
/** Why no box can start here, in words for the owner. Never names bubblewrap/apt off Linux. */
unavailableReason(): Promise<string>
```

`unavailableReason()` texts:
- linux: exactly today's text from `sandboxKind` (Linux unchanged).
- darwin: `the private space for services (macOS Seatbelt) cannot start on this computer: <probe reason>`, where
  `<probe reason>` is for example `sandbox-exec is missing (macOS only)` or `the Seatbelt profile was rejected: ...`.
  Then the same settings hint as Linux (`"sandbox": "best_effort"` with `allowUnsandboxed`), which is the owner's own
  opt-out. There is no install hint.
- other platforms: `the private space for services is not available on <platform>`.

`probeMacRunBox()` goes in `box/macos-launch.ts`, next to `probeMacScopedBox`, in the same style: a real `sandbox-exec`
with the **run** profile from 4.2, in a temp dir. `touch in/x` must succeed and `touch out/y` must fail. It takes test
hooks `run`/`exists`. The scoped probe is not enough: a syntax problem in the new network clauses must show up here, not
at the first launch. `ServiceLauncher` caches the result for the process, like the bwrap probe.

`'required'` still fails closed. `box()` is null when sandbox-exec is missing, the profile is rejected, the probe write
escapes, or the platform is neither Linux nor macOS. `sandboxKind` then throws `unavailableReason()`.

### 4.2 Generator: `macScopedProfile` gets a run network and an exec mode (`box/macos-profile.ts`)

```ts
export interface MacRunNetwork {
  /** 'host': any IP (steps, services; Linux: the host network). 'loopback': localhost only (checks; Linux: --unshare-net). */
  ip: 'host' | 'loopback';
  /** Folders a Unix socket may be created in and reached in: the box's own writable folders (resolved). */
  unixSocketDirs: readonly string[];
  /** Single sockets the box may reach (host only: the DNS resolver `/private/var/run/mDNSResponder`). */
  unixSockets?: readonly string[];
  /** Container sockets: never created or reached, whatever else allows (emitted last). */
  deniedSockets: readonly string[];
}

export interface MacScopedProfileInput {
  ...
  proxyPort?: number;        // was required: now exactly one of proxyPort / network (throw otherwise: fail closed)
  network?: MacRunNetwork;
  /** bubblewrap's read-only root: a program may start from any path it may read (hidden reads excepted). */
  execAnywhere?: boolean;
}
```

What is emitted (only when the new fields are set; with `proxyPort` and no `execAnywhere` the text is exactly as today):

```scheme
; execAnywhere: replaces the (allow process-exec <MAC_SCOPED_EXEC + shown>) line
(allow process-exec)
(deny process-exec <the same hidden list as the file-read* deny>)

; network.ip = 'host'  (replaces the proxy line)
(allow network-outbound (remote ip "*:*"))
(allow network-bind network-inbound (local ip "*:*"))
; network.ip = 'loopback'
(allow network-outbound (remote ip "localhost:*"))
(allow network-bind network-inbound (local ip "localhost:*"))
; Unix sockets: only inside the box's own folders (+ the resolver for 'host')
(allow network-bind network-inbound network-outbound <subpaths unixSocketDirs>)
(allow network-outbound <literals unixSockets>)
; last: container sockets, whatever the lines above allow
(deny network-bind network-outbound <literals/subpaths deniedSockets>)
```

The Unix-socket clauses use the same path-filter form the file already uses for the IPC socket
(`(allow network-outbound (literal ...))`). If the real-Mac probe rejects a filter form, fix the form in the generator.
The probe and the real tests (6.3) catch that.

### 4.3 The run profile input (`runs/sandbox.ts`, pure)

```ts
/** The Seatbelt counterpart of bwrapSetup: the same SandboxSpec, as macScopedProfile input. Pure (realpath/exists injectable). */
export function macRunProfileInput(
  spec: SandboxSpec,
  o: { realpath?: (p: string) => string; exists?: (p: string) => boolean },
): MacScopedProfileInput
```

| Linux (`bwrapSetup`) | macOS (`macRunProfileInput`) |
| --- | --- |
| `--ro-bind / /` | `(allow file-read*)` (in the generator) + `execAnywhere: true` |
| masks `maskedPaths(spec)` (runner root, `homeSecretsOf`, container masks, `/run/user/<uid>`, `extraMasked`) | `hiddenReads: maskedPaths(spec).map(realOrSelf)` + `hiddenReadPatterns: macHiddenReadPatterns(realHome)`. These go in the hidden list, **not** as `tmpfs` mounts, so the worktrees and the cache under the runner root re-open exactly as the Linux re-binds do. |
| `--ro-bind` gitDirs + safe `readOnly` | `{ kind: 'ro-bind', dest: realOrSelf(d) }` (readable, write denied) |
| `--bind runTmp /tmp` | `{ kind: 'bind', dest: real(runTmp) }`. No bind over `/tmp` (R3); HOME/TMPDIR point inside it (4.4). |
| `--bind` worktrees, cacheRoot | `{ kind: 'bind', dest: realOrSelf(w) }` |
| `--bind testRoot.host testRoot.inside` | `{ kind: 'bind', dest: real(testRoot.host) }`, with `inside === host` |
| `--unshare-net` (`network: 'none'`) | `network.ip = 'loopback'`, no resolver socket |
| host network | `network.ip = 'host'`, `unixSockets: ['/private/var/run/mDNSResponder']` |
| Docker socket masked | `deniedSockets`: every container mask (`containerRuntimeMasks()` + the real targets, e.g. `/private/var/run/docker.sock`) + `~/.docker`, `~/.colima`, `~/.orbstack`, `~/.rd`, `~/Library/Containers/com.docker.docker` (a new `MAC_CONTAINER_SOCKET_DIRS` list in `macos-profile.ts`). Unix sockets outside the box's folders are denied anyway; this list is the explicit last rule. |
| `.NET user secrets` ro-bind at `/tmp/home/.microsoft/usersecrets` | services only: a symlink `<runTmp>/home/.microsoft/usersecrets -> ~/.microsoft/usersecrets`. It is readable on both platforms already; this only lets `dotnet` find it from HOME. Seatbelt checks the resolved path, so re-pointing the link gives nothing. |
| `--die-with-parent` | not used (only docs prep wants it, and docs prep refuses on macOS, see 4.7) |
| `home` | `realOrSelf(realHome)`. This gives `~/.claude*` and keychains a read deny and `~/Library/LaunchAgents` a write deny (from the generator). |
| `unixSocketDirs` | the resolved writable dests (runTmp, worktrees, cacheRoot, testRoot) |

Every dest is resolved (`/tmp` to `/private/tmp`, `/var` to `/private/var`), as `launchMacScopedBox` does. The caller
`mkdir`s `runTmp`, `runTmp/home` and `runTmp/tmp` before the realpath.

`seatbeltCommand(spec, argv, profileDir)` writes `macScopedProfile(macRunProfileInput(spec))` to
`<profileDir>/run-<sha256(text)[0:16]>.sb` (dir 0700, file 0600, write to a temp name then rename, skip if it is already
there). It returns `{ cmd: SANDBOX_EXEC, args: ['-f', file, ...argv] }`. **`profileDir` = `<runner root>/run-boxes`.**
The runner root is in the hidden reads, so no boxed process can read or rewrite a profile that a later launch uses.
`runTmp` must not be used here: it is writable by the box. `sandbox-exec` reads the file before it confines itself and
then `exec`s the command, so the pid, the process group and `ps` start time stay the command's. `stopGroup`,
`sameProcess` and re-adoption keep working (`runs/proc.ts` already handles darwin through `ps -o lstart=`).

### 4.4 `RunManager` (`runs/manager.ts`)

1. `sandboxKind` is unchanged in shape. The throw uses `await this.launcher.unavailableReason()`.
2. `baseEnv(sandboxed, inside = { home: SERVICE_HOME, tmp: '/tmp' })`: replace the literal `/tmp/home...` and `/tmp`
   values with `inside.home` and `inside.tmp` (HOME, TMPDIR, TMP, TEMP, XDG_*, DOTNET_CLI_HOME). Linux passes the
   defaults, so the values are identical.
   Seatbelt passes `{ home: real(runTmp)/home, tmp: real(runTmp)/tmp }`. TMPDIR is a **sub-folder**, so a unit run's
   test root (`<tmp>/test-root`) lies outside TMPDIR, as on Linux, where it is outside every tmp root.
3. `ensureRunTmp` also creates `<runTmp>/tmp` (0700).
4. `launch()`: when `await this.launcher.box() === 'seatbelt'` and the kind is `sandboxed`:
   - `cmd/args` come from `seatbeltCommand(spec, argv, join(paths.root, 'run-boxes'))`, with the same spec as today
     (`network` left out means `host`) and `userSecrets` for services (the symlink from 4.3).
   - **No `fdArgs`**. `env = { ...this.baseEnv(true, inside), ...extraEnv }` is the spawn environment itself.
     `sandbox-exec` passes it through. It is not on the command line, and macOS shows another process's environment
     only to the same user or root. On Linux, bwrap does not hold the env.
   - The systemd scope is not available on darwin (`scopeAvailable` is Linux-only), so nothing changes there.
5. `checkLaunch()`, seatbelt branch:
   - `network: 'none'` (the default) maps to the `loopback` profile. The returned `network` is `'none'`, meaning "no
     network beyond loopback".
   - No service forwards: the loopback is the host's, so the declared test services are reachable directly. This is the
     same as the host-network branch today. Forwards stay bwrap-only (`network === 'none' && box === 'bwrap'`).
   - testRoot: `host = inside = real(tmp)/test-root`. `checkTestRootInside` stays bwrap-only.
   - One warning per process (the honest warning, as on Linux when `--unshare-net` fails):
     `macOS private space: the checks have no network beyond loopback, but the loopback is this computer's own (macOS
     has no private network for a process): a check can reach programs listening on local ports here, and checks
     share ports, so they run one at a time.`
   - Return `{ cmd: SANDBOX_EXEC, args, env, sandbox: 'sandboxed', tmp, network, testRoot? }` with no `fdArgs`.
     `withExtraEnv` and `checks/run.ts capture` already handle a launch without fd 3.
   - `checksIsolated()` stays false on darwin (`networkIsolationAvailable` needs bwrap), so the supervisor runs unit
     jobs one at a time (`handoffConcurrency`).
6. `CI_SANDBOX_REQUIRED` becomes platform-neutral: `CI checks run only in the private space, and runs outside it are
   switched on or the private space is off on this computer`. It fires only for the `off`/`best_effort` fallback, so
   bubblewrap was never the cause. Keep the export name. `check-launch-require-sandbox.test.ts` uses the constant.
7. R7, "could not start":
   - `StepState` (`runs/state.ts`) gets `startError?: string`. In `runStep`, the launch `catch` and the child
     `'error'` set `step.startError` before `finish(127, ...)`.
   - `replayPlan`: when `step.startError` is set, the reason is `step "<name>" failed (could not start: <startError>)`.
     Otherwise it is today's `failed (exit N)`. This reaches `run.replay.failed`, the server's `last_error`, the run page
     (`RunTestPanel`) and the DevOps request.
   - The `run.step` answer: `Step "<name>" failed (could not start: <startError>).` plus the tail. The existing
     `runs-p2.test.ts:368` expectation `/failed/` still holds.
   - `spawnService` catch: `svc.lastError = 'could not start: ' + message`. The child `'error'` path already says
     `could not start:`.
8. The doc comments at `manager.ts:121` and `runs/sandbox.ts:14` say "bubblewrap". Extend them to name the macOS box
   (docs only).

### 4.5 Why checks get loopback, not a private network

Seatbelt can filter by address (`localhost` or `*`) but cannot give a process its own network stack. Denying every
socket would break test runners that use loopback: vitest workers, dev servers in integration-style unit tests, and
declared test services. So checks get loopback-only egress, which is enforced, and the honest warning in 4.4.5 about
the shared loopback. DNS: the check profile does not allow the resolver socket, which matches Linux, where `--unshare-net`
has no DNS. Whether `localhost` still resolves without mDNSResponder must be confirmed on a Mac (test M5). If it does not,
the fallback is to allow `/private/var/run/mDNSResponder` in the loopback profile too and add "name lookups go to the
computer's resolver" to the warning. No other change.

### 4.6 CI (`ci/executor.ts`): gets the macOS box

CI launches go through `checkLaunch({ requireSandbox: true, network: 'none' })`, so CI runs in the Seatbelt loopback
box once `sandboxAvailable()` is true on darwin. No extra code is needed for the launch. Change line 234 to use
`ciNoSandboxText(platform, await launcher.unavailableReason())`: on Linux it returns today's `CI_NO_SANDBOX` unchanged,
on darwin `CI checks run only in the private space, and the private space (macOS Seatbelt) cannot start on this
workstation: <reason>. Nothing ran on the host`. Limitation: a declared CI test service must listen on a loopback
address. Seatbelt cannot allow one specific non-loopback IP, and today's CI services are loopback ports.

### 4.7 Release docs prep (`git/release-docs-prep-exec.ts`): fails clearly on macOS

Recommendation: **clear refusal, no macOS box in this card.** The docs-prep steps run Playwright/Chromium and ffmpeg
(videos). Chromium under a `(deny default)` profile with the `MACH_ALLOW` list will almost certainly not start, and the
owner runs release prep on the Linux devbox. Change only the darwin text (line 209) to:
`release prep step '<label>' could not start: the release prep runs its commands only in the Linux private space, and
this computer runs macOS. The command was not run.`
This text names neither bubblewrap nor apt. Keep line 212 Linux-only as it is. If the owner wants release prep on a Mac
later, `seatbeltCommand(docsPrepSandboxSpec(...))` is the starting point (suggest a backlog item).

### 4.8 What does not change

- Linux: `bwrapSetup`, `bwrapArgs`, `sandboxCommand`, fd-3 env, the netns probe and warning, forwards, test root, all
  texts except `CI_SANDBOX_REQUIRED` (4.4.6). `box()` on Linux is today's probe.
- The default `sandbox: 'required'` (`config.ts:52`).
- Docker-flagged steps, services and `runsIn: 'docker'` suites run outside the box only with the project and computer
  opt-in, the same on both platforms.
- `launchMacScopedBox`, `macDevopsProfile` and every existing `macScopedProfile` caller: the profile text is
  byte-identical (regression test in 6.1).
- Out of scope: GWP-934 (DevOps engineer on macOS, `adapters/claude-code.ts`), GWP-935 (setup waits for tools,
  `toolchain/path-env.ts`; this card does not edit it), merge-check's own bwrap box.

## 5. Acceptance criteria to design

| AC | Where it is met |
| --- | --- |
| Darwin unit test reproduces (launch throws bubblewrap error, runStep 127), then passes | 6.1 T1: fails on base (no `probeSeatbelt` hook, so darwin gives the bubblewrap text and exit 127), passes after 4.1 + 4.4.4 |
| Install step, service, handoff check start in sandbox-exec with their own exit code | 4.4.4 / 4.4.5; unit T2/T3 (command shape), Mac M1-M4 |
| Default stays `required`; nothing on macOS outside a box under `required` | 4.1 fail-closed, 4.8; T4 |
| Credential folders, runner data dir unreadable; writes only worktrees/caches/private tmp; Docker socket refused | 4.3 table; T5 (profile text), M3 (real) |
| Service listens on loopback and is reachable; check cannot go beyond loopback (or warning) | 4.2 network clauses, 4.4.5 warning; T5/T6, M2/M4 |
| HOME/TMPDIR = real private folder, nothing over /tmp | 4.3 (no `/tmp` bind), 4.4.2; T3, M6 |
| node/npm on PATH right after install, no restart | 2.4 (already per-launch), `execAnywhere`; T7, M1 |
| `could not start: <reason>` on the run page and to DevOps; no bubblewrap/apt on macOS | 4.1 texts, 4.4.7, 2.5 (web shows `last_error`); T8 |
| Linux unchanged | 4.8; existing bubblewrap tests + full runner suite |
| docs prep and CI: box or clear failure, said in handoff | 4.6 (CI: box), 4.7 (docs prep: clear failure); T9/T10 |
| Handoff lists the Mac-only tests | 6.3 |

## 6. Tests

### 6.1 Unit tests on Linux (platform `darwin`, injected hooks)

New file `apps/runner/test/macos-run-box.test.ts` (and small additions to existing files):

- **T1 (R1 reproduction)**: a `RunManager` with `sandboxMode: required`, `launcher: new ServiceLauncher({ platform:
  'darwin', probeSeatbelt: async () => ({ ok: true, reason: '' }), noScope: true })` and a `spawnImpl` stub that records
  the call and emits `exit 0`. Run `run.step` `install`. Expect the step `ok`, exit 0, spawn `cmd === SANDBOX_EXEC`. On
  the base commit it fails: the step ends with exit 127 and the log has `bubblewrap`. Also `checkLaunch` on the same
  manager resolves with `sandbox: 'sandboxed'` and does not throw.
- **T2 (service)**: `spawnService` through `run.service` with the stub: `cmd === SANDBOX_EXEC`, `args[0..1] === ['-f',
  <file under <root>/run-boxes>]`, no fd 3 in `stdio`, the profile file has `(allow network-bind network-inbound (local
  ip "*:*"))`.
- **T3 (env, R3)**: the spawned env has `HOME === real(runTmp)/home`, `TMPDIR === real(runTmp)/tmp`, no value starts
  with `/tmp/home`, and the profile has no `/tmp` entry other than the real run tmp.
- **T4 (fail closed)**: darwin with `probeSeatbelt` `{ ok: false, reason: 'sandbox-exec is missing (macOS only)' }`
  under `required`: the step fails, the replay reason/`run.step` answer contains `could not start:` and `sandbox-exec is
  missing`, and none of the texts match `/bubblewrap|apt/i`. `best_effort`+`allowUnsandboxed` still gives `off` (as
  today). `platform: 'win32'`: `box()` is null.
- **T5 (profile text)**: `macScopedProfile(macRunProfileInput(spec))` for a fake home with `.ssh`, `.aws`, a runner root
  with a worktree and cache below it, and a container socket. Checks: the `file-read*` deny holds `~/.ssh`, `~/.aws` and
  the runner root; the re-open holds the worktree and cache; `file-write*` allows exactly runTmp, worktrees, cache (+ test
  root) and the devices; gitDirs are denied for writes; the last network rule denies the docker socket and `~/.docker`;
  there is no `(remote ip "*:*")` in the loopback variant; `(allow process-exec)` is followed by the hidden deny.
- **T5b (no regression)**: `macScopedProfile` with the existing inputs of `macos-scoped-profile.test.ts` gives
  byte-identical text, and `proxyPort` + `network` together (or neither) throws.
- **T6 (checks)**: darwin `checkLaunch({ network: 'none', services: [...] })` gives the loopback profile, no `forwards`,
  `network: 'none'`, the warning logged once with the text from 4.4.5 (no bubblewrap), and `checksIsolated()` false.
  `testRoot: true` gives `AOM_TEST_TMP === real(tmp)/test-root`, writable in the profile.
- **T7 (R6)**: `pathDirs` returns a mutable array. Launch a step, push `<home>/.local/share/guildwise/toolchains/bin`
  (simulating an install), launch again on the same manager: the second spawn's `PATH` starts with that folder. Add a
  `ToolchainRegistry` test: an entry persisted after the first `resolve()` appears in the next `resolve().pathDirs`
  without a new registry.
- **T8 (R7)**: a launch that throws (darwin, probe not ok) during a replay: `run.replay.failed.reason` equals
  `step "install" failed (could not start: ...)`. A service launch throw gives `lastError` starting with `could not start:`.
  On Linux the wording `runs-p2.test.ts` checks still holds.
- **T9 (CI)**: `ci-executor.test.ts`: a darwin launcher without a box returns the darwin text (no bubblewrap), a Linux
  one returns `CI_NO_SANDBOX` unchanged, and a darwin launcher with a box reaches `checkLaunch` with `requireSandbox`.
- **T10 (docs prep)**: `release-docs-prep-exec.test.ts:261-266`: update the darwin expectation to the 4.7 text, plus
  `not.toMatch(/bubblewrap|apt/)`. This is a unit test, so the builder may change it.
- `probeMacRunBox` with the `run`/`exists` hooks: missing, rejected profile, escaping write, ok (as
  `macos-scoped-profile.test.ts:188-228`).

### 6.2 Linux regression

The existing bubblewrap tests (`sandbox.test.ts`, `runs-p2.test.ts`, `check-launch-require-sandbox.test.ts`,
`sandbox-*.test.ts`, `run-sandbox-dns.test.ts`, `release-docs-prep-*`, `ci-executor.test.ts`) and the full
`apps/runner` unit suite, with the hang limit. Three tests use `ServiceLauncher({ platform: 'darwin' })` as a stand-in
for "no sandbox". They stay valid because `/usr/bin/sandbox-exec` does not exist on Linux. Keep the default (no
`probeSeatbelt`) probe path through `macBoxMissing()` so that stays true.

### 6.3 Real `sandbox-exec` tests: need a real Mac

New file `apps/runner/test/macos-run-box-real.test.ts`, each `it.skipIf(process.platform !== 'darwin' ||
!existsSync('/usr/bin/sandbox-exec'))`, with the reason in the title ("real sandbox-exec: macOS only"), in the style of
`macos-scoped-profile.test.ts:360`. It uses a fake home in the test tmp (`.ssh/id`, `.aws/credentials`, a fake
`.docker/run/docker.sock` listening Unix socket) and a real `RunManager` with `ServiceLauncher({ platform: 'darwin' })`:

- **M1** install step right after a toolchain "install": the manager is created first, then
  `<fakeHome>/.local/share/guildwise/toolchains/bin/node` (a symlink to `process.execPath`) and `npm` (a symlink to the
  running node's `npm` when it exists) are created and added to `pathDirs`. A step `node --version && npm --version` ends
  `ok`, exit 0.
- **M2** service on loopback: `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(+process.env.PORT,'127.0.0.1')"`
  becomes `healthy` (http health), and `fetch` from the test gets `ok`.
- **M3** denials, each in a step and each expected to fail (non-zero, with `Operation not permitted`): `cat ~/.ssh/id`,
  `cat ~/.aws/credentials`, `ls <runner root>`, `touch <outside dir>/x`, `touch /tmp/aom-x` (real `/private/tmp`, not
  the run tmp), connect to the fake docker socket and to a Unix socket outside the box folders. Writes to the worktree,
  the cache root and `$TMPDIR` succeed.
- **M4** handoff check: `checkLaunch` with `node -e "process.exit(3)"` ends with exit 3 (not 127). A check that
  connects to `1.1.1.1:80` fails with `EPERM` (denied before any packet, so no network is needed for the test). One that
  connects to a loopback server the test started succeeds.
- **M5** `localhost` resolves in a check (the DNS fallback decision in 4.5).
- **M6** `$HOME`/`$TMPDIR`/`os.tmpdir()` inside a step are the real run folder paths, and `/tmp` is not replaced.
- **M7** `new ServiceLauncher({ platform: 'darwin' }).sandboxAvailable()` is true and `probeMacRunBox()` is ok.

The handoff must list exactly M1-M7 (file `apps/runner/test/macos-run-box-real.test.ts`) as the tests the owner's
assistant runs on a Mac before UAT. UAT: on a Mac with default settings, start a test copy (install step and a service)
and a builder handoff check. Both start. A deliberately broken start (for example sandbox-exec renamed in a test, or a
command that is not there) shows `could not start: <reason>` on the run page.

## 7. Risks and traps

- **Seatbelt syntax on current macOS**: the new network filters (`(remote ip "*:*")`, Unix-socket path filters) have not
  been run on a Mac here. `probeMacRunBox` runs the real run profile, so a rejected profile gives a clear
  `could not start` reason, never a silent fallback. M1-M7 settle it.
- **Tools that ignore TMPDIR** and write to `/tmp` or `confstr(_CS_DARWIN_USER_TEMP_DIR)` (`/private/var/folders/...`)
  are refused. That is stricter than Linux, where `/tmp` is private. Do not open the per-user temp dir: it is shared with
  the runner. If Mac QA finds a common tool that fails, raise it as a follow-up.
- **POSIX shm/semaphores** (`ipc-posix-*`) are not allowed (Python multiprocessing, some .NET paths). Linux isolates IPC
  with `--unshare-ipc`, and the macOS namespace is global. Leave them out. If Mac QA shows a need, allow them with a
  name-prefix filter in a follow-up.
- **Chromium/Playwright** inside the run box (E2E suites with `runsIn: 'sandbox'`) will probably need more mach services.
  That is out of scope. Report it in the handoff if the builder sees it, do not widen `MACH_ALLOW`.
- **Profile files** accumulate in `<root>/run-boxes` (content-addressed, so few distinct files). Prune files older than
  a week at runner start, or leave it. Never put them in `runTmp`.
- **Env not over fd 3 on macOS**: the variables are in the `sandbox-exec` process environment, readable by the same
  user only. That is the same trust boundary as the child itself, and there are no credentials (scrubbed as on Linux).
- **`sandboxAvailable()` is now true on darwin**: callers that used it as "Linux" must keep working. `prepare-worktree`
  now really installs on macOS (offline, loopback box). Before, it skipped. That is intended.
- **Group mac-box**: GWP-934 touches `adapters/claude-code.ts` only. No shared file, no ordering needed.

## 8. Files to change (summary)

- `apps/runner/src/box/macos-profile.ts`: `MacRunNetwork`, optional `network` / `execAnywhere` / `proxyPort`,
  `MAC_CONTAINER_SOCKET_DIRS`.
- `apps/runner/src/box/macos-launch.ts`: `probeMacRunBox` (+ reset hook).
- `apps/runner/src/runs/sandbox.ts`: `RunBox`, `ServiceLauncher.box()` / `unavailableReason()` / `probeSeatbelt`,
  `macRunProfileInput`, `seatbeltCommand`.
- `apps/runner/src/runs/manager.ts`: `sandboxKind` text, `baseEnv(inside)`, `ensureRunTmp`, `launch` and `checkLaunch`
  seatbelt branches, warning, `CI_SANDBOX_REQUIRED`, `runStep` / `replayPlan` / `step` / `spawnService` texts.
- `apps/runner/src/runs/state.ts`: `StepState.startError`.
- `apps/runner/src/ci/executor.ts`: `ciNoSandboxText`.
- `apps/runner/src/git/release-docs-prep-exec.ts`: the darwin refusal text.
- Tests: `test/macos-run-box.test.ts` (new), `test/macos-run-box-real.test.ts` (new, Mac only), updates in
  `release-docs-prep-exec.test.ts`, `ci-executor.test.ts`, `check-launch-require-sandbox.test.ts` (if needed),
  `macos-scoped-profile.test.ts` (byte-identical regression).
- No change in `apps/web`, `apps/server` or `packages/shared`.
