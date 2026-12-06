# GWP-123: Test environments tear themselves down when their purpose is served and free their ports

Type: bug. Scope: lifecycle and teardown of run and test environments only. Per-environment ports, the port variables
and the queue for apps with a fixed port belong to GWP-124, which comes after this card and builds on its teardown and
port check.

## 1. The question

Why did environments keep the app's ports (server 4600, web 5173) long after anyone needed them? What has to change so
that every environment is torn down as soon as its purpose is served, so that teardown really kills the whole process
tree and frees the ports, and so that the owner can see what is running and how long it has left?

## 2. Findings (from the code at `dbea0943`)

### 2.1 Why the manual try kept the ports for 8 hours

- `startRun` (`apps/server/src/commands/runs.ts:617-619`) sets `expires_at = now + settings.ttlHours` (the default is
  `DEFAULT_RUN_TTL_HOURS = 8`, `packages/shared/src/runs/plan.ts:264`). "Test these steps" (`testRunPlan`,
  `apps/server/src/commands/run-plans.ts:369`) is an ordinary `startRun` with `testPlan`, so the Environments page's try
  got the same 8 hours. Nothing ends it when it has answered its question ("do the steps work?"). `expireRuns`
  (`runs.ts:1340`) only stops it at `expires_at`. The runner's safety net (`manager.ts:2305`) only acts 10 minutes after
  that.
- No notion of idle exists. Extend (`runs.ts:830`) adds another `ttlHours`. The UI says "It stops by itself later"
  (`RunTestPanel.tsx:150-160`).
- Closing the panel does nothing. `RunTestPanel` keeps the env id only in React state.

### 2.2 Card test environments: what is already covered and what is missing

| Trigger | Today |
|---|---|
| Verdict (handoff at an `environment: 'project'` stage) | `applyShiftReport` calls `endTestEnvironmentIn` (`shifts.ts:1010`, `test-environments.ts:669`). Stops with `verdict`, or keeps it `keepOnFailureMin` after a failure. **Covered.** |
| Card done or cancelled, or moved to a stage without an environment (sent back, owner move) | `sweepTestEnvironments` (`test-environments.ts:637`) runs on every dispatcher pass. **Covered**, but the reason recorded is `verdict`, which is wrong. |
| Tester shift ends without a verdict (crash, timeout, stopped, question asked) | **Not covered.** `applyShiftEnded` (`shifts.ts:1830`) releases the claim and does not touch the env. The env lives until the 4 h `TEST_ENV_TTL_MS`. |
| Env failed to become ready ("The DevOps engineer finished without making the environment ready") | `expireRuns` sends `run.stop` with reason `failed` (`runs.ts:1372-1379`). The runner tears down. **Covered on paper.** Whether processes survive depends on 2.3. |
| Idle timeout while a tester works | `expireRuns` stops a card env at its 4 h `expires_at` **even when a tester shift is active**, and the runner's TTL net does the same. This breaks the constraint "never stop an env a test is still using". |

### 2.3 Runner teardown: three real defects

1. **`stopGroup` waits for the leader only** (`apps/runner/src/runs/proc.ts:70-80`). It sends SIGTERM to the group,
   waits until the *leader* pid is gone, sends SIGKILL to the group and waits 2 s for the *leader* again. It never checks
   that the group is empty. A `pnpm dev` leader that exits on SIGTERM while its `vite` child is still shutting down
   counts as "stopped", and the env is reported `stopped` while vite still holds 5173. The final SIGKILL to the group
   usually reaches vite, but nothing waits for it to die, and nothing checks the port.
2. **`signalGroup` can signal a process outside the group** (`proc.ts:51-64`). When `kill(-pid)` fails (ESRCH: the group
   is gone) it falls back to `process.kill(pid)`. `stopService`'s else branch (`manager.ts:2027-2028`) calls
   `signalGroup(pid, 'SIGKILL')` exactly when `sameProcess` says the pid is *not* ours any more, and `stopGroup` does the
   same for "stragglers of an exited leader" (`proc.ts:71-73`). If the pid has been reused, an unrelated process is
   SIGKILLed. The same happens if the reused pid leads a new process group (`kill(-pid)` then hits a foreign group). This
   breaks the AC "no process outside the environment's own process group is ever signalled".
3. **No port check after stop.** `isPortFree` (`apps/runner/src/runs/ports.ts:5`) is used only by the allocator. It also
   tests only `127.0.0.1` and `0.0.0.0`. Vite and Node 18+ bind `localhost`, which often resolves to `::1`, so a vite
   holding `[::1]:5173` looks free to today's `isPortFree`. The after-stop check has to test IPv6 as well.

What is fine: services are spawned `detached: true` (setsid, `manager.ts:1848`), so each service is the leader of its own
group. bwrap runs with `--unshare-pid` and without `--new-session` (`sandbox.ts:121`), so everything inside the sandbox
stays in the outer group, and the PID namespace dies with its init. `systemd-run --scope` keeps the pid (`sandbox.ts:186`).
Steps are killed with `signalGroup(child.pid)` on a live child handle (safe).

Out of reach of a process-group stop: a grandchild that calls `setsid` itself, and Docker containers (the daemon owns
them; `stopCmd` such as `docker compose down` handles those). The port check catches both and names the holder instead of
claiming "stopped".

### 2.4 Protocol facts that shape the design

- `RunEndReasonSchema` (`packages/shared/src/runs/types.ts:88`) is a closed enum used in `run.stop` (server to runner) and
  in `run.status` (runner to server). An old runner that receives a new reason fails `RunStopPayloadSchema`. An old
  server that receives a new reason fails `RunStatusSchema.safeParse` and **drops the whole status**. New reasons must
  therefore not cross the wire.
- `run_environments.stop_reason` is `text` with no CHECK (`migrations/1900_run_environments.sql`), so new values need no
  constraint change.
- `applyRunStatus` writes `stop_reason` from the runner's `endReason` at the terminal report (`runs.ts:1136,1148`).

## 3. Options compared

### 3.1 Where the detailed stop reason lives

- **A. Extend `RunEndReason` on the wire.** This needs a capability handshake both ways (old runners and old servers drop
  messages). It is risky and touches the protocol for pure bookkeeping.
- **B (recommended). Server-side `stop_cause` column.** `requestStopIn` records the detailed cause. The runner still
  gets one of today's four reasons (mapped, see 4.2). The DTO shows `stopCause ?? stopReason`. Runner-initiated ends (TTL
  net, crash, keeps exiting) have no cause and fall back to the runner's reason. No protocol change.

### 3.2 What "idle" means for a manual environment

- **A. A fixed short TTL (30 min from start).** Simple, but not "idle": an owner who is using the app gets cut off.
- **B. Traffic on the service ports** (`/proc/net/tcp`). Precise, but Linux-only, health probes count as traffic, and it
  is a lot of code.
- **C (recommended). A sliding idle deadline.** `expires_at` becomes the idle deadline: `now + idleMinutes` at start,
  healthy, restart and Extend. A visible panel of the environment sends a light *touch* every 5 minutes while the tab is
  visible. A touch never moves the deadline past `created_at + ttlHours` (today's 8 h becomes a ceiling, not the normal
  expiry). An env nobody looks at stops 30 minutes after its last touch.

### 3.3 The try's "verdict"

The "Test these steps" env exists to answer "do the steps start the app?". Its verdict is *healthy* (the steps worked) or
*failed*.

- **A. Stop at the verdict, always.** This meets the AC literally, but the "Open it" link the panel shows today dies at
  once.
- **B (recommended). Stop at the verdict by default, with an opt-in "Keep it running so I can open it" checkbox on the
  panel.** A kept try follows the manual rules (idle timeout, panel close). The default path is exactly the AC.

### 3.4 "Failed to stop" state

- **A. A new `RunEnvState` value.** It touches the enum on the wire (same compatibility problem as 3.1), the DB CHECK, and
  every state list and label.
- **B (recommended).** The runner reports `state: 'failed'` with today's `endReason` and an error text, plus a new
  **optional** `stopProblem` field (an old server strips unknown keys, and the error text still names the port). The
  server stores `stop_problem jsonb`. The DTO exposes `stopProblem`. The UI shows **Could not stop** (never "Stopped")
  with the port and holder, and a **Stop again** button. When a later check finds the ports free, the env moves to
  `stopped`.

## 4. Design

### 4.1 Runner (`apps/runner/src/runs/`)

**`proc.ts`**

- `groupMembers(pgid, reader = realGroupReader): number[]`. Linux: scan `/proc/[0-9]*/stat` and pick field 5 (`pgrp`)
  equal to `pgid`. Reuse the parse in `adapters/proc-tree.ts` (`ProcReader`) and extend its `stat` to return `pgrp`.
  macOS: `ps -A -o pid=,pgid=`. The reader is injectable so tests can fake it.
- `signalGroup(pgid, sig)`: **group only**. `process.kill(-pgid, sig)`. Return false on ESRCH or EPERM. **Remove the
  `process.kill(pid)` fallback.**
- `ownGroup(pgid, startTime): Promise<boolean>`. The group is still ours when (a) the leader is alive and `sameProcess`
  matches, or (b) the leader is gone but the group still has members. The kernel never hands out a pid that is still in
  use as a pgid, so a leaderless group with members cannot be a recycled one. A group whose member with `pid === pgid`
  has a different start time is foreign: never signal it.
- `stopGroup(pgid, startTime, graceMs): Promise<{ survivors: number[] }>`:
  1. If `!ownGroup`, return `{ survivors: [] }` without signalling.
  2. SIGTERM to the group, then poll `groupMembers` every 100 ms until it is empty or `graceMs` has passed.
  3. SIGKILL to the group (only if `ownGroup` still holds), then poll up to 3 s until empty.
  4. Return the members that remain.

  The wait is for **the group to be empty**, not for the leader.

**`ports.ts`**

- `isPortFree` also tests `::1` and `::`. Treat `EADDRNOTAVAIL` and `EAFNOSUPPORT` on an IPv6 host as "free for that
  family" (machines without IPv6). The test only binds and closes; it never connects to or kills anything.
- New `portHolder(port): Promise<{ pid?: number; command?: string } | null>` (read-only). Linux: find the LISTEN inode in
  `/proc/net/tcp` and `/proc/net/tcp6`, then the `/proc/*/fd` link `socket:[inode]`, then `comm`. macOS, or when that
  fails: `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fpc` with a 3 s timeout. If neither works, return null (the holder is
  "unknown").
- New `checkPortsFree(ports, { attempts: 5, delayMs: 500, isFree, holder })`. It retries briefly because a socket close
  can lag the process exit, and returns `[{ port, pid?, command? }]` for the ports still held.

**`manager.ts`**

- `stopService`: replace both `stopGroup(pid, …)` and the `signalGroup(pid, 'SIGKILL')` straggler branch with
  `stopGroup(pid, svc.startTime ?? null, grace)`. The straggler case is covered by `ownGroup` (b). Keep `stopCmd` first.
  Record survivors on the service (`svc.lastError = 'n processes did not stop'`).
- `teardown(env)` returns `{ held: PortHeld[] }`. After every service is stopped, it runs `checkPortsFree` over **the
  ports this env's services were given** (`env.services[].ports[].port`), and only those. It never looks at other
  ports.
- `doStop` and `finish`: when `held` is empty, keep today's path (`stopped` or `failed` with the reason). When `held` is
  not empty: `env.state = 'failed'`, `env.error = 'could not stop: port 5173 is still held by node (pid 1234)'`,
  `env.stopProblem = { ports: held, checkedAt }`, and report it. `finish(…, 'failed', …)` after a failed start already
  calls `teardown`. Make it use the same check, so a failed-to-become-ready env also proves its ports free.
- Idempotence: `stop()` already dedupes through `this.stopping`. Add: `stop()` on a non-live env **with**
  `stopProblem` re-runs teardown and the check (this is "Stop again"), and a non-live env without `stopProblem` keeps
  returning early. `finish()`'s early return stays.
- `tick()`: for envs with `stopProblem`, re-check the held ports every 30 s. When they are free, clear `stopProblem`,
  set `state: 'stopped'` and report. Never signal anything from the tick.
- `heldPorts()` also counts the ports of envs with `stopProblem`, so the allocator does not hand them out.
- `startEnv`: before the cap check, wait up to `stopGraceMs + 5 s` for envs that are `stopping` here
  (`Promise.race([Promise.all(this.stopping.values()), sleep(...)])`), so a sweep-before-start (4.2) actually frees the
  slot.
- `RunStatus` reporting (`report()`): include `stopProblem` when it is set.
- `state.ts`: `EnvState.stopProblem?: { ports: Array<{port:number; pid?:number; command?:string}>; checkedAt: number }`.
- Bump `RUNNER_VERSION` (`apps/runner/src/version.ts`).

### 4.2 Shared (`packages/shared/src/runs/`)

- `types.ts`:
  - `RUN_STOP_CAUSES = ['verdict','card_left_test','shift_ended','not_ready','idle','panel_closed','stopped_by_owner','swept','ttl','failed'] as const`
    plus `RunStopCause`. This is server bookkeeping and never goes on the wire to the runner.
  - `runEndReasonFor(cause): RunEndReason`, the mapping for `run.stop`. It keeps the runner's "keep worktrees" rule
    (manual and reason not `failed`) and today's behaviour:
    `verdict→verdict`, `card_left_test→verdict`, `shift_ended→stopped`, `not_ready→failed`, `idle→ttl`,
    `panel_closed→stopped`, `stopped_by_owner→stopped`, `swept→ttl`, `ttl→ttl`, `failed→failed`.
  - `RunStopProblemSchema = z.object({ ports: z.array(z.object({ port, pid: optional, command: optional max 200 })).max(50), checkedAt })`.
  - `RunStatusSchema.stopProblem: RunStopProblemSchema.optional()`.
  - `RunEnvironmentDtoSchema` adds:
    - `origin: z.enum(['branch','try','try_keep']).nullable().default(null)`
    - `stopCause: z.string().nullable().default(null)`
    - `stopProblem: RunStopProblemSchema.nullable().default(null)`
    - `inUse: z.boolean().default(false)` (a card env whose tester shift is active)
    - `idleMinutes: z.number().int().nullable().default(null)`
    - `canTouch: z.boolean().default(false)`
  - `stopCauseText(cause, reason)`: plain words for the UI and the thread ("stopped at the verdict", "the card left
    Test", "the tester's shift ended without a verdict", "it did not become ready", "nobody used it for 30 min", "its
    panel was closed", "stopped by <name>", "stopped before a new environment started", "could not stop: port 5173 held
    by node (pid 1234)").
- `plan.ts` `RunSettingsSchema`: add
  `idleMinutes: z.number().int().min(5).max(480).default(DEFAULT_RUN_IDLE_MINUTES /* 30 */)`. Reword the `ttlHours` doc
  comment to "the longest a manual environment runs (touches never go past it; Extend can)".
- `TestRunPlanRequestSchema` (`packages/shared/src/setup/api.ts:138`): `keep: z.boolean().optional()`.

### 4.3 Server (`apps/server/src/`)

**Migration** `apps/server/migrations/30xx_run_env_lifecycle.sql` (next free number after 3036):

```sql
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS stop_cause text;
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS stop_problem jsonb;
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS origin text;          -- 'branch' | 'try' | 'try_keep' (manual only)
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS touched_at timestamptz;
```

`run_environments` is operational data, not a projection, so this is replay-safe. The events stay as they are, plus an
optional field (below).

**`commands/runs.ts`**

- `requestStopIn(ctx, tx, r, by, cause: RunStopCause)`:
  - `UPDATE … SET stop_cause = COALESCE(stop_cause, $cause)`. The first cause wins, so it is idempotent when two
    triggers fire.
  - Return early if `stop_requested_at` is already set and the env is not `failed` with a `stop_problem`.
  - Enqueue `run.stop` with `reason: runEndReasonFor(cause)`.
  - Add `cause` to the `RunEnvironmentStopRequested` payload (an optional new field, additive).
  - Update every caller: `stopRun→stopped_by_owner`, `expireRuns ttl→idle` for manual and `ttl` for test,
    not-ready→`not_ready`, `testDeployPass` commit mismatch→`swept`, `runProblemEvents`→`not_ready`,
    `applyRunReplayFailed`→`not_ready`.
- `startRun`:
  - `expires_at = now + idleMinutes`, not `ttlHours`. `origin = opts.testPlan ? (opts.keep ? 'try_keep' : 'try') : 'branch'`.
    `touched_at = now`.
  - **Sweep before start** (4.3.1) at the top of the transaction, for the same `(workstation, project)`.
  - The cap and "already running" checks ignore rows with `stop_requested_at IS NOT NULL`.
- `restartRun`: `expires_at = now + idleMinutes`. Extend: unchanged (it adds `ttlHours`, the owner's explicit choice).
- New `touchRun(ctx, user, id)` (`POST /api/runs/:id/touch`):
  - Allowed for manual, live, not stopping, and when `mayManage`.
  - Ignore it if `touched_at > now - 60 s`.
  - `next = LEAST(now + idleMinutes, created_at + ttlHours)`. If `next > expires_at + 60 s`, update `expires_at` and
    `touched_at` and enqueue `run.extend { ttlAt: next }`.
  - Return the DTO.
- New `closeRunPanel(ctx, user, id)` (`POST /api/runs/:id/panel-closed`): if manual, live, `origin IN ('try','try_keep')`
  and `mayManage`, call `requestStopIn(…, 'panel_closed')`. Otherwise do nothing. It is idempotent.
- `applyRunStatus`:
  - When the terminal state is `failed` and `msg.stopProblem` is set, store `stop_problem` and keep `stop_reason` and
    `stop_cause`.
  - Accept a later `stopped` report for a row that is `failed` with a `stop_problem` (clear `stop_problem`, set
    `stopped`). That is the only change to "final means final".
  - The thread note and `RunEnvironmentEnded` use `stopCauseText`.
  - **Try verdict:** in the same transaction, when `origin = 'try'` and the state becomes `healthy`, set `verdict_at = now`
    and call `requestStopIn(…, 'verdict')`. A failed try is already stopped by the runner.
- `expireRuns`:
  - Manual rows past `expires_at`: cause `idle`.
  - **Test rows whose card has an active tester shift and no verdict** (`verdict_at IS NULL AND EXISTS (SELECT 1 FROM
    cards c WHERE c.id = e.card_id AND c.claim_id IS NOT NULL)`): do not stop. Instead set `expires_at = now + 4 h`
    (`TEST_ENV_TTL_MS`) and enqueue `run.extend`, so the runner's TTL safety net does not fire either.
  - Other test rows: cause `ttl`.
  - The not-ready branch: cause `not_ready` (the `last_error` text is unchanged).
- `toDto`:
  - `stopReason` stays as it is.
  - Add `stopCause`, `stopProblem`, `origin`, `idleMinutes` (from the project settings, manual only), `canTouch`
    (manual, live, `mayManage`) and `inUse` (test with a claimed card and `verdict_at` null). The ENV_SQL needs
    `c.claim_id`.
  - `canStop` is also true for `failed` with a `stop_problem` ("Stop again"). `stopRun` must allow that state.
  - `restartable`: accept `stop_cause IN ('stopped_by_owner','idle','panel_closed')` as well as today's reasons.

**4.3.1 Shared sweep helper** (`commands/runs.ts` or a new `commands/run-lifecycle.ts`):

`pastPurpose(tx, { workstationId?, projectId? }): Array<{ row, cause }>` returns live, not-stopping rows with:

- manual and `expires_at <= now`: `idle`
- test, and the card is done or cancelled, or its stage is not `environment: 'project'`: `card_left_test`
- test, `verdict_at IS NOT NULL` and `expires_at <= now`: `verdict` (the end of the keep-on-failure window)
- test, `verdict_at IS NULL`, the card is unclaimed, and a card shift of that card that started after `e.healthy_at` has
  ended: `shift_ended`
- `requested`, `preparing` or `starting` and not ready by today's rules: `not_ready`

`startRun` and `startTestRunIn` call it for `(ws, project)` and stop every row it returns with cause `swept`, recording
`last_error` for `not_ready`. `sweepTestEnvironments` and `expireRuns` call it with no filter and use the row's own cause.
This keeps one definition of "past its purpose". It must exclude the row being created.

**`commands/test-environments.ts`**

- `sweepTestEnvironments`: use the helper. The reason becomes `card_left_test` (not `verdict`), and add the `shift_ended`
  case. Lock the card `FOR UPDATE` and re-check `claim_id IS NULL` before the stop, so a claim that lands in the same
  moment wins.
- `endTestEnvironmentIn`: cause `verdict`. Unchanged otherwise.
- `startTestRunIn`: call the sweep before the cap check. The cap ignores rows with `stop_requested_at`.

**`commands/shifts.ts`**

- `applyShiftEnded`, the card-shift branch: when `card.claim_shift_id === s.id`, there is **no handoff**, and
  `stageEnvironmentOf(card) === 'project'`, stop `currentTestEnv(card)` with cause `shift_ended` in the same transaction
  and deliver to the workstation. A shift that asked a blocking question also has no handoff, so it is included: the env
  is rebuilt when the card is queued again (`provisionPass` starts a fresh one; the candidate query already holds the
  card until it is healthy). Shifts the server ends itself (lost lease, timeout) are caught by the sweep's
  `shift_ended` case on the next dispatcher pass.

**Routes** (`apps/server/src/routes/runs.ts`, next to stop): `POST /api/runs/:id/touch` and
`POST /api/runs/:id/panel-closed`, with the same auth and CSRF as stop. `testRunPlan` passes `req.keep` through to
`startRun` (`opts.keep`).

### 4.4 Web (`apps/web/src/`)

- `api/queries/runs.ts`: `useTouchRun`, `useClosePanelRun` (the close uses `fetch(..., { keepalive: true })` with the
  usual CSRF header so it survives page unload; `sendBeacon` cannot send the header).
- New hook `useRunKeepAlive(env)`: while `env.canTouch` is set and `document.visibilityState === 'visible'`, call touch
  on mount and every 5 min.
- `RunPanel.tsx`:
  - The title shows the purpose: "Test copy for GWP-77" (card), "Try of the run steps" (`origin` try or try_keep),
    otherwise "Manual". Keep `data-testid="run-kind"`.
  - Time left, keeping `data-testid="run-expiry"`:
    - manual: "Stops after 30 min without use, at 15:05 (in 23 min)"
    - test and `inUse`: "Kept while the tester works on it"
    - test with a verdict: "Kept for inspection until …"
  - Use `useRunKeepAlive`.
  - Stopped line: `stopCauseText(env.stopCause, env.stopReason)`.
  - New `stopProblem` block (`data-testid="run-stop-problem"`, role alert): "Could not stop: port 5173 is still held by
    node (pid 1234)", with **Stop again** (it reuses `useStopRun`).
- `RunTestPanel.tsx`:
  - A "Keep it running so I can open it" checkbox (`data-testid="run-test-keep"`) that sends `keep`.
  - Verdict path: when `e.stopCause === 'verdict' && e.healthyAt`, show "The steps worked: the app started and passed
    its health checks. It was stopped again to free its ports." (keep `data-testid="run-test-ok"`).
  - With keep: today's "Open it" callout plus the idle line and `useRunKeepAlive`.
  - On unmount and on `pagehide`, while the env is live and `origin` is try or try_keep, call panel-closed.
  - Remove "It stops by itself later".
  - The "already running" callout stays.
- `TestCopiesCard.tsx`: the "Right now" line uses purpose labels. The list uses `RunList` (it gets the new lines for
  free).
- `RunSettingsTechnical.tsx`: an "Idle timeout (minutes)" field next to the hours field, which is now labelled "Longest
  run (hours)".
- Card page and board: unchanged wiring (`RunList` with `cardId`). They get purpose, time left, Stop and Could-not-stop
  from `RunPanel`.

### 4.5 Docs

- `docs/design/run-and-integration-tests.md` §3.4: a new subsection "Teardown triggers and idle timeout". It covers the
  table of causes, the mapping to the runner's reasons, group-empty stop, the port check and Could not stop, and the
  sweep before start.
- `docs/USER-GUIDE.md:1432` and `apps/web/src/help/articles/board-and-cards.md:109`: replace "stops by itself after the
  project's time (8 hours by default)" with the idle timeout (30 min without use, at most the longest-run hours), the try
  stopping at its verdict (and the keep checkbox), closing the try panel stopping it, card copies stopping at the
  verdict, when the card leaves Test or when the tester's shift ends, and Could not stop.
- `CHANGELOG.md` entry.

## 5. Risks and traps

- **Never kill outside the group.** Every signal goes through `signalGroup(-pgid)` after `ownGroup`. The port check
  only reads (bind and close, `/proc`, `lsof`). A unit test must prove an unrelated process (its own session) survives
  a stop.
- **Old servers and old runners.** No new values in `RunEndReason` or `RunEnvState` on the wire. `stopProblem` is
  optional. An old server just sees `failed` with an error text.
- **Racing a claim.** The shift-ended sweep locks the card and re-checks `claim_id`. Stopping sets `stopping`, so the
  candidate query (healthy only) holds the card until `provisionPass` brings a fresh env.
- **TTL net.** For an in-use card env the server must send `run.extend`, or the runner's own net
  (`ttlAt + 10 min`) still stops it.
- **Panel close on navigation.** Closing applies only to try environments (`origin` try or try_keep). Branch runs and
  card copies are never stopped by closing a page.
- **The IPv6 bind test on hosts without IPv6** must not report every port as held (handle `EADDRNOTAVAIL` and
  `EAFNOSUPPORT`).
- **The macOS `ps` / `lsof` fallbacks** must time out (3 s) and degrade to "holder unknown".
- **GWP-124** builds on `teardown().held`, `checkPortsFree` and `pastPurpose`. Keep them exported and reusable.

## 6. Acceptance criteria → design

| AC | Where |
|---|---|
| Manual try stops after its verdict; ports free | `applyRunStatus` try verdict → `requestStopIn('verdict')`; runner `teardown` + `checkPortsFree`. |
| Idle manual env stops after 30 min; page shows time left | `idleMinutes`, sliding `expires_at`, `touchRun`, `expireRuns` cause `idle`; `RunPanel` expiry line. |
| Closing the manual env's panel stops it | `RunTestPanel` unmount/pagehide → `closeRunPanel` → `panel_closed`. |
| Card env stops when the card leaves Test without a verdict | `pastPurpose` `card_left_test` in `sweepTestEnvironments`. |
| Card env stops when its tester shift ends without a verdict | `applyShiftEnded` hook and the sweep `shift_ended` case. |
| Not-ready env leaves no process; ports free | `expireRuns`/`runProblemEvents` `not_ready` → runner `finish`/`teardown` with group-empty `stopGroup` + port check. |
| Teardown kills pnpm/vite children | `stopGroup` waits until `groupMembers(pgid)` is empty, SIGKILL to the group. |
| Stopped only after the port check, else failed-to-stop naming the port | `teardown().held` → `stopProblem`; `stop_problem` column; Could not stop UI. |
| Start first stops envs past their purpose or idle timeout | `pastPurpose` called in `startRun` and `startTestRunIn` with cause `swept`; runner `startEnv` waits for `stopping`. |
| Environments page and card list running envs with purpose, time left and Stop | `RunPanel` title, expiry line and Stop; `TestCopiesCard`; card `RunList`. |
| No process outside the group is signalled | `signalGroup` group-only, `ownGroup` check; unit test with an outsider process. |
| Docs | §4.5. |

## 7. Tests for the builder (unit; the E2E specs are the tester's)

- Runner `apps/runner/test/run-teardown.test.ts` (new):
  - `stopGroup` on a real group: a shell spawns a child that spawns a long-running `node -e` listener; all are gone
    afterwards.
  - An unrelated `setsid` process started by the test survives.
  - A leader that exits on SIGTERM while a child ignores it: the child is SIGKILLed, and the call returns only once the
    group is empty.
  - `ownGroup` refuses a recycled leader (a faked reader).
  - `checkPortsFree` with a fake `isFree` and holder reports `{port, pid, command}`.
  - The manager with a held port reports `failed` + `stopProblem` (never `stopped`), "Stop again" re-checks, and the
    tick flips it to `stopped` when the port frees.
  - `isPortFree` sees a listener on `::1`.
- Server (`apps/server/test/run-lifecycle.test.ts`, new, using the fake clock): each cause stops and records
  `stop_cause`:
  - verdict
  - card done, cancelled, sent back, or owner move
  - shift ended without a handoff (both through `applyShiftEnded` and through the sweep)
  - not ready
  - idle at 30 min (a touch moves it, capped at `ttlHours`)
  - panel closed (try only; a branch run is ignored)
  - swept before `startRun` and before `startTestRunIn`
  - a claimed card's env is extended, not stopped, at its TTL
  - two triggers in one pass give one `run.stop`, and the first cause is kept
  - try healthy → verdict stop; `try_keep` healthy → no stop
  - a `failed` status with a `stop_problem`, followed by a later `stopped` report
- Web (`apps/web/src/test/run-steps.test.tsx`, `runs-ui.test.tsx`):
  - the try verdict text, the keep checkbox, panel-closed on unmount
  - the RunPanel purpose label, idle line, "kept while the tester works", the Could not stop block with Stop again
  - update the existing `run-test-ok` "Open it" assertion to the keep path

The E2E specs (tester): try → verdict → stopped and ports free; card moved out of Test → stopped; not-ready env → no
process left. No existing E2E spec needs a change (the `run-kind`, `run-expiry` and `run-test-ok` test ids are kept).
