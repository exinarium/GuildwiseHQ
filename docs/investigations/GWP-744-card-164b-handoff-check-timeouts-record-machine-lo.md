# GWP-744: handoff check timeouts record the machine load, say "the machine was overloaded" and retry once when the load has dropped

Part of card 164 (GWP-742). The sibling cards: GWP-743 (session commands at a lower priority, leftovers stopped at the
shift end) and GWP-745 (role text: one load test at a time). This card does not depend on either. It does not need the
session pid that GWP-743 may add, because it finds a shift's processes through `AOM_SHIFT_ID`.

## The question

When a handoff check times out because other shifts keep the processors busy, nothing says so today. The GWP-734
typecheck timed out at 10 minutes three times while the GWP-739 tester ran 112 busy processes on 16 cores. The runner
refused with "did not produce a verdict (timed out)". The server raised the "Handoff check "typecheck" cannot run" Desk
alert, and the card was Blocked on a question. What should the runner record at a timeout? When does a timeout count
as "the machine was overloaded"? How is it retried without breaking the GWP-454 one-retry rule? Where does the text go?

## Findings (what the code does today)

- **Timeouts and the one retry.** `runHandoffChecks` (`apps/runner/src/checks/run.ts`) runs each job through
  `runJob` → `attempt` → `capture`. Some timeouts are retried (GWP-454, lines ~1037-1110): the run must hit its own limit,
  not the budget; it must not be aborted; for a unit run, no failure may have been seen. The retry runs once with
  `timeoutRetryMin(limit)` = min(2 x limit, 10) minutes. The allowance is `i.timeoutRetry.allowanceMs` (the handoff
  budget), and `reservedMs` claims it in the same tick as the check. Before the relaunch the runner calls `reapGroup` on
  the first run's process group. The retry adds its grant to `group.budget` and `extraMs`, and `onRetry` moves the
  in-flight deadline (`s.checksInFlight.totalMs`). Each job has one retry block, so a job is retried at most once per
  `aom handoff`.
- **No load data anywhere.** Nothing in the checks path reads `os.loadavg()`. `handoffConcurrency` (`checks/schedule.ts`)
  uses `availableParallelism()` only.
- **Finding a shift's processes.** `shiftProcessPids` (`shifts/shift-procs.ts`) finds one shift's processes on Linux.
  The heads are processes whose environment holds `AOM_SHIFT_ID=<shiftId>`, read from `/proc/<pid>/environ`
  (`orphans.envOf`); their descendants come from the ppid walk (`orphans.readProcs`). `proc-tree.ts` has a ProcReader for
  pid, ppid and comm. Neither reads CPU time. Neither works on macOS (no `/proc`). `RuntimeSession` does not expose a pid.
  The runner's own handoff-check processes are children of the runner, started with a minimal environment, so they
  carry no `AOM_SHIFT_ID`.
- **Shift labels.** `ShiftSupervisor.active` (`Map<shiftId, ActiveShift>`) gives `msg.brief.card.ref`,
  `msg.agent.roleKey` and `msg.kind` for each running shift. `AOM_SHIFT_ID` is the shift id
  (`session/shift-credential.ts`).
- **Refusal and card note.** `refusalText` gives a timeout row the line "did not produce a verdict (timed out)". It ends
  with "ask with `aom question --topic environment`", and agents do that, which Blocks the card. `postRefusal`
  (supervisor ~7862) sends the card comment ("The handoff checks refused this handoff at <sha>: "x" timeout (<summary>)")
  with `checks`.
- **The Desk alert.** On the server, `handoffRefusalEvents` (`apps/server/src/commands/handoff-checks.ts`) stores that
  comment. When an error or timeout row (not `unfinished`) is the same check as in the project's previous refusal, it
  raises the `handoff_check_broken` alert. The alert's title is "Handoff check "x" cannot run" and its body comes from
  `brokenCheckAlertBody`. This is the "the check is broken" Desk item from GWP-734.
- **Accepted handoffs.** `checked.summary` goes into `checkNote`, which only reaches the agent's report answer, not the
  card. The server keeps `msg.checks` in `HandoffWritten.data.handoffChecks` (`otherChecks`, shifts.ts ~449/1121), so an
  accepted handoff writes no card note about a retry today.
- **Old servers and runners.** `CheckEvidenceSchema` (`packages/shared/src/cards/lean-v6.ts`) is a plain `z.object`, so
  an old server drops unknown keys and an old runner sends none. A new optional field is safe both ways.
- **Matching environment questions.** `environmentProblemOf` (`packages/shared/src/devops/environment-problem.ts`) needs
  a host:port target and a signature. An "overloaded" question would get no key today, so each card would raise its own
  Desk question.
- **Runner settings.** They live in `apps/runner/src/config.ts` (`RunnerConfigSchema`; `handoffChecksConcurrency` is the
  model to follow), reach the supervisor through deps (`runner.ts` ~1699), and are documented in docs/RUNNER.md
  "Configuration keys".

## Options compared

### 1. What counts as "load", and how to read it without root

| Option | Linux | macOS | Cost | Verdict |
| --- | --- | --- | --- | --- |
| `os.loadavg()` + `os.cpus().length` | yes | yes | nothing | **chosen** for the classification and the wait |
| `/proc/pressure/cpu` (PSI) | kernel 4.20+ | no | nothing | rejected: Linux only. Could be added to the snapshot later |
| `top`/`mpstat` once | needs a tool | `top -l` slow | high | rejected |

Linux load average counts runnable tasks plus those in uninterruptible sleep (D state, usually I/O). It is the figure the
card names ("load 112 on 16 cores") and the one owners know.

### 2. Which processes are the busiest, per shift

- **(a) Two `/proc` samples, 1 s apart (Linux; chosen).** Read `utime+stime` (fields 14 and 15) from `/proc/<pid>/stat`
  and the total `cpu` line from `/proc/stat` at both samples. A process's share of the machine is
  Δ(utime+stime) / Δ(total cpu ticks of all cores). Both deltas use the same unit, so no CLK_TCK guess is needed. Read
  each process's `environ` once to find the `AOM_SHIFT_ID` heads, then walk ppid down as `shiftProcessPids` does, for
  every shift in one pass. Cost: two passes over about 1-3k small files, plus one `environ` read per process, roughly
  20-80 ms of work, spread over 1 s of wall time.
- **(b) One `ps -A -ww -E -o pid=,ppid=,%cpu=,command=` (macOS; chosen there).** `%cpu` on macOS is a decaying recent
  average, good enough for one sample. `-E` adds the environment to the command text for processes of the same user, and
  every session runs as the runner's user. Find `AOM_SHIFT_ID=<uuid>` with a regex, then walk ppid the same way. A
  process's share of the machine is %cpu / (100 x cores).
- (c) Lifetime averages (`cputime / elapsed`, which Linux `ps %cpu` gives). Rejected: a session that has been idle for an
  hour and is now busy shows a small number.
- (d) A timer that samples all the time, so the figures cover the whole run. Rejected: it costs CPU all day for a rare
  event, and the card says "at that moment". The planner asked whether to sample on a timer or at the timeout. The
  answer: **at the timeout**, once after a timed-out attempt returns (the check's own group has been sent SIGTERM and then
  SIGKILL). The other shifts' processes are still running at that moment, so they are what the sample shows.

Labels: a process under a known shift is shown as "<card ref> <role>" (for example "GWP-739 tester"), taken from
`ShiftSupervisor.active`. A chat or DevOps shift uses its kind. A shift id the runner does not know becomes
"session <id8>". A process under the runner's own pid with no shift becomes **"handoff checks (runner)"**, which shows
when the checks themselves are the load. Everything else becomes **"other"**.

### 3. When a timeout counts as "the machine was overloaded"

- Threshold = `factor x cores`, where the factor is a new runner setting with **default 1.5**. That allows the normal
  over-subscription a parallel tsc or vitest run causes (one handoff alone stays around 1 x cores) and still names 112 on
  16 (7 x) clearly.
- The classification uses **max(load1, load5) > threshold**. A 10-minute check that was starved for most of its run but
  whose load dropped in the last minute is still named. load5 covers the run better than load1.
- **The last timeout decides.** If the retry runs after the load has dropped and still times out under the threshold,
  the row is a normal timeout (a slow check) and carries both snapshots. If the retry also times out while overloaded,
  the row is "the machine was overloaded".
- Windows: `os.loadavg()` returns zeros, so there is no snapshot and today's behaviour stays. The runner on Windows runs
  in WSL2 anyway, which is Linux.

### 4. How to retry without a second retry

- **(a) A separate overload retry next to the GWP-454 retry.** Rejected: two retries per job, which breaks the rule and
  the budget.
- **(b) The same retry, with a bounded wait before the relaunch when the first timeout was overloaded (chosen).** The
  claim stays in the same tick and covers the grant plus the wait. A job still has exactly one retry block, so it gets at
  most one automatic retry per handoff, whichever reason applies.
- The wait polls `os.loadavg()[0]` (load1, the fastest-moving figure) every **15 s** until it is below the threshold. It
  stops at the **maximum wait (runner setting, default 5 min)**, when the allowance runs out, or when the shift stops.
  Then the retry runs. load1 is damped with a time constant of about 1 minute. From 112 on 16 cores (threshold 24) it
  takes about ln(112/24) ≈ 1.5 min after the load stops to fall below the threshold. 5 minutes therefore covers a
  neighbour that finishes within about 3 minutes, and it keeps an agent's `aom handoff` from hanging longer than one or
  two "still running" answers.

## Recommendation and design

### Data model (packages/shared)

Add to `packages/shared/src/cards/lean-v6.ts`, next to `CheckEvidenceSchema` (or in a new
`packages/shared/src/runs/machine-load.ts`, exported from the index):

```ts
export const MachineLoadSchema = z.object({
  at: z.string().max(40),                 // ISO time of the sample
  load1: z.number().min(0),
  load5: z.number().min(0),
  load15: z.number().min(0),
  cores: z.number().int().min(1),
  threshold: z.number().min(0),            // factor x cores
  overloaded: z.boolean(),                 // max(load1, load5) > threshold
  busiest: z.array(z.object({
    label: z.string().max(80),             // "GWP-739 tester", "handoff checks (runner)", "other"
    cardRef: z.string().max(40).optional(),
    role: z.string().max(40).optional(),
    cpuPct: z.number().min(0).max(100),    // share of the whole machine's processor time in the sample
    procs: z.number().int().min(0),
  })).max(6).default([]),                  // top 5 by cpuPct, then "other" if > 0
});
export type MachineLoad = z.infer<typeof MachineLoadSchema>;

// in CheckEvidenceSchema
/** The machine load at the timeout (`first`) and, when the retry also timed out, at the retry's timeout. Absent: older runners, or no timeout. */
load: z.object({
  first: MachineLoadSchema,
  retry: MachineLoadSchema.optional(),
  /** How long the retry waited for the load to drop (ms). */
  waitedMs: z.number().int().min(0).optional(),
}).optional(),
```

Plain-words helpers in shared, so the runner, the server and the tests use one text:

```ts
/** "load 112 on 16 cores (5 min: 98)" */
export function machineLoadLine(m: MachineLoad): string
/** "GWP-739 tester (85%, 112 processes), GWP-734 builder (4%), other (3%)" ('' without a list) */
export function busiestLine(m: MachineLoad): string
/** The row's last snapshot (retry ?? first). */
export function finalLoad(c: Pick<CheckEvidence, 'load'>): MachineLoad | undefined
/** A timeout row whose last timeout happened while the machine was overloaded. */
export function overloadedTimeout(c: Pick<CheckEvidence, 'status' | 'load'>): boolean
/** "The machine was overloaded: load 112 on 16 cores. Busiest shifts: GWP-739 tester (85%), ..." */
export function overloadedText(m: MachineLoad): string
```

`environmentProblemOf`: before the target lookup, text that matches `/the machine was overloaded/i` returns
`{ key: 'env:<ws>:machine:overloaded', target: 'machine', signature: 'machine_overloaded' }`. Agents on several cards that
ask about the same overload then share one Desk question and one answer.

`DESK_SUBKIND.machineOverloaded = 'machine_overloaded'` (packages/shared/src/testing/index.ts, where `DESK_SUBKIND`
lives). Add it to `ENVIRONMENT_DESK_SUBKINDS` (public-api/never.ts) so it counts as an environment item, and to the
levels map (desk/levels.ts) as `'notice'`. Any guard test that lists every subkind must be updated.

### Runner

**New module `apps/runner/src/checks/machine-load.ts`:**

```ts
export const OVERLOAD_FACTOR_DEFAULT = 1.5;
export const OVERLOAD_WAIT_MAX_MIN_DEFAULT = 5;
export const OVERLOAD_POLL_MS = 15_000;
export const LOAD_SAMPLE_MS = 1000;

export interface ProcCpu { pid: number; ppid: number; share: number /* 0..1 of the machine */; shiftId?: string }
/** Injectable: a fake in tests (the "fake load source and fake process table" of the test plan). */
export interface LoadSource {
  loadavg(): [number, number, number];
  cores(): number;
  /** One sample of every process's share (Linux: two /proc reads LOAD_SAMPLE_MS apart; macOS: one ps). null: not available. */
  procs(): Promise<ProcCpu[] | null>;
  runnerPid: number;
}
export function realLoadSource(platform = process.platform): LoadSource
/** Pure: groups the table by shift (heads by shiftId, then descendants by ppid), labels, top 5 + other. */
export function machineLoadOf(i: { avg: [number, number, number]; cores: number; procs: ProcCpu[] | null;
  runnerPid: number; factor: number; labelOf: (shiftId: string) => { label: string; cardRef?: string; role?: string };
  at: string }): MachineLoad
export async function takeSnapshot(src: LoadSource, opts: {...}): Promise<MachineLoad | undefined>  // never throws; 5 s cap
/** Polls load1 until below `threshold`, at most `maxMs` or until `signal`. Returns ms waited and whether it dropped. */
export async function waitForLoadDrop(src: LoadSource, threshold: number, maxMs: number,
  o: { signal?: AbortSignal; pollMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number }): Promise<{ waitedMs: number; dropped: boolean }>
```

- Linux `procs()`: read `/proc/stat` (the first `cpu` line, sum of its fields) and each `/proc/<pid>/stat`. Parse after
  the last `)`: `rest[1]` is ppid, `rest[11]` utime, `rest[12]` stime. Sleep `LOAD_SAMPLE_MS` and read again. Then
  `share = Δproc / Δtotal`. A process that only appears in the second sample counts its whole time; one that is gone is
  dropped. Read `environ` (`orphans.envOf`) once per pid of the second sample to find `AOM_SHIFT_ID=`. Keep the parsing
  in pure functions that take the file texts, so tests need no real `/proc`.
- macOS `procs()`: `execFile('ps', ['-A', '-ww', '-E', '-o', 'pid=,ppid=,%cpu=,command='])` with a 3 s timeout and a
  pure parser (`share = pct / 100 / cores`; `AOM_SHIFT_ID=([0-9a-f-]{36})`). On error, return null.
- Other platforms: `procs()` returns null. `takeSnapshot` returns undefined when `loadavg()` is all zeros and `procs` is
  null (Windows), so nothing changes there.
- Attribution in `machineLoadOf`: build the children map. Each process with a `shiftId` heads its subtree, and a nearer
  head wins for its own subtree. Unattributed descendants of `runnerPid` become "handoff checks (runner)". The runner's
  own process counts there too. The rest is "other". Leave out the snapshot's own process, if it is visible.

**`RunChecksInput` (run.ts):**

```ts
/** Reads the machine load at a timeout (absent: no snapshot, today's behaviour). */
load?: {
  snapshot(): Promise<MachineLoad | undefined>;
  waitForDrop(threshold: number, maxMs: number, signal?: AbortSignal): Promise<{ waitedMs: number; dropped: boolean }>;
  /** The longest an overloaded timeout waits before its retry (ms; the runner setting). */
  maxWaitMs: number;
};
```

`TimeoutRetryStart` gets `waitedMs: number` and `overloaded?: MachineLoad`, and `timeoutRetry` gets an optional
`onWait?: (w: { name; kind; load: MachineLoad; maxWaitMs: number }) => void` for the progress line.

**`runJob` changes (the GWP-454 block):**

1. After the first `attempt`, if `cap.timedOut && !cap.aborted`, set `first = await i.load?.snapshot()`. This also
   covers a run cut by the budget, which is not retried but still records its load.
2. In the retry condition (unchanged), compute `grantMs` as today. If `first?.overloaded`:
   `waitMs = clamp(i.load.maxWaitMs, 0, i.timeoutRetry.allowanceMs - reservedMs - grantMs)`; otherwise `waitMs = 0`.
   **Claim `reservedMs += grantMs + waitMs` in the same tick** as the `grantMs < ownMs` check (still no await in
   between).
3. `reapGroup` first, so the killed run's own processes no longer add to the load. Then, if `waitMs > 0`, call
   `onWait` and `const w = await i.load.waitForDrop(first.threshold, waitMs, i.signal)`. Give back the unused part
   (`reservedMs -= waitMs - w.waitedMs`). If the signal fired, fall through to the "not started" give-back as today.
4. When the retry starts: `extraMs += grantMs + w.waitedMs`, `group.budget += grantMs + w.waitedMs` (the wait used
   wall-clock time of the group; later jobs lose none), and `onRetry` gets `retryMs: grantMs + w.waitedMs`. The
   supervisor's in-flight `totalMs` grows by that amount.
5. If the retry also times out, set `retryLoad = await i.load?.snapshot()`.
6. On the row: `load: { first, ...(retryLoad ? { retry: retryLoad } : {}), ...(waited ? { waitedMs } : {}) }`, set
   whenever `first` exists.
7. Summary text for an **overloaded** row (`overloadedTimeout(ev)`): put
   `the machine was overloaded (load 112 on 16 cores; busiest: GWP-739 tester 85%): ` in front of the timed-out text,
   with only the top 3 in the summary so it fits in 500 characters. The retry note becomes
   `; waited 3 minutes for the load to drop, retried with 10 minutes, timed out again`. A row that **passed on the retry
   after an overloaded first timeout**:
   `passed on retry; the first run timed out after 10 minutes because the machine was overloaded (load 112 on 16 cores), and the retry ran after the load dropped`.
   A non-overloaded timeout keeps today's text exactly; the load is only in `ev.load`.
8. The status stays `timeout`. Do **not** add a status, because `CHECK_STATUSES` reaches server, web and policy code. The
   classification is `ev.load` plus `overloadedTimeout`. Do not use `ev.environment`: that field means a test service
   host:port and leads to the "start the test service" refusal.
9. The `bits` summary line: `typecheck passed on retry (the first run timed out at its 10-min limit while the machine was overloaded; ...)`
   and `typecheck timed out (the machine was overloaded)`.

**`refusalText`:**

- A new first branch for `overloadedTimeout(ev)`:
  `the check "x" (\`cmd\`) timed out because the machine was overloaded: load 112 on 16 cores. Busiest shifts: .... This is an environment problem on this workstation, not a failure in your code or in the check.`
  After a retry add "It was run once more after the load dropped (or after waiting N min) and timed out again." Then:
  "Wait a few minutes and run `aom handoff` again: the checks run afresh. Do not change the check, its limits or the
  tests."
- For a non-overloaded timeout row with `ev.load`, add one line after the current text:
  `Machine load at the timeout: load 9.1 on 16 cores; busiest: ...`.
- When **every** blocking row is an overloaded timeout, replace the closing paragraph ("If a check itself cannot run
  here ... ask with `aom question --topic environment`") with the wait-and-run-again advice, so the agent does not ask a
  blocking question on its own. With other blocking rows, keep the closing paragraph.

**`ShiftSupervisor` (supervisor.ts):**

- Add a private method `checkLoad()`. It returns the `RunChecksInput['load']` built from `realLoadSource()`, from
  `this.deps.overloadFactor?.() ?? OVERLOAD_FACTOR_DEFAULT` and
  `(this.deps.overloadWaitMaxMin?.() ?? OVERLOAD_WAIT_MAX_MIN_DEFAULT) * 60_000`, and from
  `labelOf(id) = this.active.get(id)` (card shift: `${ref} ${roleKey}`; other kinds: their kind; unknown:
  `session ${id.slice(0, 8)}`). Add a deps seam `loadSource?: LoadSource` for tests.
- `handoffChecks`: pass `load: this.checkLoad()`. In `timeoutRetry`, add
  `onWait`: progress line `"x" timed out at its own 10-min limit while the machine was overloaded (load 112 on 16 cores; busiest: GWP-739 tester 85%); waiting up to 5 min for the load to drop before running it once more`,
  and `s.checksInFlight.totalMs += maxWaitMs`. The `onRetry` line names the wait when `waitedMs > 0`.
- `conflictPreMoveChecks`: pass `load` too. It has no `timeoutRetry`, so no wait and no retry there (as today). The
  snapshot lands in the evidence and the `couldNotRun` reason text.
- `postRefusal`: for each blocking timeout row with `load`, add `Machine load: <machineLoadLine>; busiest shifts: <busiestLine>`
  to the note. An overloaded row's summary already starts with "the machine was overloaded". This note is "the note on
  the card" for a refusal. Keep the 4000-character cut.

**Config (`apps/runner/src/config.ts`), wired in `runner.ts` next to `checksConcurrency`:**

```ts
/** A handoff check that times out while the load average is above this x the cores counts as "the machine was overloaded" (default 1.5). */
handoffOverloadFactor: z.number().min(0.5).max(10).optional(),
/** The longest an overloaded timeout waits for the load to drop before its one retry (minutes, default 5; 0 retries at once). */
handoffOverloadWaitMin: z.number().int().min(0).max(30).optional(),
```

### Server

- `apps/server/src/commands/handoff-checks.ts`:
  - The `broken` filter and the `before.some(...)` filter both leave out `overloadedTimeout(c)` rows. An overload is
    never "the check cannot run", and it does not count toward "twice in a row".
  - `brokenCheckAlertBody`: for a timeout row with `load`, add `Machine load at the timeout: <line>. Busiest shifts: <busiestLine>.`
    This keeps today's behaviour with the snapshot attached.
  - New: when any row is `overloadedTimeout`, raise **one** alert per workstation while it is open:
    `subkind: machine_overloaded`, `title: Workstation "<ws>" was overloaded during handoff checks` (deduped on subkind,
    title and `status='open'`, like the broken alert). The body is `overloadedText(load)` plus "The handoff of <ref> was
    refused because "<check>" timed out; it was retried once after the load dropped (or after N min). This is an
    environment problem, not a failing check. Stop or slow down the busiest shift if it should not use the whole
    machine." It is `blocking: false` and `askedBy: system`. Add a comment that this is the "environment problem" label
    of the card.
- `apps/server/src/commands/shifts.ts`, accepted handoff: for each `msg.checks` row with `status === 'passed'` and
  `load?.first.overloaded`, push a system card message (follow-up) that says:
  `The handoff check "typecheck" timed out at first because the machine was overloaded: load 112 on 16 cores. Busiest shifts: GWP-739 tester (85%), other (3%). It passed when run once more after the load dropped.`
  Read `msg.checks` directly, not only when `otherChecks` is set, so the builder's build-evidence path is covered too.
  Check where `msg.checks` travels on `ReviewRequested` with `requireBuildEvidence`.
- `apps/web/src/pages/Desk.tsx`: no change. The alert body is plain text. Check that the new subkind renders as an
  alert and is listed with the environment items.

### Docs

`docs/RUNNER.md`, under "Handoff checks", add a bullet after "Timeout retry (GWP-454)": **"Machine load at a timeout
(GWP-744)"**. It covers what is sampled and how (load average and cores; per-shift share from two `/proc` samples or one
`ps` on macOS; labels, "handoff checks (runner)", "other"), the threshold rule (max(load1, load5) > factor x cores; the
last timeout decides), the wait (poll load1 every 15 s, at most `handoffOverloadWaitMin`, inside the same single retry
and the same allowance), the texts, and the Desk alert. Under "Configuration keys", add the two keys with their
defaults. Change the GWP-454 bullet's "at most one retry" sentence to say the overload wait uses the same retry.

## Risks and traps

- **Cost of the snapshot:** it runs only after a timeout, never on a timer. Linux takes about 1 s of wall time and tens
  of ms of CPU. Cap `takeSnapshot` at 5 s and catch every error (`undefined`, then today's behaviour). A failing probe
  must never change a verdict.
- **The budget:** the wait is claimed together with the grant, in the same tick, and is cut to what the allowance has
  left. The shift's stop signal ends it, and the unused part is given back. The worst case stays at the GWP-454 bound:
  all retries plus waits add at most the handoff budget again.
- **Parallel unit runs** may time out together and wait together. Each claims its own share, as today. Their waits run
  in parallel, so the wall time is one wait.
- **`environ` reads:** a process of another user, or a namespaced one, can be unreadable. It then has no shift id and
  falls under its parent's shift or "other". The heads (agent processes) run as the runner's user.
- **macOS `ps -E`** shows the environment only for the same user's processes, and that format is the most fragile part.
  Keep the parser pure and test it with recorded output. There is no macOS CI, so state this in the handoff.
- **Old servers and runners:** `load` is optional. An old server drops it (plain `z.object`), and an old runner sends
  none, so the server falls back to today's alert. The new subkind is only written by a new server.
- **Do not cache:** timeout rows are already never cached (`cacheKey` only for non-error and non-timeout rows), so a
  re-run after an overload runs afresh.
- **GWP-743 overlap:** that card renices the session commands. It may touch `proc-tree.ts` and `shift-procs.ts`. This
  design adds a new module and only reuses `orphans.envOf`, so a merge clash is unlikely. The builder works the group in
  order.

## Acceptance criteria mapped to the design

| Acceptance criterion | Where |
| --- | --- |
| Timeout records load average, cores, busiest shifts (card ref, role, share) | `machine-load.ts` (`takeSnapshot`, `machineLoadOf`), `ev.load.first/retry` in `runJob` |
| Desk item and card note show load and busiest shifts | refusal: `postRefusal` note; Desk: `brokenCheckAlertBody` addition and the new `machine_overloaded` alert; accepted after retry: server system card message in shifts.ts |
| Overloaded timeout reported as "the machine was overloaded", not broken, does not Block on its own | `overloadedTimeout` classification; summary and `refusalText` wording with "run `aom handoff` again" instead of "ask"; excluded from `handoff_check_broken` and the twice-in-a-row rule; `environmentProblemOf` signature so any question is shared |
| Retried once after load drops (or max wait); never two automatic retries with GWP-454 | the same retry block, with the wait inside it; grant plus wait claimed atomically with `reservedMs`; `waitForLoadDrop` with poll and maximum |
| Non-overloaded timeout keeps today's behaviour with the snapshot | text unchanged; `ev.load` attached; one load line added to the refusal, note and broken alert |
| Linux and macOS, no root | `os.loadavg`, `/proc` (own user), `ps -A -E` (no root); other platforms: no snapshot |
| Tests, typecheck, lint | the list below |

## Tests (for the builder)

Runner (`apps/runner/test/`; extend `check-timeout-retry.test.ts` and add `machine-load.test.ts`), with a fake
`LoadSource` and fake process tables. Use `minuteMs` small and a fake `sleep` and `now`:

1. `machineLoadOf`: heads by `AOM_SHIFT_ID`, descendants by ppid, nested heads, runner descendants become "handoff
   checks (runner)", the rest becomes "other", the top 5 in order by share, labels from `labelOf`, the threshold and
   `overloaded` from max(load1, load5).
2. Linux parsers: `/proc/<pid>/stat` with spaces and parentheses in comm; the delta share against `/proc/stat`; a process
   gone between samples. macOS `ps -E` parser with recorded lines.
3. Timeout below the threshold: today's summary and refusal text, unchanged except for the added load line, and
   `ev.load.first` set; the GWP-454 retry runs at once (no wait).
4. Timeout above the threshold: `onWait` is called; the fake load drops after N polls, then the retry runs once.
   `waitedMs` is recorded and the budget and `extraMs` grow by grant plus waited time. If the retry passes, the summary
   says "the machine was overloaded ... passed on retry".
5. The retry also times out while still overloaded: the row has both snapshots, the summary says "the machine was
   overloaded", and the refusal has the wait-and-run-again closing with no "ask" paragraph.
6. The maximum wait passes with the load still high: the retry runs anyway at `maxWaitMs`.
7. One retry only: a job that times out overloaded gets exactly one relaunch (count launches). Two parallel unit runs
   that time out together with a small allowance: the claims are never over the allowance, and with no allowance left
   the row says "not retried" and is still classed overloaded.
8. A snapshot that throws or hangs: the verdict is unchanged and there is no `load`.
9. The shift stops during the wait: no retry, and the share is given back.
10. Conflict pre-move: a timeout has `load` and does not retry.

Shared (`packages/shared/test/`): `MachineLoadSchema` and `CheckEvidenceSchema` accept and leave out `load`;
`machineLoadLine`, `busiestLine`, `overloadedText` and `overloadedTimeout`; `environmentProblemOf("... the machine was
overloaded ...")` gives the `machine:overloaded` key, and an old text keeps its old key.

Server (`apps/server/test/handoff-check-alert.test.ts`, `handoff-checks.test.ts`): an overloaded timeout twice in a row
raises no `handoff_check_broken` alert and raises one `machine_overloaded` alert (not a second one while it is open),
whose body has the load and busiest shifts. A normal timeout twice in a row gives a broken alert body with the load line.
An accepted handoff with an overloaded first timeout that passed on retry writes a system card message with the load and
busiest shifts. Old rows without `load` behave as today.

Run the runner, shared and server unit tests that cover these files, typecheck and lint. Do not run integration or e2e
suites. Manual (a later tester or the owner, on a devbox): run a CPU-heavy load in one shift (`stress-ng --cpu 64` or a
busy loop) while another shift hands off with a 1-minute check limit. Confirm the progress line, the wait, the one retry
after the load stops, and the Desk and card text.

## Open values decided here

- Threshold factor **1.5 x cores**, tested on max(load1, load5) (runner setting `handoffOverloadFactor`).
- Maximum wait **5 min**, polled every **15 s** on load1 (runner setting `handoffOverloadWaitMin`; 0 = retry at once).
- Sample **at the timeout**, not on a timer. The per-process share comes from one 1-second window on Linux and from the
  `ps` recent average on macOS.
