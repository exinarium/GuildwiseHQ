# GWP-743: agent sessions run at a lower processor priority; their leftovers stop when the shift ends

Design report. Repository GuildwiseHQ, `apps/runner` only. Base `a190e1095`.

## 1. Question

On 26 December one tester session started 112 busy processes on a 16-core machine. Everything a session starts ran at the
same priority as the runner and its handoff checks, so the typecheck of GWP-734 timed out three times. Two things are
needed:

1. Every agent session, and every process it starts, runs at a lower CPU priority than the runner and its handoff
   checks. No root is needed. It works on Linux and macOS, and a session cannot undo it.
2. Processes a session leaves running are stopped when its shift ends, on every end path.

The load record, the "machine was overloaded" verdict and the retry of a timed-out check are GWP-744 (same group). The
role text is GWP-745.

## 2. Findings (code read on this base)

### 2.1 Where sessions are spawned

- Every agent session on every runtime goes through **one function**: `spawnSession(spec)` in
  `apps/runner/src/adapters/process-session.ts`. Callers: `claude-code.ts` (9 sites: shift, chat, box, boxed,
  read-box, ...), `codex.ts`, `gemini.ts`, `opencode.ts`, `mock.ts` (2), `box/harness-devops-box.ts`. I checked all of
  them: each one is an agent session, not a runner utility. So the priority change goes into `spawnSession` and needs no
  adapter changes.
- `spawnSession` uses `execa(bin, args, { detached: true })` on POSIX. The child calls `setsid`, so it gets its own
  session and process group. No priority is set today.
- `stop()` sends SIGTERM to the group, then SIGKILL after `killAfterMs` (10 s), then SIGKILL to the group again. **This
  only happens while the leader is still alive** (`if (!exited)`). When the agent exits by itself, nothing touches what it
  left in its group.
- The exit hook SIGKILLs `liveGroups` when the runner exits. A pid leaves `liveGroups` as soon as its leader exits, so
  leftovers of an agent that already exited are not covered here either.

### 2.2 Existing priority code to reuse

- `checks/run.ts` `capture(..., { lowPriority })` sets `setPriority(child.pid, 10)` after spawn, but only for the
  post-merge run. Handoff checks are not lowered. `health/disk.ts` wraps with `nice -n 10`. `graph/job.ts` and
  `graph/worker.ts` use `PRIORITY_BELOW_NORMAL`. So nice 10 is already the house default for "background".
- `devops/guard.ts` already lists `nice`, `ionice` and `setsid` as wrappers it looks through. Nothing changes there.

### 2.3 Shift end paths (`shifts/supervisor.ts`)

- Every shift ends in `teardownShift()` (it runs once, from the `finally` of `startShift`, or from
  `clear-stopped-shift`). It aborts the checks, revokes the credential, releases the worktree and removes the shift from
  `active`. **It never stops the session and never kills processes.**
- End paths that stop the session: `handleStop` (manager, claim lost) calls `session.stop`. So do the max-shift timer
  (`'timeout'`), the idle watchdog (`'idle'`), `report_accepted` (1 s after the accepted report), `recheck_done` and
  `devops_outside`. For a normal "done" the agent has usually already exited. `stop()` then does nothing (see 2.1).
- A shift whose `run()` throws while the session is alive (the `catch` in `startShift`) goes to teardown with a live
  session. Nothing stops it.
- Runner restart: `killOrphanSessions()` (`shifts/orphans.ts`, called from `runner.ts` at start) SIGKILLs every process
  whose environment has `AOM_SHIFT_ENV_FILE` in this runner's data dir, plus their descendants. This works on Linux only.
- `shiftProcessPids(shiftId, envDir)` (`shifts/shift-procs.ts`) already finds every process of **one** shift by its
  environment (`AOM_SHIFT_ID=<shiftId>`, the supervisor issues it with `sessionId: msg.shiftId`, or `AOM_SHIFT_ENV_FILE`
  under the shift's env dir), plus descendants. Today it is used only as stop evidence. It finds reparented and
  `setsid`'d children too, because the environment is inherited. Run services (`runs/manager.ts`) and handoff checks do
  not carry these variables (checked). Neither do the processes of other shifts. That makes it the right selector for
  the shift-end sweep.

**Gaps:** (a) an agent that exits by itself leaves its group alive; (b) children that left the group (`setsid`,
daemonised servers, `bwrap --new-session` in unsandboxed or other-runtime setups) are never killed at shift end; (c) a
session that is still alive when `run()` throws is never stopped; (d) on macOS nothing below the group is found at all.
Claude Code's own harness sandbox uses `--unshare-pid --die-with-parent`, so its tool commands die with the agent. Codex,
Gemini, opencode, unsandboxed roles and macOS have no such cover.

### 2.4 Platform facts that decide the design

- **nice is inherited** through fork and exec. An unprivileged process may always *raise* its nice value. *Lowering* it
  needs `CAP_SYS_NICE` in the initial user namespace. On Linux it is also allowed down to `20 - RLIMIT_NICE`. On this
  workstation `RLIMIT_NICE` is `0 0` (soft and hard), so a session can never lower it. The `--unshare-user` of the
  harness sandbox does not help a session either: `can_nice()` checks capabilities against the initial namespace. On
  macOS only root can lower nice.
- **`os.setPriority(pid)` after spawn has two holes.** (1) On Linux it changes one *thread* (the tid equal to the pid).
  Node and Bun agents start their V8 and libuv threads during startup, and `spawn()` returns after exec, so those threads
  may keep nice 0. (2) It races with the first children. A **pre-exec wrapper** (`nice -n N <bin> ...`) has neither
  problem: `nice` sets the value and then `exec`s, so the agent starts niced with all its threads, and the pid stays the
  same (exec, not fork). `nice` is `/usr/bin/nice` on Linux (coreutils) and macOS (BSD). Both accept `-n N`.
- **Linux autogroup.** This workstation has `kernel.sched_autogroup_enabled = 1`. The runner runs as the system service
  `guildwise-runner-prod.service`. When the `cpu` controller is not enabled for that cgroup (systemd does not enable it
  just for accounting), the runner's tasks sit in the root task group and autogroup applies. CPU is then shared *between
  sessions (setsid groups)* first, and nice works only *inside* one autogroup. A detached session (setsid) and a detached
  handoff check (setsid) each get their own autogroup at nice 0. The nice value alone would then barely help across them.
  The autogroup weight is in `/proc/<pid>/autogroup`. The owner of the process can raise its nice there without any
  privilege. The kernel checks the privilege only for negative values, so a session *can* write 0 back. A process that calls `setsid` again also gets a fresh autogroup at nice 0. So the
  autogroup weight is a strong, cheap *hint* that the runner re-applies, not a guarantee. The guarantee in the AC is the
  nice value. I could not read the service cgroup's `subtree_control` from my sandbox. The builder or the manual check
  can confirm with `cat /sys/fs/cgroup/system.slice/cgroup.subtree_control`.
- **SCHED_BATCH / SCHED_IDLE** (`chrt`): unprivileged, but a session can switch back freely (BATCH to OTHER). SCHED_IDLE
  would also starve the agent CLI's own network loop on a busy box. Not chosen; see 3.
- **macOS** has no autogroup and no `RLIMIT_NICE`. nice works as expected. `taskpolicy -b` (background QoS) also
  throttles disk and network I/O heavily. Not chosen.

## 3. Options compared

| | A. `setPriority(pid)` after spawn | B. `nice -n N` exec wrapper (chosen) | C. B + `chrt --batch 0` | D. cgroup / systemd slice |
|---|---|---|---|---|
| All threads of the agent | no (Linux: one tid) | yes | yes | yes |
| Race with first children | yes | none | none | none |
| Linux + macOS, no root | yes | yes | Linux only | needs delegation, Linux only |
| Session can undo | no | no (RLIMIT_NICE 0) | the batch part, yes | no |
| Effect under autogroup | none across groups | none across groups, fixed by the autogroup write (below) | same | full |
| New failure modes | none | a missing `bin` shows as exit 127 instead of a start failure (handled below) | second wrapper | privileged setup, rejected by the constraints |

**Decision: B, plus a best-effort autogroup write on Linux.** Not C: little gain, and it adds a second exec wrapper the
session can undo. Not D: the constraints forbid it.

## 4. Design

### 4.1 New module `apps/runner/src/adapters/session-priority.ts`

```ts
export interface SessionPriorityConfig { nice: number; autogroup: boolean }   // nice 0 = off
export interface SessionPriority {
  /** argv prefix for the session ([] when off or unavailable), e.g. ['/usr/bin/nice', '-n', '10'] */
  prefix: string[];
  /** absolute nice the session runs at (runner's own + offset, max 19); undefined when off */
  target?: number;
  autogroup: boolean;
}
export function configureSessionPriority(cfg: SessionPriorityConfig, deps?: { log?, probe?, niceBin?, readLimits? }): SessionPriority
export function sessionPriority(): SessionPriority          // lazy: configures with the default {nice:10, autogroup:true} on first use
export function wrapArgv(bin: string, args: string[], env: Record<string,string>, inheritEnv: boolean): { bin: string; args: string[] }
export function lowerAutogroup(pid: number, target: number, fs?): boolean   // Linux, best effort
export function startPriorityKeeper(pid: number, target: number, opts?): () => void // Linux + autogroup, returns stop()
```

- **configure** (once per process; called from `runner.ts` at start with the config value; lazily with defaults
  otherwise, so tests and every path get it):
  1. Off when `nice === 0`, on `win32`, or when the runner is already at nice 19.
  2. Find `nice` (`/usr/bin/nice`, `/bin/nice`, then `PATH`). If missing: **one** `log.warn`, prefix `[]`.
  3. **Probe once**: `spawnSync(niceBin, ['-n', N, process.execPath, '-e', 'process.stdout.write(String(require("os").getPriority()))'])`,
     2 s timeout. If the printed value is not `min(19, own + N)`: one
     `log.warn('session priority could not be lowered (<reason>); sessions run at the runner's priority')`, prefix `[]`.
     This is the "platform refuses" path. The session still starts, unwrapped.
  4. Linux: read `/proc/self/limits` "Max nice priority" (hard). If `20 - hard <= own nice`, a session could lower its
     nice back to the runner's. Log one warning that names `LimitNICE=0` for the service unit. Do not refuse.
  5. `autogroup` is on only when Linux, `/proc/sys/kernel/sched_autogroup_enabled` is `1` and the config allows it.
- **wrapArgv**: when the prefix is not empty, resolve `bin` to an absolute executable first. Use it as is when it holds a
  `/`; otherwise search the child's `PATH` (`env.PATH`, else `process.env.PATH` when `inheritEnv`), check `X_OK`.
  **When it does not resolve, do not wrap.** The spawn then fails with ENOENT exactly as today, and `startFailed` keeps
  working (`start-failure.test.ts`, `codex-adapter.test.ts` "reports a spawn failure as startFailed"). Otherwise return
  `{ bin: niceBin, args: ['-n', N, resolvedBin, ...args] }`.
- **lowerAutogroup**: `writeFileSync('/proc/<pid>/autogroup', String(target))` in try/catch, after reading the current
  value (`/autogroup-123 nice 0`). Write only when the current value is lower than the target. Never throws.
- **startPriorityKeeper** (Linux, autogroup on): every 10 s (unref'd interval), walk `descendants(pid)` from
  `proc-tree.ts`. For each process that leads its own session (field 6 of `/proc/<p>/stat`, the session id, equals `p`;
  add `sid` to `ProcReader.stat` or read it in the keeper), call `lowerAutogroup(p, target)`. This catches the
  `bwrap --new-session` per command of the harness sandbox and a tool that calls `setsid`. It costs one `/proc` pass per
  live session every 10 s. Children reparented away from the tree are not seen by this walk. The nice value still holds
  for them, and the shift-end sweep kills them. Document that.

### 4.2 `process-session.ts`

- Before `execa`: `const pr = sessionPriority(); const { bin, args } = POSIX ? wrapArgv(spec.bin, spec.args, spec.env, spec.inheritEnv ?? true) : spec;`
  `pid` stays the session's pid, because `nice` execs the agent. `agentWrapped`/`wrappedAgent` (bwrap's only child),
  `killTools`, `liveGroups` and the group kill all keep working unchanged.
- After spawn, on Linux with autogroup: `lowerAutogroup(pid, pr.target)` (the session leads a new autogroup because of
  `detached`), then `const stopKeeper = startPriorityKeeper(pid, pr.target)`. Call `stopKeeper()` in `finished`.
- **Leftovers of an agent that exited by itself (gap a)**: in `finished`, right after `await sub`, on POSIX, send
  `signalGroup(pid, 'SIGTERM')` and arm an unref'd `setTimeout(() => signalGroup(pid, 'SIGKILL'), LEFTOVER_GRACE_MS = 3000)`.
  Keep `pid` in `liveGroups` until that timer fires, so the runner-exit hook still covers it. Do not delay the exit
  event. ESRCH (empty group) is fine. The SIGKILL that `stop()` already sends after `finished` stays.
- Optional spec field `priority?: false` for a future non-agent caller. No caller sets it today. Leave it out if unused.

### 4.3 Shift-end sweep (gaps b, c, d): `shifts/shift-procs.ts` + `teardownShift`

- New `killShiftProcesses(shiftId, envDir, opts)` in `shift-procs.ts`:
  - Linux: `pids = shiftProcessPids(shiftId, envDir)` **minus the runner itself and its ancestors** (the same `self`
    walk as `orphanSessionPids`; a dev runner started inside a shift must never kill itself).
  - macOS: `ps -A -ww -E -o pid=,ppid=,command=` (`-E` adds the environment of the user's own processes). Heads are the
    lines that hold the token `AOM_SHIFT_ID=<shiftId>`; add their descendants by ppid. Inject a lister for tests. Other
    platforms: `null` (nothing done, one debug line).
  - SIGTERM all, poll every 100 ms up to `graceMs` (default 5 s), SIGKILL what is left, poll up to 2 s more. Return
    `{ found, killed, survivors }`.
- `teardownShift`: right after `shift.stopAbort.abort()`, **before** `releaseWorktree` (no leftover writes into a
  worktree the next shift gets):
  1. If `shift.session` exists and its stream has not ended (`streamEndedAt === undefined`):
     `await settleWithin(shift.session.stop('teardown'), 15_000)` (gap c).
  2. `const r = await killShiftProcesses(msg.shiftId, envDir)`. Capture `envDir` from `shift.credential?.file`
     **before** `credential.revoke()`, or move the sweep above the revoke. Log one INFO line when `found > 0`
     (`shift <id8>: stopped N leftover process(es)`) and one WARN line when there are survivors. Never throw: wrap it in
     a catch like the other teardown steps.
- Every end path (done, failed, stopped by the manager, timeout, idle, claim lost, `clear-stopped-shift`) goes through
  `teardownShift`, so one place covers all of them. Runner restart stays covered by `killOrphanSessions` on Linux. The
  exit hook covers macOS groups. Optionally extend `killOrphanSessions` to macOS with the same `ps -E` lister (a small
  extra; note it in the handoff if not done).
- Delegates have their own shift ids and their own teardown. `delegates.endCaller` already ends them, so the sweep never
  needs to reach them.

### 4.4 Config and docs

- `config.ts` root schema:
  ```ts
  /** GWP-743: agent sessions and everything they start run this much nicer than the runner (0 = off). */
  sessionPriority: z.object({
    nice: z.number().int().min(0).max(19).default(10),
    /** Linux: also lower the scheduler autogroup of each session (best effort; a session can reset it). */
    autogroup: z.boolean().default(true),
  }).default({ nice: 10, autogroup: true }),
  ```
- `runner.ts` start: `configureSessionPriority(config.sessionPriority, { log: this.log })` before any session or the
  orphan sweep.
- `docs/RUNNER.md`, "Agent and vault settings": `sessionPriority.nice` (default 10), `sessionPriority.autogroup`
  (default true). State what is guaranteed: the nice value is inherited by every child, and a session cannot lower it
  without root (Linux: as long as `RLIMIT_NICE` is 0, which is the default; set `LimitNICE=0` in the unit otherwise;
  macOS: always). State the best-effort part: the autogroup weight and the 10 s keeper, and that a session can undo
  them. Say that handoff checks, the runner and run services keep normal priority. Add a short "Shift end" paragraph:
  the group kill after the agent exits (3 s grace) and the env-marker sweep in teardown (5 s grace, Linux and macOS).

### 4.5 What does not change

- Handoff checks (`checks/run.ts` `capture` without `lowPriority`), the runner, run services (`runs/manager.ts`) and
  dependency installs keep their priority. Run services started through `aom run service` are runner-owned and survive
  shifts by design. They carry no shift marker, so the sweep cannot touch them.
- Guard, sandbox and box argv builders are untouched. The wrapper is added at spawn time only.

## 5. Risks and traps

1. **Start-failure detection** (biggest trap): wrapping an unresolvable `bin` turns ENOENT into "nice exited 127", so a
   crash would be reported instead of a start failure. Mitigation: resolve first, wrap only a resolved executable. Keep
   both existing start-failure tests green. E2BIG still fails at the spawn of `nice` (same argv), so it stays a start
   failure.
2. **Tests that assert argv or `bin`** of `spawnSession` callers: they go through adapters' builders, not the final
   execa call, so they are unaffected. Check `bedrock-box-guard`, `vertex-box-guard`, `other-branches-gating` and
   `sandbox-leftovers`, which spawn real sessions.
3. **`stderr` noise**: GNU `nice` prints "cannot set niceness" and still runs. The probe catches that case at start and
   turns the wrapper off, so it never reaches `stderrTail`.
4. **Killing the wrong processes**: the sweep selects only by the shift's own marker. Exclude self and ancestors. Test
   with a process of another shift id. The group kill after exit uses the session's own pgid, and the existing code
   already does the same right after `finished`.
5. **Autogroup only matters when the runner's cgroup has no `cpu` controller.** It is harmless otherwise (the write
   succeeds and has no effect). The guarantee in the AC is the nice value. The manual check on the devbox shows whether
   checks keep their share under load.
6. **macOS `ps -E`** shows the environment only for the user's own processes, which is all we need. It is untested in CI
   here, so the manual Mac check covers it.
7. A tool that scrubs its environment (`env -i`) *and* calls `setsid` escapes the Linux sweep. It still runs niced. This
   is documented as a known limit; Claude's harness sandbox kills such tools through `--die-with-parent` anyway.

## 6. Acceptance criteria → design → tests

| AC | Design | Test (new unless noted) |
|---|---|---|
| Child and grandchild run at a higher nice than the runner (Linux, macOS) | 4.1 wrapper, 4.2 | `test/session-priority.test.ts`: `spawnSession('/bin/sh', ['-c', 'sh -c "sleep 30" & echo $!; echo $$; wait'])`, collect both pids from the lines, assert `os.getPriority(p) === min(19, os.getPriority() + 10)` for both (`skipIf(win32)`; runs on macOS as well). Plus a Node agent case: a thread-count-independent check by reading `/proc/<pid>/task/*/stat` nice on Linux. |
| Handoff checks at the runner's priority | 4.5 | `capture()` from `checks/run.ts` running `node -e 'print getPriority()'` without `lowPriority` reports the runner's own value. Also assert `lowPriority` still gives +10 (regression). |
| No root; refusal → session starts + one warning | 4.1 steps 2–3 | `configureSessionPriority({nice:10}, { probe: () => wrong value, log })`: one warning, prefix `[]`, a session still starts and exits 0, a second spawn logs nothing more. Same with `niceBin: undefined`. |
| Session cannot raise priority back (documented; Linux test) | 2.4, 4.1 step 4, 4.4 docs | Linux: a session runs `node -e "try{os.setPriority(0, <runnerNice>);print('raised')}catch(e){print(e.code)}"` and expects `EACCES`/`EPERM`. Skip it with a reason when `/proc/self/limits` allows it. |
| Nice offset configurable, documented default | 4.4 | config schema test: default `{nice:10, autogroup:true}`, `nice: 0` turns the wrapper off (spawned child at the runner's nice), 20 rejected. RUNNER.md entry. |
| Any shift end → every process gone within a bounded grace, detached/reparented included; other shift untouched | 4.2, 4.3 | (1) `spawnSession` level: the agent starts `sh -c 'while :; do :; done' &` and exits 0; the busy child is gone within 3 s + margin. (2) Supervisor level with `ScriptedAdapter` (`test/shift-end-leftovers.test.ts`): the script spawns `spawn('sh', ['-c', 'while :; do :; done'], { detached: true, env: { ...input.env } }).unref()` (setsid, reparented once the script's parent wrapper is gone), then ends the shift by each path: report accepted (done), `handleStop('manager')`, max-shift timeout (`maxShiftMsOverride`), and the script throwing (failed). Assert the pid is gone after `settled`, and that a busy process started with `AOM_SHIFT_ID=<other id>` is still alive (kill it in `afterEach`). Unit: `killShiftProcesses` with an injected lister for the macOS `ps -E` parsing and the self/ancestor exclusion. |
| Runner tests, typecheck, lint pass | | `pnpm --filter @aom/runner test` (unit), `typecheck`, `lint`. Existing `proc-tree.test.ts`, `start-failure.test.ts`, `process-session-failure-text.test.ts` and `codex-adapter.test.ts` must stay green. |

Requirement 3's "idle/batch-type hint" maps to the autogroup lowering (Linux). Section 3 says why there is no SCHED_BATCH
and no macOS background QoS.

Manual check (test plan): on the Linux devbox and on a Mac, start a shift that runs `yes > /dev/null` in 32 copies.
`ps -o pid,ni,comm` shows NI 10 for all of them, `cat /proc/<pid>/autogroup` shows nice 10 (Linux), and they are gone
within about 5 s after the shift ends.

## 7. Size and order

About 350 to 450 changed lines: one new module, `process-session`, `shift-procs`, `teardownShift`, config, `runner.ts`
wiring, RUNNER.md and three test files. It touches process handling across modules, so I recorded it as large. Group
`shift-load`: build this card before GWP-744. GWP-744 only touches `checks/run.ts`; there is no code dependency either
way.

## 8. Out of scope / follow-ups

- Services started through `aom run service` and runner-side dependency installs run at normal priority. They are owned
  by the runner, not the session. If load tests through `aom run` turn out to be a pattern, lowering run services is a
  separate card.
- The orphan sweep at runner start on macOS: optional here (same lister); a follow-up if not done.
