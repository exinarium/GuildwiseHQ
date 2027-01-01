# Run the write check for the Codex, Gemini CLI, opencode and DevOps boxes too

## Question

Today the write check of the agent box (a real shell in the box tries to write outside the session's folders; the host then
checks which files exist) runs for the Claude Code box only, once per Claude Code version. The Codex, Gemini CLI and opencode
sessions and the DevOps boxes are built by the same harness launcher (`launchInHarnessSandbox`) with the same read-only
root, but are never checked. How do we run the same check for each of them, keep the result per runtime, CLI version and app
version, turn a confirmed write into that runtime's status (and block only its sessions), never delay the first status
report, and change nothing in what any session may read or write?

## Findings

### The existing check (arrives with the dependency)

On the dependency's branch (`apps/runner/src/sandbox/`):

- `write-probe.ts`: `probeTargets()` (the folders the runner account itself can write: account home, `~/.config`,
  `~/.local`, `~/.local/lib`, the app data folder, the tool folder, the runtime's install, a main clone, `/var/tmp`, `/var`,
  `/opt`, `/run`, `/root`, `/mnt`), `probeScript()`, `probeVerdict()` (the host check is the truth), `runWriteProbe()`
  (`contained` / `leaked` / `failed`), `leakMessage()`, `probeKey(runtime, cliVersion, runnerVersion, mode)`,
  `WriteProbeCache` (`<runner root>/state/write-probe.json`; `ensure()` stores everything but `failed`, shares in-flight runs)
  and `foldWriteProbe()`.
- `agent-box-probe.ts`: `probeAgentBoxWrites()` runs two session configurations (`writable`, `readOnly`) in a probe area
  under `<root>/state/write-probe-work`, checks that the box's own folders (home, scratch, tmp, the working folder when
  editing) can be written, and adds the read-only working folder as one more target. The box is built with
  `scopedClaudeSandbox()` (Claude-specific) and launched with `launchInHarnessSandbox({ cliHosts: [], noShellHosts: true, … })`;
  test hooks `launch` and `exec`.
- `claude-code.ts`: `checkWrites(version)` is awaited inside `capabilities()` (Linux, sandbox `enforced`, agent box on);
  `writeProbeFor` keeps the checked version and a 10-minute retry time for a `failed` run; `recordWriteProbe()` logs
  `WARN private space: …`; `sandboxStatus()` folds a leak into `unavailable` (or `unsandboxed`). Key mode: `agent-box`.

### How the other runtimes build their session box (this checkout)

| Runtime | Box of a normal session | Spec builder | Status / start gate |
| --- | --- | --- | --- |
| Codex | `sandboxKind() === 'harness'` (Linux default): `launchInHarnessSandbox`; `native` (macOS default, or `runtimes.codex.sandbox: "native"`): Codex's own profile | `private harnessSpec(input, readOnlyCwd, mayCommit, codexHome, ownDir, ownPaths)` (`codex.ts:2168`) | `probeSandbox()` (harness branch) feeds `capabilities()` (`sandbox`, `available`), `runHarness()` (start refused with `START_FAILURE.privateSpace`) and `pathLimitedInput()` |
| Gemini CLI | always the runner's box: bubblewrap (Linux), Seatbelt (macOS) | `private launchSpec(input, readOnlyCwd, mayCommit, ghome, ownPaths)` (`gemini.ts:1981`) | `sandboxProblem()` feeds `capabilities()`, `assertCanRun()`, `pathLimitedInput()`, `ceoReadBoxMissing()` |
| opencode | always the runner's box (bubblewrap / Seatbelt) | inline `sandbox: {…}` in `run()` (`opencode.ts:1060`) | `sandboxProblem()` feeds `capabilities()`, `run()`, `pathLimitedInput()`, `ceoReadBoxMissing()` |

The write scope of a box is decided by `HarnessLaunch['sandbox']` alone (the mounts); the network fields, `hiddenFromShell`,
`replaceShell` and the aom-only shell only narrow what the shell sees. So probing the box built from the same `sandbox`
spec, with a plain `/bin/sh` as the command, is the real session box for writes (an upper bound on what its shell can write).

### The DevOps box

- Its mount plan comes from one builder, `boxSandbox(BoxPlanInput)` (`box/launch.ts:848`), for Claude Code's DevOps box and
  the harness DevOps box (`box/harness-devops-box.ts`) alike. Levels: `inner` (empty read-only root, request folder, config
  dir, tmp writable) and `outer` (the real home read-only, card worktrees read-only, `<root>/devops-tools` writable).
- By design a DevOps job may also write: its approved write folders (`policy.devops.writeFolders[org].folders`, stored by
  `policy/write-folders.ts`, bound by checked fd as `fdBinds`), and, in the outer box with tool downloads on, the tool
  folder (`toolchainWrite`, opened by `openOuterToolchainWrite`).
- Every runtime's `boxMissing()` reaches `probeDevopsBox()` (`harness-session.ts:359`): Claude directly
  (`claude-code.ts:1088`, `:1979`), Codex, Gemini and opencode through `devopsBoxProbe()` (`box/devops-launch.ts:61`).
  `Runner.boxMissing / boxBroken` (`runner.ts:5988-6008`) refuse a DevOps start and raise the `devops.box` Desk step from it.

### Start-up and reporting

- `buildAdapters()` (`adapters/registry.ts`) adds Codex, Gemini and opencode only when `detect*()` finds the binary and the
  runtime is not `enabled: false`. So "installed and switched on" is exactly "present in `Runner.adapters`".
- The first status report is the hello (`runner.ts:~3900`: `runtimes: await this.runtimeInfos()`), which awaits each
  adapter's `capabilities()` in turn. Later reports go through `reportRuntimes()` (sent only when something changed).
- `WriteLimitReport` (`sandbox/write-limit-report.ts`) is the existing pattern for a serial, cached per-runtime check that the
  report only reads.

## Options

**A. Await each runtime's check inside its `capabilities()` (copy of the Claude way).** Simple, but the hello awaits every
adapter's `capabilities()`: two box starts per runtime (seconds each, up to 60 s on a timeout) would delay the first report.
Refused by requirement 5.

**B. One shared, serial background queue; the check's result read synchronously by the runtime's existing sandbox gate
(recommended).** `capabilities()` only notes the version it just read (a stored result is applied at once, a missing one is
queued). The queue is opened after the hello's runtimes are built, runs one check at a time, and asks the runner to report
again when a result changes a status. A finding is folded into the runtime's existing `probeSandbox()` / `sandboxProblem()`,
so the status, the start refusal, the write-limit fact and the CEO read box all follow without new gates.

**C. A runner-level check that owns all runtimes (the runner builds each box).** The runner would need each adapter's private
spec builder and its session folders, so it would duplicate what the adapters already build. Drift risk; rejected.

For the DevOps box: **probe `boxSandbox()` at both levels with a probe area**, and fold a finding into `probeDevopsBox()` (the
one choke point all four runtimes' `boxMissing()` reach). The alternative, a fold in each runtime's `boxMissing()`, needs four
edits (Claude included) and misses the CEO full-power turn, which uses the same probe.

## Recommendation and design

Option B for the three runtimes, the `probeDevopsBox()` fold for DevOps. Linux (bubblewrap) only, like the Claude Code check.

### 1. `sandbox/agent-box-probe.ts`: the box becomes a parameter (Claude path unchanged)

```ts
/** The folders of one probe session (created by the probe, removed afterwards). */
export interface ProbeDirs { home: string; scratch: string; tmp: string; configDir: string; cwd: string }

/** Builds and starts the box of one session configuration around `cmd` (the probe script in /bin/sh). */
export type ProbeBox = (
  dirs: ProbeDirs,
  mode: AgentCwdMode,
  cmd: HarnessLaunch['cmd'],
) => Promise<LaunchedHarness>;

export interface AgentBoxProbeInput {
  // … as today …
  /** The session box of a runtime (default: the Claude Code agent box, exactly as today). */
  box?: ProbeBox;
}
```

- `probeMode()` keeps everything it does; only the two statements that build `sandbox` and call `launch` move into a
  `claudeAgentBox(i)` default `ProbeBox`. With `box` absent the code path, the hooks (`launch`, `exec`) and the results are
  the same as today, so the Claude tests pass unchanged.
- No other change to the two-mode loop, the own-folder check or the read-only working folder target.

### 2. `sandbox/box-write-check.ts` (new): the per-runtime state and the serial queue

```ts
export class WriteCheckQueue {
  /** Nothing runs until `open()` (called by the runner once the hello's runtimes are built). */
  open(): void;
  /** Runs `fn` after every earlier check; one at a time, never in parallel. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Called after each check whose result changed a status (the runner sends a runtimes report). */
  onChange(fn: () => void): void;
  reset(): void; // test hook
}
export const writeCheckQueue = new WriteCheckQueue();

export class BoxWriteCheck {
  constructor(o: {
    runtime: string;          // probe key id: 'codex' | 'gemini' | 'opencode' | 'devops-box'
    label: string;            // in the message: 'Codex' | 'Gemini CLI' | 'opencode'
    root: string | undefined; // runner root (no root: never checks)
    probe: (version: string) => Promise<WriteProbeResult>;
    message?: (r: LeakedResult) => string;  // default: leakMessage
    queue?: WriteCheckQueue;  // default: writeCheckQueue
    now?: () => number;
    log?: (line: string) => void;           // default: process.stderr, same WARN lines as Claude
    setTimer?: (ms: number, fn: () => void) => () => void; // default: unref'd setTimeout
  });
  /** From `capabilities()`: a stored result applies now; otherwise a check is queued (never awaited). */
  note(version: string): void;
  /** The plain-language problem while a leak stands for the current version, else null. */
  problem(): string | null;
  /** Resolves when no check of this runtime is queued or running (at most `ms`). */
  idle(ms?: number): Promise<void>;
}
```

Rules (the same as Claude's `checkWrites`, reusing its pieces):

- key = `probeKey({ runtime, cliVersion: version, runnerVersion: RUNNER_VERSION, mode: 'agent-box' })` (DevOps:
  `mode: 'devops-box'`), stored in the same `WriteProbeCache` file. No second store.
- `note(version)`: if the version is the one already held and the last result is not `failed` (or the retry time has not
  come), nothing. Else `cache.get(key)` hit: record it at once, no box, no queue (a restart with the same versions runs
  nothing, and a stored leak is in the first report). Miss: `queue.run(() => cache.ensure(key, () => probe(version)))`.
- record: `leaked` logs `WARN private space: <message>`; `failed` logs `WARN private space: the write check of <label> could
  not run: <reason>`, changes no status and arms a retry timer (10 minutes, unref'd) that calls `note(version)` again (so the
  retry happens even without another report); `contained` clears a held leak of an older version.
- after a record that changes `problem()`, the queue's `onChange` runs.
- a thrown probe is a `failed` result (as Claude's `capabilities()` does).

### 3. The three adapters

Each gets a `writeCheck: BoxWriteCheck | undefined`, created in the constructor only when the runtime's sessions use the
runner's bubblewrap box (Linux, and for Codex `sandboxKind() === 'harness'`), plus host test hooks `writeProbe?`
(replaces `probeAgentBoxWrites`) and `writeCheckQueue?`.

- **Probe function** (same shape for all three):

  ```ts
  (version) => (this.host.writeProbe ?? probeAgentBoxWrites)({
    workRoot: join(root, 'state', 'write-probe-work'),
    targets: probeTargets({ accountHome: this.realHome(), runnerRoot: root,
      toolchainsRoot: toolchainsRoot(this.realHome()), cliInstallDir: <the real binary's folder, when it resolves> }),
    toolchainReadDirs: [toolchainsRoot(this.realHome())],
    runtime: '<label>', version,
    box: (dirs, mode, cmd) => this.probeBox(dirs, mode, cmd),
  })
  ```

- **`probeBox(dirs, mode, cmd)`** builds the `sandbox` of the launch with the **same private builder** as a real session,
  then calls `(this.host.launch ?? launchInHarnessSandbox)({ cliHosts: [], noShellHosts: true, hiddenFromShell: [],
  sandbox, cmd })`:
  - Codex: `this.harnessSpec({ cwd: dirs.cwd, sandbox: dirs, env: {}, toolchainReadDirs: [tc] }, mode.kind === 'readOnly',
    false, codexHome, ownDir)` with `codexHome = join(dirs.configDir, 'codex')` and `ownDir` a session folder under it
    (made the same way a start makes it, inside the probe area).
  - Gemini: `this.launchSpec({ … }, readOnly, false, ghome)` with `ghome = join(dirs.configDir, 'gemini')` and its
    `.gemini` folder created (the builder binds both writable).
  - opencode: **first a pure refactor**: move the inline `sandbox: {…}` of `run()` into `private boxSpec(…)` (same fields,
    same order); `run()` calls it, so a real start builds exactly what it built before. The probe calls the same method
    with an `ohome` under `dirs.configDir` prepared by `prepareOpencodeHome()` / the session folder helper, as a start does.
  - `mayCommit` is false and `gitDirs` come out empty (the probe's working folder is not a clone), as in the Claude probe.
- **`capabilities()`**: right after the version is known and accepted (after the minimum-version check), call
  `this.writeCheck?.note(version)`. Never awaited.
- **The gate**: one fold in the existing function, after its own probe succeeded (and after the test hooks, so fakes work):

  ```ts
  const leak = this.writeCheck?.problem();
  if (leak) return { ok: false, reason: leak };
  ```

  Codex: in the `harness` branch of `probeSandbox()`; Gemini and opencode: in `sandboxProblem()`. This gives, with no other
  edit: `sandbox: 'unavailable'`, `available: false`, the reason shown; session and chat starts refused with
  `START_FAILURE.privateSpace` ("the Codex sandbox is unavailable: Shell commands of Codex 0.x could write …"); path-limited
  roles refused; the CEO read box missing. Only that adapter is touched, so the other runtimes are unaffected.
- **Session start waits for a pending check of its runtime**: at the top of the async start paths that reach the gate
  (Codex `runHarness`, Gemini `start`/chat start before `assertCanRun`, opencode `run`), `await this.writeCheck?.idle(180_000)`.
  It returns at once when nothing of this runtime is queued or running. This closes the window between app start and the
  result, and is what "at the first session after the version changed" means.
- DevOps boxes of these runtimes are **not** gated by their session-box finding (the DevOps box is checked on its own, §4).

Message (unchanged `leakMessage`): "Shell commands of Codex 0.130.0 could write outside the agent's folders on this computer
(the settings folder in that home, /var/tmp). Agent shifts on Codex do not start until this is fixed."

### 4. The DevOps box

New `box/devops-write-check.ts`:

- `probeDevopsBoxWrites(i)`: for the levels `inner` and `outer` in turn (first leak or failure wins, like the two modes),
  a probe area `{ request, config, config/home, tmp }` under `<root>/state/write-probe-work`, the plan from
  **`boxSandbox()`** with `claudeBin: '/bin/sh'`, `aomReadPaths` as a real box, `toolchainReadDirs: [tc]`, `cloneDirs: []`, and
  for `outer` `{ devopsTools: join(root, 'devops-tools'), cardWorktrees: join(root, 'worktrees'), realHome }`; launched with
  `launchInHarnessSandbox({ cliHosts: [], noShellHosts: true, sandbox: plan, cmd })`; run with `runWriteProbe()`.
  Must-write own folders: request, config home, tmp (never a mark in the real `devops-tools`).
- Targets: `probeTargets({ accountHome, runnerRoot: root, toolchainsRoot: tc })` plus `{ label: 'the card worktrees folder',
  dir: join(root, 'worktrees') }`, then **minus the by-design writes** (a target equal to or inside one of them is dropped):
  `<root>/devops-tools`; every approved write folder in the local policy (`policy.devops.writeFolders[*].folders`, read with
  the policy store the runner already holds); and, for the `outer` level only, the tool folder (the tool-download write).
  The inner level keeps the tool folder as a target. Put this in a pure, exported `devopsProbeTargets(…)` so the
  allowed-vs-elsewhere rule is unit-tested directly.
- A `BoxWriteCheck` instance owned by the runner: `runtime: 'devops-box'`, version = the bubblewrap version from
  `probeBwrap()`, `mode: 'devops-box'`, `message: devopsLeakMessage` (new in `write-probe.ts`, `leakMessage` unchanged):
  "Shell commands of DevOps jobs (bubblewrap 0.9.0) could write outside the job's folders on this computer (…). DevOps jobs do
  not start until this is fixed."
- When: Linux, not office mode, at least one adapter with `boxMissing`, and the raw box probe passes (a box that cannot start
  is already refused by `boxMissing`; no check then). Noted by the runner when it opens the queue and after each `rescan()`.
- The fold: split `probeDevopsBox()` into `probeDevopsBoxStart()` (today's body, cache and `run` hook unchanged; the DevOps
  check's precondition uses this one) and `probeDevopsBox()` = that result, then, when ok and a DevOps finding stands,
  `{ ok: false, reason: <message> }`. The finding is module state in `devops-write-check.ts` (`devopsWriteProblem()`), like
  `cachedDevops`. Every runtime's `boxMissing()`, `Runner.boxBroken()` and the `devops.box` Desk step then show it.

### 5. Runner wiring (`runner.ts`)

- After the hello's `runtimeInfos()` has resolved (the first status report is built), `writeCheckQueue.open()`; also open it
  from an unref'd 60 s timer so a runner that never reaches the server still checks. Then `devopsWriteCheck.note()`.
- `writeCheckQueue.onChange(() => void this.reportRuntimes())`.
- In `rescan()`: `devopsWriteCheck.note()` (a new bubblewrap is checked again). The runtimes re-note through `capabilities()`.
- Nothing else in start-up changes. Claude Code's check still runs inside its `capabilities()` before the hello, so it has
  finished before the queue opens: no two checks overlap at start.

### 6. Docs

`docs/RUNNER.md`, in the "Write check" paragraph added by the dependency ("The agent box on Linux"), and the DevOps box section:
which boxes are checked (Claude Code, Codex in the runner's box, Gemini CLI, opencode, the DevOps box at both levels), when
(Claude Code: at start and at a new version, before the first report; the others: in the background after the first report,
one at a time, at start, at a new CLI version, and for the DevOps box at a new bubblewrap version), what is not a finding for
DevOps (its request, config and temp folders, `devops-tools`, approved write folders, the tool folder in the outer box), what a
finding does (that runtime `unavailable`, its sessions refused; the DevOps finding refuses DevOps work on every runtime), and
what is not checked (macOS, Codex in its own sandbox). Keep the text neutral.

### Files

| File | Change |
| --- | --- |
| `src/sandbox/agent-box-probe.ts` | `ProbeDirs`, `ProbeBox`, optional `box`; default = today's Claude box |
| `src/sandbox/box-write-check.ts` (new) | `WriteCheckQueue`, `writeCheckQueue`, `BoxWriteCheck` |
| `src/sandbox/write-probe.ts` | `devopsLeakMessage` (additive) |
| `src/box/devops-write-check.ts` (new) | `probeDevopsBoxWrites`, `devopsProbeTargets`, `devopsWriteProblem`, the runner's check factory |
| `src/adapters/harness-session.ts` | `probeDevopsBoxStart` + fold in `probeDevopsBox` |
| `src/adapters/codex.ts`, `gemini.ts`, `opencode.ts` | `writeCheck`, `probeBox`, `note` in `capabilities()`, fold in the gate, `idle()` in start; opencode `boxSpec()` refactor |
| `src/runner.ts` | open the queue after the hello's runtimes, `onChange`, DevOps `note()` at open and rescan |
| `docs/RUNNER.md` | as §6 |
| tests | below |

Not changed: `sandbox/write-scope.ts`, `sandbox/path-limited.ts` (`harnessWriteScope`), `harnessBwrapArgs`, `boxSandbox`, the
spec builders' output, `claude-code.ts`.

## Risks

- **Probe box drift**: the probe must call the same builder as a start. Codex and Gemini already have one; opencode needs
  the `boxSpec()` extraction (pure move). A test compares the `sandbox` a real start passes to `host.launch` with the probe's,
  field by field (paths aside).
- **First-run findings**: if the dependency's read-only root or a runtime's spec still lets a write through, that runtime
  turns `unavailable` when this lands. That is the check working; the report names the folders.
- **Folders that must exist**: `harnessBwrapArgs` binds what it is given; create every folder the builder binds (runtime home,
  session folder, `.gemini`) inside the probe area before the launch, as a start does. A missing one fails the run
  (`failed`: logged, retried, no status change), never a false finding.
- **Session wait**: `idle()` is bounded (3 minutes) and applies only while that runtime's check is queued or running.
- **Rare overlap**: a Claude Code version change seen by a later report runs Claude's (awaited) check while a queued check may
  run. Accepted (Claude's check stays exactly as before); both are short and write only canaries.
- **Public repository**: names, log lines, status texts and docs stay neutral (no ticket keys, no product internals).

## Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Each runtime checked at start in its real session box, editing and read-only, stored per runtime + CLI + app version | §3 `probeBox` with the session builder; §1 two modes; §2 `probeKey`/`WriteProbeCache` |
| Same versions after restart: no re-run; new CLI version: re-run | §2 `note()` (cache hit applied at once; new version queued) |
| DevOps box checked; tools folder and approved folders not findings, elsewhere a finding | §4 `devopsProbeTargets`, both levels |
| Finding: plain words with runtime and version, no session of it, others unaffected | §3 gate fold + `leakMessage`; per-adapter state |
| Could not run: logged, status unchanged, retried later | §2 `failed` + retry timer |
| Not installed / switched off: never checked, no box | `buildAdapters` (no adapter, no `writeCheck`); Codex native: no `writeCheck` |
| Serial, first report not delayed | §2 queue closed until §5 opens it after the hello's runtimes |
| Read/write scope unchanged | §"Not changed"; existing scope tests unchanged |
| docs/RUNNER.md | §6 |
| Claude Code check as before | §1 default box; `claude-code.ts` untouched |

## Tests

Unit (faked box through `host.writeProbe`, `host.launch`, a test `WriteCheckQueue`, a temp runner root):

- `test/box-write-check.test.ts`: cache hit applies at once with no probe; version A stored, B runs, A again does not; `failed`
  logs, no `problem()`, retry timer re-queues; `leaked` gives the message; queue closed until `open()`; two checks never
  overlap (a fake probe records start/end); `onChange` only when `problem()` changes.
- `test/codex-write-check.test.ts`, `test/gemini-write-check.test.ts`, `test/opencode-write-check.test.ts`, each: contained
  (status `enforced`, stored under `<id>|<version>|<RUNNER_VERSION>|agent-box`); finding (capabilities `unavailable`, reason
  names the runtime and version, `start()` refused with the private-space failure); could not run (status unchanged, logged,
  retry armed); new CLI version re-checks; the probe's `sandbox` for both modes equals what a real start passes to
  `host.launch` (paths aside; `readOnlyCwd` true/false); Codex `sandbox: "native"`: no check, no box.
- `test/box-write-check-isolation.test.ts`: Codex finding, Gemini contained (same queue): Gemini `enforced` and its start
  passes.
- `test/devops-write-check.test.ts`: `devopsProbeTargets` drops `devops-tools`, approved folders and (outer only) the tool
  folder, keeps the rest; a fake box that lets a write land in `devops-tools` or an approved folder is `contained`, one into
  the home is `leaked`; a finding makes `probeDevopsBox()` and each runtime's `boxMissing()` return it; no finding: unchanged.
- Runner ordering test: the hello's runtimes resolve before any probe starts; not-installed runtimes get no probe call.
- Regression, unchanged: `agent-box-probe.test.ts`, `write-probe.test.ts`, `agent-box-start.test.ts`, the write-scope and
  harness-sandbox tests, the existing codex/gemini/opencode adapter tests.

Real box, one per box, `describe.skipIf(!bwrapOk)` like `agent-box-probe-real.test.ts`: `codex-write-check-real`,
`gemini-write-check-real`, `opencode-write-check-real` (the adapter with a stand-in binary path: the probe runs `/bin/sh`,
not the CLI), `devops-write-check-real` (both levels; a temp approved folder bound writable is not reported). Each expects
`contained`.

Suites for the testers: the real-box suites need bubblewrap with user namespaces; run them on a machine where `bwrap` starts.

## Not in this card

- macOS (Seatbelt) boxes of Gemini CLI, opencode and path-limited Codex, and Codex in its own sandbox: not checked, the same as
  the Claude Code check today. Suggested as a follow-up.

## Assumptions about unlanded dependencies

1. The dependency provides `sandbox/write-probe.ts` and `sandbox/agent-box-probe.ts` with the API read on its branch
   (`probeAgentBoxWrites`, `runWriteProbe`, `probeTargets`, `probeKey`, `WriteProbeCache.ensure`, `leakMessage`,
   `foldWriteProbe`). If names or shapes change, adapt §1/§2 to them; the design does not depend on their internals.
2. Claude Code's check stays awaited inside its `capabilities()` before the hello, Linux only, key mode `agent-box`. If it moves
   to the background, route it through `writeCheckQueue` too.
3. Every harness box gets a read-only root (`--remount-ro /`) and the start-up probe checks it. If not, expect findings on
   Codex, Gemini CLI and opencode when this lands (that is the check working).
4. `launchInHarnessSandbox` / `HarnessLaunch` keep their shape (the dependency adds only `publicWeb`).
