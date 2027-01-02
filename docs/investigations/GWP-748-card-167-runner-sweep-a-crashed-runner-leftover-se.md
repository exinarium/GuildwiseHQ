# GWP-748: macOS start-up sweep of a crashed runner's session leftovers, and a session priority probe that survives a loaded start

Repository: GuildwiseHQ, module `apps/runner` only. Target branch: development. Follow-up of GWP-743 (backlog item 29e84bf7).

## 1. The question

1. `killOrphanSessions` (apps/runner/src/shifts/orphans.ts:88) only works on Linux: it reads `/proc` (`readProcs`, `envOf`) and returns `null` on any other platform. On macOS a runner that crashed (kill -9, power loss, panic) leaves the `setsid` session processes of its shifts running. How do we sweep them at start on macOS with the same ownership rules as on Linux, without a second `ps` parser and without ever ending a process we cannot prove is ours?
2. The one-time session priority (`nice`) probe added by GWP-743 has a 2 s timeout. On a loaded machine it can time out and switch session priority off for the whole runner lifetime. How do we tell "no answer" apart from "not supported", and retry the first without spamming the log?

## 2. How this design was made

This card has no branch yet, and this shift had **no readable checkout of GuildwiseHQ**. Both the design checkout and the main clone were outside the folders this shift could read. The code facts below come from three sources: the code graph (symbol names, files, line ranges, call edges), the planning note (Brian, 2026-12-26), and the GWP-743 spec and design summary. Every point where the exact current code matters is marked **(builder: confirm)**. The design is written so it holds whichever of the plausible shapes the code has.

Code facts used (from the graph and planning note):

| Fact | Source |
|---|---|
| `readProcs` orphans.ts:18, `orphanSessionPids` orphans.ts:48-85, `killOrphanSessions` orphans.ts:88-100, exported | graph |
| `killOrphanSessions` returns `null` when `platform !== "linux"` | planning note |
| `orphanSessionPids` rules: same OS user, `AOM_SHIFT_ENV_FILE` inside this runner's data root, skip self and ancestors, skip spared pids (live benchmark leases) and their trees | planning note, Card Brief |
| `Runner.start` (runner.ts:2637) calls `killOrphanSessions` twice (~2702 inside `killOrphans`, ~2713), both with `liveBenchmarkLeases(paths).pids` | graph, planning note |
| The ps -E parser is `parsePsE` in apps/runner/src/checks/machine-load.ts:95-110, **not** in shift-procs.ts. `realLoadSource` (machine-load.ts:147) runs `ps -A -ww -E -o pid=,ppid=,%cpu=,command=` (3 s timeout, 32 MB buffer). `parsePsE` keeps only `AOM_SHIFT_ID` (through `shiftIdOfEnv`, machine-load.ts:112) | graph, planning note |
| machine-load.ts **imports** orphans.ts (for `readProcs`/`envOf`); shift-procs.ts and supervisor.ts import orphans.ts too | graph |
| `shiftProcessPids` (shift-procs.ts:19) is `/proc` based today | planning note |
| `spawnSession` (adapters/process-session.ts:110) is the one spawn point for every adapter (Claude Code incl. boxed, Mac boxed, chat, owner turn, CEO read box; Codex; Gemini; Opencode; Mock; DevOps box) | graph |
| No nice/priority probe exists in this tree yet (GWP-743 not merged) | planning note |
| Existing cached-probe pattern: `probeHarnessSandbox` / `resetHarnessProbe` (adapters/harness-session.ts:281/347) | graph |

## 3. Assumptions about unlanded dependencies (GWP-743)

GWP-743 is in finalize and has not merged. Its design summary says: spawnSession prefixes argv with `nice -n <sessionPriority.nice, default 10>`. A one-time probe switches this off with one warning when the platform refuses. teardownShift sweeps a shift's processes by `AOM_SHIFT_ID` (Linux `/proc`, **macOS `ps -E`**).

- **A1.** GWP-743 adds a macOS `ps -E` process lister for the per-shift sweep, most likely in `shifts/shift-procs.ts` (this is why the card says "the ps -E lister from shift-procs.ts"). It either reuses `parsePsE` or adds its own parsing. *If wrong:* no change. This card then factors `parsePsE` itself as described in §5.1. *If GWP-743 added a second parser:* this card merges the two into the one in §5.1. Two `ps -E` parsers must not survive this card.
- **A2.** The probe is a module-level (or runner-held) state with one async probe run at runner start (`execFile`/`execa` of `nice`, 2 s timeout). On failure it sets a lifetime flag "off" and logs one warning. spawnSession reads that state **synchronously** to decide the argv prefix. *If wrong (for example spawnSession can await):* §5.3 still applies. The "unknown" branch may then await the in-flight probe (bounded by the probe timeout) instead of spawning un-niced. Both meet the ACs.
- **A3.** The priority setting is `sessionPriority.nice` (default 10) and can be switched off by config. An "off by config" state stays as GWP-743 built it, and the probe is not run. *If wrong:* rename only.
- **A4.** GWP-743 does not change `killOrphanSessions`, `orphanSessionPids` or the two call sites in `Runner.start`. *If wrong:* apply §5.2 to whatever shape it left. The rule "one shared ownership core, platform only picks the process source" still holds.
- **A5.** GWP-743's macOS per-shift sweep already handles `ps` failures somehow. This card does not change the per-shift sweep's behaviour, only its parser if A1 applies.

## 4. Findings

### 4.1 What `ps -E` gives on macOS

- `ps -E` on macOS reads `KERN_PROCARGS2`, the same "initial environment" that Linux exposes in `/proc/<pid>/environ`. The semantics match the Linux sweep. The environment is only shown for processes of the same user (root sees all). Other users' processes show no environment, so they can never match. We still check the uid explicitly (rule 1).
- The environment is **appended to the command column after the arguments**, space-separated, with no delimiter. Two consequences:
  - A value may contain spaces (for example a home path with a space). Extract a value as "from `KEY=` up to the next ` NAME=` token or end of line". To prove ownership we never need the whole value, only that it **starts with** `<dataRoot>/`.
  - An argument could contain the text `AOM_SHIFT_ENV_FILE=...`. The environment always comes **after** the arguments, so take the **last** occurrence of ` AOM_SHIFT_ENV_FILE=` in the line. If the env has the key, the last occurrence is the env one. The only false positive left is a process of the same user whose arguments name this runner's own data root after that key and whose environment lacks it. That cannot happen by accident, and the uid, self and ancestor, and spared-tree rules still apply. This residual case is noted in §8.
- The uid is not in today's column list. Add `uid=` (numeric) to the `-o` list for the sweep's call. `command=` must stay the last column.
- Zombies (`<defunct>`) and kernel processes show no environment, so they never match.

### 4.2 Why one shared ownership core

Today `orphanSessionPids` mixes two things: reading `/proc` and applying the rules. The card requires "the same ownership checks as on Linux", and the safest way to guarantee that is to run **the same rule function** on both platforms. Only the process source differs. Linux keeps `readProcs` + `envOf` byte for byte, so its outcome cannot change.

### 4.3 What a probe timeout really means

Two kinds of failure count as "no answer". With `execFile` + `timeout`, the child was killed (`err.killed === true`, `err.signal` set, `err.code` not a number). With execa, `err.timedOut`. Transient spawn errors on a loaded machine (`EAGAIN`, `EMFILE`, `ENFILE`, `ENOMEM`) are also "no answer": they say nothing about the platform. A real "not supported" is one of three things: `nice` is not there (`ENOENT`, `EACCES` on the binary), `nice` ran and exited non-zero, or `nice` ran but the niceness did not change, if GWP-743's probe checks the printed niceness. GNU and BSD `nice` print a warning and still run the command when `setpriority` fails.

## 5. Design

### 5.1 One `ps -E` parser for the load sampler, the per-shift sweep and the start-up sweep

New module **`apps/runner/src/shifts/ps-procs.ts`** (or, if GWP-743 already created a `ps -E` lister in shift-procs.ts, put this into that lister instead of a new file: A1).

orphans.ts will need the parser, and machine-load.ts already imports orphans.ts. Keeping the parser in machine-load.ts would create an import cycle (`orphans → machine-load → orphans`). So the parser moves down into the shifts layer, and machine-load.ts **re-exports** `parsePsE` so `machine-load.test.ts` and other importers keep working unchanged.

```ts
// apps/runner/src/shifts/ps-procs.ts
export interface PsProc {
  pid: number;
  ppid: number;
  uid?: number;          // only when listed with uid
  cpu: number;           // %cpu, as parsePsE reads it today
  env: { AOM_SHIFT_ID?: string; AOM_SHIFT_ENV_FILE?: string };
}

/** The one ps -E parser. `withUid` selects the column list
 *  pid=,ppid=,uid=,%cpu=,command=  (sweep)  vs  pid=,ppid=,%cpu=,command= (load, unchanged). */
export function parsePsE(text: string, opts: { withUid?: boolean } = {}): PsProc[];

/** Value of KEY in a ps -E command column: last ` KEY=` occurrence, value up to next ` NAME=` or EOL. */
export function psEnvValue(command: string, key: string): string | undefined;

export const PS_LOAD_ARGS  = ["-A", "-ww", "-E", "-o", "pid=,ppid=,%cpu=,command="];   // today's, unchanged
export const PS_SWEEP_ARGS = ["-A", "-ww", "-E", "-o", "pid=,ppid=,uid=,%cpu=,command="];

/** Runs ps with the given args (3 s timeout, 32 MB buffer, as realLoadSource does today) and parses.
 *  Returns { ok: true, procs } or { ok: false, why } — never throws. */
export async function listPsProcs(args: string[], opts: { withUid?: boolean; exec?: PsExec }): Promise<PsList>;
```

Rules for the builder:
- Keep today's output of `parsePsE(text)` for the load path. Whatever shape `machine-load.test.ts` asserts stays valid (add fields, do not rename or remove). If today's `AOM_SHIFT_ID` extraction differs from `psEnvValue` (for example it takes the first occurrence), keep the load path's result identical. Run machine-load.test.ts before and after. Using "last occurrence" for both is preferred if the tests stay green.
- `realLoadSource` moves its `execFile("ps", …)` onto `listPsProcs(PS_LOAD_ARGS, …)` only if that is a pure refactor. Otherwise leave it and share just the parser.
- If GWP-743's per-shift macOS sweep (A1) has its own parsing, switch it onto `parsePsE` / `psEnvValue`.
- `listPsProcs` returns `{ ok: false }` in all of these cases: spawn error (ENOENT etc.), non-zero exit, timeout, maxBuffer exceeded, the parser throws, or non-empty output where **no** line parsed. Lines that do not parse are skipped: an unparsed process is never a candidate, so skipping it is safe.

### 5.2 Ownership core shared by Linux and macOS (orphans.ts)

Split `orphanSessionPids` into a source-agnostic core and the Linux source. The Linux behaviour must not change by a single pid or log line.

```ts
// apps/runner/src/shifts/orphans.ts
export interface ProcView {
  pid: number; ppid: number; uid: number | undefined;
  envFile(pid: number): string | undefined;   // AOM_SHIFT_ENV_FILE of pid, or undefined
}

/** The rules, unchanged from today's orphanSessionPids:
 *  same uid as process.getuid(); AOM_SHIFT_ENV_FILE inside dataRoot; not self/ancestor;
 *  not a spared pid nor inside a spared pid's tree. */
export function orphanPidsFrom(procs: ProcView[] | …, root: string, spare: number[], self: number): number[];

export function orphanSessionPids(...same signature as today...) {   // Linux: readProcs + envOf → orphanPidsFrom
}

export function killOrphanSessions(
  root: string, spare: number[],
  opts: { platform?: NodeJS.Platform; listPs?: typeof listPsProcs; kill?: (pid: number, sig: NodeJS.Signals) => void; warn?: (msg: string) => void } = {},
): ReturnType-as-today | Promise<…>;
```

**(builder: confirm)** the exact present signatures of `orphanSessionPids` and `killOrphanSessions` (orphans.ts:48-100). Adapt `ProcView` to how `orphanSessionPids` reads procs and env today. For example, if it already takes a proc list plus an env lookup, inject the macOS lookup and skip the split. The invariant is that both platforms run **one** rule function.

macOS path (`platform === "darwin"`):
1. `const list = await listPs(PS_SWEEP_ARGS, { withUid: true })`.
2. If `!list.ok`, or **`process.pid` is missing from the list** (sanity check: a list that does not contain ourselves is not trusted), or **any entry has no uid**: call `warn("Leftover session sweep skipped: the process list could not be read (<why>)")` once, end nothing, and return the same "nothing done" value the Linux path returns when it cannot read `/proc` **(builder: confirm; if Linux returns `[]`/0, use that, not `null`, since `null` means "platform not supported" to callers)**.
3. Build `ProcView[]` from the list (`envFile = pid => byPid.get(pid)?.env.AOM_SHIFT_ENV_FILE`) and call `orphanPidsFrom` with the same `root`, `spare` and `self` the Linux path uses.
4. Prefix test on the data root: use the same normalisation as Linux (`path.resolve(root) + path.sep`). Also accept `fs.realpathSync(root) + path.sep`, because macOS reports `/private/var/...` for `/var/...` roots. This stays inside our own root, so the set does not get wider.
5. SIGKILL each proven pid with the **same kill helper and the same log line as Linux**, ignoring `ESRCH`.

Other platforms (win32, freebsd…) keep returning `null` as today.

Async: on Linux `killOrphanSessions` is likely synchronous today. On macOS the `ps` call is async (`execFile`). **Do not** use `execFileSync` in the runner start path. Either make `killOrphanSessions` return a `Promise` on every platform and `await` it at both call sites in `Runner.start` (runner.ts ~2702 `killOrphans`, ~2713), keeping their arguments (`liveBenchmarkLeases(paths).pids`) unchanged, or keep the Linux branch synchronous and add `killOrphanSessionsAsync` for darwin. The first option is preferred, provided every caller (the two call sites, start-failure.test.ts, proc-tree.test.ts, sandbox-leftovers.test.ts, gate-fixes-2-rework1.test.ts, benchmark-lease.test.ts) still passes with an `await` added and **no expectation changed**. If any test asserts a synchronous return, take the second option. Note: the ps call is bounded by its 3 s timeout, so start is delayed by at most 3 s on a Mac.

**Exactly one warning per start.** `Runner.start` reaches the sweep twice. Hold a per-start latch in the runner: `let sweepWarned = false` set at the top of `start()`, and pass `warn: m => { if (!sweepWarned) { sweepWarned = true; this.log.warn(m) } }` to both calls. **(builder: confirm)** whether `startCodeWork` / `onWelcomeSecurity` re-enter `start()` or call `killOrphans` directly. Either way the latch must cover one start.

### 5.3 Session priority probe: three states, retry on "no answer"

Put this in the module GWP-743 created for the probe. If it lives inline in process-session.ts, extract it into **`apps/runner/src/adapters/session-priority.ts`**.

```ts
export type ProbeOutcome =
  | { kind: "ok" }
  | { kind: "unsupported"; why: string }
  | { kind: "no-answer"; why: string };

/** Pure: classifies the probe's exec result/error. */
export function classifyProbe(res: { error?: any; exitCode?: number; stdout?: string }, nice: number): ProbeOutcome;
//  no-answer   : timed out (execa err.timedOut, or child_process err.killed/err.signal with no numeric code),
//                spawn EAGAIN/EMFILE/ENFILE/ENOMEM
//  unsupported : ENOENT/EACCES on nice, numeric non-zero exit, or (if GWP-743's probe prints the niceness)
//                niceness not raised
//  ok          : otherwise

export class SessionPriority {
  constructor(o: {
    nice: number; enabled: boolean;                 // from config (GWP-743)
    probe: () => Promise<ProbeOutcome>;             // injected; real one = exec nice with the existing 2 s timeout
    warn: (m: string) => void; info?: (m: string) => void;
    retryMs?: number;                               // default 30_000
    setTimer?: (fn: () => void, ms: number) => { unref?(): void };  // injected in tests
  });
  state: "unknown" | "on" | "off";                  // "off" also when !enabled
  /** Runs one probe unless one is in flight or state is settled. Never throws. */
  ensure(): Promise<void>;
  /** Sync, for spawnSession: ["nice","-n",String(nice)] when "on", [] otherwise.
   *  When "unknown", also starts ensure() in the background (no await). */
  argvPrefix(): string[];
}
```

State machine:

| Probe outcome | New state | Log | Next |
|---|---|---|---|
| ok | `on` (final) | info once if it follows a timeout ("session priority is on") | no more probes |
| unsupported | `off` (final, lifetime) | **one** warn, same text as GWP-743 today | no more probes |
| no-answer | stays `unknown` | **one** warn per runner lifetime ("priority probe got no answer within 2 s; will retry"); later no-answers are silent (debug at most) | one retry timer (`retryMs`, unref'd) **and** a re-probe on the next `argvPrefix()` call. At most one probe in flight. |

- Runner start calls `ensure()` once (where GWP-743 runs the probe today), as fire-and-forget or awaited, exactly as GWP-743 does now.
- `spawnSession` calls `argvPrefix()`. While `unknown`, the session is spawned **without** the prefix and a re-probe starts. So "retried at the latest when the next session is spawned", and a later `ok` turns priority on "for following sessions" (AC4). Spawn is never blocked (constraint: no longer than the probe timeout; here it is zero). If A2 is wrong and spawnSession is async, it may instead `await` the in-flight probe, bounded by the 2 s timeout, and use the result for this very session. Either form satisfies AC4. Prefer the non-blocking one unless spawnSession already awaits something before exec.
- Linux autogroup keeper (GWP-743): apply it only when the state is `on` at spawn, as today with "enabled".
- The `unsupported` path and its warning text stay exactly as GWP-743 has them (AC5, requirement 4).

### 5.4 Docs

- apps/runner/README.md (or RUNNER.md, wherever GWP-743 documented `sessionPriority`): two sentences. On macOS the start-up sweep now also runs (ps -E). A probe that gets no answer is retried, and only a real refusal switches priority off.
- orphans.ts header comment: replace "Linux only" with "Linux (/proc) and macOS (ps -E); other platforms: no sweep".
- **Mac checklist**: find it with `grep -ril "mac checklist" docs apps/runner` **(builder: confirm location)** and add two items:
  1. Start a runner on a Mac, start a shift with a long-running child (for example `sleep 3600` started from the session), `kill -9` the runner, start it again. The leftover session processes are gone. A process of another user and one of a second runner with another data root are untouched.
  2. Start the runner under heavy load (for example `yes > /dev/null` × cores, stopped afterwards). If the start-up probe times out, a later session still runs at nice 10 (`ps -o pid,nice,command`).

## 6. Options considered

| Option | Verdict |
|---|---|
| A. Shared rule core, platform picks the source (Linux `/proc`, macOS `ps -E` via the one parser) | **Chosen.** Same rules by construction, Linux untouched, testable with fake lists. |
| B. Separate macOS rule function | Rejected. Two copies of the safety rules drift apart, and the card asks for the same checks. |
| C. macOS via `lsof`/`pgrep -U` + per-pid `ps -E -p` | Rejected. More processes spawned, races between calls, and a second parser. |
| D. Probe: on timeout keep "off" but retry on a timer only | Rejected. Sessions spawned before the timer stay un-niced, and the AC asks for a retry at the next session at the latest. |
| E. Probe: while unknown, apply `nice` optimistically | Rejected. A platform that really refuses (busybox `nice` exits on `setpriority` failure) would make session start fail. Being conservative matches "the session still starts". |
| F. Probe: spawnSession awaits a fresh probe each time while unknown | Allowed fallback if spawnSession is already async (A2). Bounded by the 2 s timeout. |

## 7. Acceptance criteria to design and tests

New tests (fake process list, fake kill, fake probe, injected platform; no real `kill`, `ps` or `nice`):

**apps/runner/test/orphans-macos.test.ts.** Fixture: `ps` text in the `pid=,ppid=,uid=,%cpu=,command=` layout, root `/Users/u/.aom-runner`, self pid 500 (ppid 400, ppid 1).

| # | Case | Expect | AC |
|---|---|---|---|
| M1 | own leftover: uid = mine, `… AOM_SHIFT_ID=s1 AOM_SHIFT_ENV_FILE=/Users/u/.aom-runner/session-env/x.env`, its child too | both SIGKILLed | 1 |
| M2 | same env but uid of another user | kept | 2 |
| M3 | uid mine, env file under `/Users/u/.aom-runner-2/…` (another runner/home) and a prefix trap `/Users/u/.aom-runnerX/…` | kept | 2 |
| M4 | a spared pid (live benchmark lease) with our env file, and its child | kept | 2 |
| M5 | self and ancestor 400 carry our env file | kept | 2 |
| M6 | unrelated process, and one whose **arguments** contain `AOM_SHIFT_ENV_FILE=/elsewhere` | kept | 2 |
| M7 | env file path with a space in the root (`/Users/u v/.aom-runner/…`) | matched correctly | 1 |
| M8 | lister returns `{ok:false}`: ENOENT, exit 1, timeout, maxBuffer | kill never called, warn called once | 3 |
| M9 | output unparsable (garbage), output without self pid, a line without uid | kill never called, warn called once | 3 |
| M10 | Runner-level: both start call sites see a failing list | exactly one warning for that start | 3 |
| M11 | platform `linux` with the same injected deps | the macOS lister is **not** called; the Linux path (`readProcs`) is used | 7 |
| M12 | platform `win32` | returns `null`, nothing listed | 7 |

**apps/runner/test/ps-procs.test.ts** (or extend machine-load.test.ts *with new cases only*): `parsePsE` with and without uid, `psEnvValue` last-occurrence and spaces in values. Existing `parsePsE` expectations unchanged. Covers the "one parser" constraint.

**apps/runner/test/session-priority-probe.test.ts**

| # | Case | Expect | AC |
|---|---|---|---|
| P1 | first probe no-answer → `argvPrefix()` is `[]` and starts a re-probe → re-probe ok → next `argvPrefix()` is `["nice","-n","10"]` | state never `off` | 4 |
| P2 | timer retry: no-answer, fake timer fires, probe ok | `on` without any spawn | 4 |
| P3 | 5 no-answers across 5 `argvPrefix()` calls | warn called **once**; never more than one probe in flight | 6 |
| P4 | first probe `unsupported` | `off`, warn once, later `argvPrefix()` calls start no probe | 5 |
| P5 | no-answer then unsupported | `off`, exactly 2 warnings in total (one of each kind), no further probes | 5, 6 |
| P6 | `classifyProbe` table: timedOut, killed+SIGTERM, EAGAIN, EMFILE → no-answer; ENOENT, EACCES, exit 1, niceness unchanged → unsupported; exit 0 → ok | | 4, 5 |
| P7 | `enabled: false` | `off`, no probe, no warning | regression |

Regression (AC7, AC8): run unchanged gate-fixes-2-rework1, benchmark-lease, machine-load, repair-actions-598, shift-limit, start-failure, proc-tree, sandbox-leftovers, process-session-failure-text and GWP-743's own priority tests. Then type check, lint and the full apps/runner unit suite (`pnpm --filter @aom/runner …`, unit tests only).

AC mapping summary: AC1 → §5.1, §5.2 (M1, M7). AC2 → §5.2 rules via the shared core (M2–M6). AC3 → §5.2 step 2 and the runner latch (M8–M10). AC4 → §5.3 (P1, P2). AC5 → §5.3 (P4, P5). AC6 → §5.3 (P3). AC7 → the Linux source is unchanged (M11 and existing tests). AC8 → the test run plus the Mac checklist (§5.4).

## 8. Risks

- **Parsing the environment from `ps -E` is heuristic** (§4.1). The residual false positive needs a same-user process whose arguments contain `AOM_SHIFT_ENV_FILE=<this runner's root>/…` while its environment lacks that key. Accepted, and noted in the orphans.ts comment.
- **Start delay on macOS**: up to the 3 s ps timeout, once per start.
- **Async change of `killOrphanSessions`**: a missed `await` would let the sweep race the first shift. The sweep could then kill a fresh session whose env file is under our root. Both call sites run before shifts are admitted today **(builder: confirm ordering stays so)**. The new tests and a review of the call sites cover this.
- **Unknown exact GWP-743 shapes** (A1–A5). The design names the invariants, not the line edits. Re-check after GWP-743 merges.
- Out of scope: the GWP-743 per-shift macOS sweep (only its parser may be unified), Windows.
