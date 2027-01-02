# The runner protects a disk that is filling up: design

Repository GuildwiseHQ, target branch `development`. Areas: `apps/runner`, `packages/shared`, `apps/server`, `apps/web`.

## The question

On 2026-12-22 devbox fell to 3.5 GB free while 16 shifts ran (an open card takes about 1.1 GB), and nobody was warned.
The runner must:

1. warn the workstation owner once per low-disk episode, with what uses the space (card folders, agent folders, caches,
   Docker);
2. below a second, lower limit, start no new shift on that computer (running shifts go on), say so on the Workstations
   page, and start again by itself once there is room;
3. let the owner change both limits per computer; a failed reading never refuses a shift.

## Findings: what exists today

`apps/runner/src/health/disk.ts`:

- `freeBytes(path)`: `statfsSync` (`bavail * bsize`). The only disk reader in the runner.
- `diskProblem(dataDir, {free, tmpDir, minTmp, minData})`: `disk_full: ...` when the OS temp folder has less than 512 MB
  (`MIN_TMP_FREE_BYTES`) or the data folder less than 1 GB (`MIN_DATA_FREE_BYTES`). A folder that cannot be measured
  passes.
- `scratchCloneSpaceProblem(dir, repoBytes, {free, margin})`: refuses a DevOps conflict scratch clone that would not fit
  (repository plus the 1 GB margin).
- `FREE_DISK_FAIL_BYTES` (1 GB) and `FREE_DISK_WARN_BYTES` (10 GiB): the doctor's levels.

Callers:

- `ShiftSupervisor.handleStart` (`apps/runner/src/shifts/supervisor.ts` ~2141): `diskProblem(paths.root, ...)` for every
  kind except `devops`. It rejects with `worktree_failed`. The server answers that with a growing back-off
  (`rejectionBackoffEvents`) and, after 3 identical rejections, a `worktree_rejections` storm item per card. Test
  injection already exists: `deps.diskFree`, `deps.diskTmpDir`, `deps.diskLimits`.
- `ShiftSupervisor.handleStart` ~2281: `scratchCloneSpaceProblem` for DevOps conflict clones.
- Doctor: `apps/runner/src/doctor/probes.ts:149` (`freeBytes(paths.root)`) feeds `freeDiskCheck`
  (`apps/runner/src/doctor/checks/disk.ts`): `failed` < 1 GB, `needs_you` < 10 GiB. Settings > Computers already shows
  this check's text in the "Disk" row of `ComputerCard`.

So the runner has a 1 GB last-moment refusal, but no early warning, no hold before the disk is nearly full, nothing on the
Workstations page and nothing the owner can tune. The refusal also goes through the "broken workstation" route
(back-off, storm items per card), which is wrong for an expected, temporary condition.

Patterns to reuse:

- Per-workstation owner setting: `setShiftLimit` (`apps/server/src/commands/workstations.ts:398`), event
  `WorkstationShiftLimitSet` with projection `apps/server/src/projections/workstations.ts`, migration
  `2013_workstation_shift_limit.sql`, route `PUT /api/workstations/:id/shift-limit`
  (`apps/server/src/routes/workstations.ts:79`), runner command `shifts.limit` (`CommandPayloadSchemas`), `welcome.limits`,
  runner `applyShiftLimit` (`apps/runner/src/runner.ts:2224`) and the command handler (~6608).
- Dispatcher: `full(workstationId)` in `apps/server/src/dispatcher/dispatcher.ts:303` is checked at every claim site
  (lines 335, 368, 393, 496). A workstation that is "full" is simply not offered work, and the card stays queued.
- Workstation notices to their owner: `apps/server/src/commands/workstation-notices.ts` (`reconcile`, `agentOrgs`,
  `sendMails`, `keepOwnerClosed`). Used for "Claude login expired", "usage limit", "approvals page could not start",
  "broken clone". `reconcile` closes an open notice and opens a new one when its title or body change. The low-disk
  notice must therefore keep a fixed text for the whole episode (see below).
- Feature negotiation: `welcome.features` (server to runner) and `hello.capabilities` (runner to server), for example
  `SHIFT_LIMIT_CAPABILITY`, `DEVOPS_PARK_FEATURE`.
- Docker CLI: `DockerCli` / `defaultDockerCli` in `apps/runner/src/checks/post-merge-images.ts:34`, which already reads
  `docker info --format '{{.DockerRootDir}}'` with a timeout.
- Runner folders (`apps/runner/src/paths.ts`): `worktrees`, `reviews`, `integration` (card folders), `agents` (agent
  folders), `cache` (`sharedCacheRoot`: npm, pnpm store and the other package caches), `graph-cache`, `packs`, plus the
  Guildwise tool folder `toolchainsRoot()` (`apps/runner/src/toolchain/user-install.ts:46`, in the user's home, with the
  Playwright browsers).

## Options compared

### Where the stop limit is enforced

| Option | For | Against |
|---|---|---|
| A. Runner only: `handleStart` refuses below the limit | One place; works with any server | Every dispatch pass offers a shift that is refused; with `worktree_failed` the card gets back-off and storm items; with `busy` and an old server it loops |
| B. Server only: the dispatcher skips a workstation whose last report says "hold" | No refused shifts, the work stays queued, other cards keep their place | Depends on a report; a race between report and claim can still start one shift |
| **C. Both: the runner reports `hold`, the dispatcher treats the workstation as full, and `handleStart` refuses (no penalty) as the safety net** | No loop, no penalty, safe against races and old servers | A little more code |

Recommendation: **C**.

### Relation to the existing checks (R7)

| Option | For | Against |
|---|---|---|
| Merge `diskProblem` into the new stop limit | One rule | Loses the OS temp check (a different volume on many machines; `/tmp` killed P5-27); changes behaviour of existing tests |
| **Keep `diskProblem` and `scratchCloneSpaceProblem` unchanged as a lower hard floor; the new stop limit sits above it** | No regression; the floor still protects when the guard has no reading or limits are set very low | Two levels to explain (documented below) |

Recommendation: **keep both as the hard floor**. The doctor check also stays unchanged. It is a one-off readiness check
that also runs standalone (`guildwise-runner doctor`) without the server's limits. Its 1 GB "failed" equals the floor,
and its 10 GiB "needs you" stays advisory. Changing its thresholds would break `doctor-checks.test.ts` for no gain.

### Who decides the low-disk episode (Desk item lifecycle)

| Option | For | Against |
|---|---|---|
| Runner sends an episode id | Simple on the server | A runner restart mid-episode starts a new id: the owner gets a second item |
| Key `low_disk:<ws>` only | Simple | With `keepOwnerClosed`, an item the owner dismissed would block the item of the next episode; without it, a dismissed item comes back on every report |
| **Server keeps the episode start in `workstations.low_disk_since`; key `low_disk:<ws>:<since>`** | Survives runner restarts; dismissal holds for the episode only; a new episode gets a new key | One column |

Recommendation: **server-side episode**.

## Design

### 1. Defaults, margins and intervals

All values live in `apps/runner/src/health/disk.ts` next to the existing constants. The shared byte values go in
`packages/shared` so server and web can use them too, for example `packages/shared/src/protocol/runner.ts` near
`ShiftCapacity`, or a small `disk.ts` in shared.

| Name | Value | Why |
|---|---|---|
| `DEFAULT_DISK_WARN_BYTES` | 15 GiB | About 9 more open cards (at 1.1 GB each) before the stop limit; devbox would have been warned long before 3.5 GB |
| `DEFAULT_DISK_STOP_BYTES` | 5 GiB | Room for the running shifts to finish (builds, installs) and 4 GiB above the 1 GB floor |
| `DISK_WARN_MARGIN_BYTES` | 2 GiB | The warning clears at warn + 2 GiB (17 GiB by default): about 2 cards, so one card closing does not toggle it |
| `DISK_STOP_MARGIN_BYTES` | 1 GiB | Starts resume at stop + 1 GiB (6 GiB): one closed card worktree frees about that much |
| `DISK_READ_INTERVAL_MS` | 60 000 | `statfs` costs microseconds; one minute gives a prompt warning and recovery |
| `DISK_READ_TIMEOUT_MS` | 5 000 (periodic), 2 000 (before a start) | A hung network filesystem must not block the runner |
| `DISK_READING_MAX_AGE_MS` | 5 min | How long the last good reading stands in for a failed one |
| `DISK_STATUS_REFRESH_MS` | 5 min | The status is re-sent at least this often (fresh free-space number on the Workstations page) |
| `DISK_BREAKDOWN_TIMEOUT_MS` | 120 000 | Hard bound on `du` and Docker together |
| `DISK_BREAKDOWN_MIN_INTERVAL_MS` | 30 min | Breakdown is re-measured at most this often while low; never while the disk is fine |

Limits that can be set: in whole or half GB, `1 <= stop < warn <= 10000`. The stop limit cannot go below the 1 GB floor.

Precedence (as for the shift limit): the owner's workstation setting, else the runner's `config.json` (`diskWarnGb`,
`diskStopGb`, both optional in `RunnerConfigSchema`, read through `freshConfig()` so an edit applies without a restart),
else the defaults. A null field means "not chosen". Each limit is resolved on its own. If the resolved pair is invalid
(stop >= warn, for example from a hand-edited config.json), the runner logs it once and uses the defaults for both.

### 2. Volume watched (R1)

- The guard watches **the volume that holds the runner root** (`paths.root`: card folders, agent folders, runner
  caches). That is where every new shift writes.
- The OS temp folder stays covered by the existing `diskProblem` floor (512 MB). It is not part of the new limits.
- **Docker**: `docker info --format '{{.DockerRootDir}}'`, then `statSync(dockerRoot).dev === statSync(paths.root).dev`.
  - Same device: Docker's usage counts in the breakdown like any other category.
  - Different device, or Docker Desktop (darwin/win32, where the root is inside its VM disk image), or `stat` refused:
    Docker is still listed, marked `elsewhere: true` ("on another drive"). It is not part of "what fills this drive",
    and the guard does not watch that other volume.
  - Watching a separate Docker volume is out of scope. Suggest it as a backlog item.
- The tool folder (`toolchainsRoot()`) is outside the root. It is measured in the same `du` call and counted under caches
  only when it is on the same device.

### 3. Runner: reading, levels and breakdown (`apps/runner/src/health/disk.ts`, new `apps/runner/src/health/disk-guard.ts`)

**`disk.ts` (extend; still the only reader):**

```ts
/** Async free-space reading with a time limit (a hung network filesystem must not block the runner). */
export async function readFreeBytes(path: string, opts: { timeoutMs?: number; statfs?: (p: string) => Promise<{ bavail: number | bigint; bsize: number | bigint; blocks: ... }> } = {}): Promise<{ free: number; total: number }>
// fs.promises.statfs raced against a timer; throws on error/timeout.

export type DiskLevel = 'ok' | 'warning' | 'stop';
export interface DiskLimits { warnBytes: number; stopBytes: number }

/** Pure, with hysteresis. */
export function nextDiskLevel(prev: DiskLevel, free: number, l: DiskLimits): DiskLevel {
  if (free < l.stopBytes) return 'stop';
  if (prev === 'stop' && free < l.stopBytes + DISK_STOP_MARGIN_BYTES) return 'stop';
  if (free < l.warnBytes) return 'warning';
  if (prev !== 'ok' && free < l.warnBytes + DISK_WARN_MARGIN_BYTES) return 'warning';
  return 'ok';
}

export function validateDiskLimits(warnBytes: number, stopBytes: number): string | null  // shared message text
export function parseDockerSize(s: string): number | null  // docker's "1.23GB", "512MB", "0B" (SI, 1000-based)
```

`freeBytes`, `diskProblem` and `scratchCloneSpaceProblem` stay byte-for-byte the same.

**Breakdown** (`measureDiskUsage(root, deps)` in `disk.ts`; deps injectable: `exec`, `docker: DockerCli`, `toolRoot`):

- **One** `du -kx -d 1 <root> [<toolRoot>]` (GNU and BSD both accept `-k -x -d 1`), spawned with `nice -n 10` when
  available, killed at the time limit. A single call counts the hard links the pnpm store shares across worktrees only
  once. `du` exits 1 on unreadable folders but still prints sizes, so parse stdout whatever the exit code.
- Map the first-level children of the root:
  - **card folders**: `worktrees`, `reviews`, `integration`, `worktree-builds`;
  - **agent folders**: `agents`;
  - **caches**: `cache`, `graph-cache`, `packs`, and `toolRoot` if on the same device;
  - **other runner data**: everything else (logs, vaults, ...).
- Docker: `docker system df --format '{{json .}}'` (20 s timeout). Sum `Size` of Images, Containers, Local Volumes and
  Build Cache with `parseDockerSize`.
- Result: `{ state: 'complete' | 'partial' | 'failed', items: [{category, bytes, elsewhere?}] sorted largest first, note? }`.
  - `partial`: some part failed. Examples: "Docker is not installed", "Docker did not answer", "du timed out after 120 s".
  - `failed`: nothing could be measured. Example: Windows has no `du` ("What uses the space cannot be measured on this
    system"), unless Docker answered.
  - Never throws.

**`DiskGuard` (`health/disk-guard.ts`), the stateful part:**

```ts
interface DiskGuardDeps {
  root: string;
  limits(): DiskLimits & { source: 'workstation_setting' | 'runner_config' | 'default' };
  read?(path: string, timeoutMs: number): Promise<{ free: number; total: number }>;   // default readFreeBytes
  measure?(): Promise<DiskBreakdown>;                                                  // default measureDiskUsage
  now?(): number;
  log: Logger;
  onStatus(s: DiskStatusPayload): void;    // Runner sends `disk.status` (only when the server has the feature)
}
class DiskGuard {
  tick(): Promise<void>;                     // periodic: read, update level, maybe start a breakdown, report on change
  startHold(): Promise<string | null>;       // before a start: fresh read (2 s); null = may start
  status(): DiskStatusPayload;
  limitsChanged(): void;                     // re-evaluate at once (new limits), report
}
```

Rules:

- **Level** is updated on every good reading with `nextDiskLevel`.
- **Failed reading (R6)**: the last good reading counts while it is at most 5 min old. After that the level is `unknown`
  and `hold` is false. The failure is logged at warn level once per failure streak, and the next status carries
  `readingError`.
- **Before a start**, `startHold()` does a fresh reading (2 s timeout).
  - On failure it falls back to the last good reading if recent, otherwise it returns null (start allowed) and logs.
  - It returns a hold text only when the level is `stop`:
    `disk_low: <root> has 3.5 GB free, under the stop limit of 5.0 GB. Running shifts go on; new shifts start again by
    themselves once 6.0 GB is free.`
- **Breakdown** runs only when the level leaves `ok` (episode start), and then again every 30 min while not `ok`. At most
  one runs at a time. While it runs, the status carries `breakdown.state: 'pending'`.
- **Status report**: sent on a level change, on a `hold` change, when a breakdown finishes, on `limitsChanged`, after
  `welcome`, and at least every 5 min.

### 4. Runner: start gate (`apps/runner/src/shifts/supervisor.ts`, `apps/runner/src/runner.ts`)

New dep on the supervisor: `diskHold?: () => Promise<string | null>` (the runner passes `() => guard.startHold()`).
Insert it in `handleStart` **after** the redelivery check and **before** the CEO/slot block (line ~1438), because the slot
check and the `active.set` that follows must stay synchronous:

```ts
if (this.active.has(msg.shiftId)) return; // redelivery
if (!resume && !opts.recheckOnly && msg.kind !== 'devops' && takesShiftSlot(msg.kind) && this.deps.diskHold) {
  const hold = await this.deps.diskHold().catch(() => null);   // a failing guard never refuses (R6)
  if (this.active.has(msg.shiftId)) return;                     // redelivered while we read
  if (hold) {
    this.log.warn(`shift ${msg.shiftId} not started: ${hold}`);
    this.reject(msg.shiftId, this.deps.diskHoldReason?.() ?? 'busy', hold);
    return;
  }
}
```

- **Exempt**:
  - resumed shifts (`resume` set: they were already running before a restart);
  - DevOps shifts (they free the space, as in the existing check);
  - chat and CEO turns (outside the shift limit, `takesShiftSlot` false; they write almost nothing).
  - Running shifts are never touched.
- **Reason**: `busy` when the server announced `DISK_GUARD_FEATURE` (no penalty, no back-off). With an older server the
  reason is `worktree_failed`, so that server's existing back-off applies instead of a tight re-offer loop.
  `diskHoldReason` returns that choice.
- The existing `diskProblem` floor and the scratch-clone check stay where they are.

`runner.ts`:

- Construct the guard after `this.supervisor` with `limits` resolved from:
  - `this.diskLimitsSetting`, which comes from `welcome.diskLimits` and the `disk.limits` command;
  - otherwise `freshConfig().diskWarnGb/diskStopGb`;
  - otherwise the defaults.
- Start `setInterval(() => void guard.tick(), DISK_READ_INTERVAL_MS)` next to the other runner timers (around the rescan
  timer ~2584) and clear it on stop. Run one `tick()` at start.
- On `welcome`:
  - store `features.includes(DISK_GUARD_FEATURE)`;
  - apply `welcome.diskLimits` (absent from an older server: keep config/defaults);
  - call `guard.limitsChanged()` (which sends the status if the feature is present).
- Command handler: `disk.limits` next to `shifts.limit` (~6608): parse, store in memory, `guard.limitsChanged()`, answer
  ok. Values that do not pass `validateDiskLimits` are refused with the message. No persisted file is needed: no shift
  arrives before `welcome`, and `welcome` carries the setting.
- Announce `DISK_GUARD_CAPABILITY` in `hello.capabilities` (~3407, next to `SHIFT_LIMIT_CAPABILITY`).
- Optional: add `disk` to `status.json` in `writeStatus` for the local `guildwise-runner status`.

### 5. Protocol (`packages/shared/src/protocol/runner.ts`)

```ts
export const DISK_GUARD_FEATURE = 'disk-guard:1';      // server: accepts disk.status, sends diskLimits
export const DISK_GUARD_CAPABILITY = 'disk-guard:1';   // runner: applies disk limits, sends disk.status
export const DiskUsageCategorySchema = z.enum(['card_folders', 'agent_folders', 'caches', 'docker', 'other_runner_data']);
export const DiskBreakdownSchema = z.object({
  state: z.enum(['pending', 'complete', 'partial', 'failed']),
  measuredAt: z.iso.datetime().optional(),
  items: z.array(z.object({ category: DiskUsageCategorySchema, bytes: z.number().int().nonnegative(), elsewhere: z.boolean().optional() })).max(10),
  note: z.string().max(300).optional(),
});
export const DiskLimitsWireSchema = z.object({
  warnBytes: z.number().int().positive().nullable(),   // null: not chosen by the owner
  stopBytes: z.number().int().positive().nullable(),
});
export const DiskStatusSchema = msg('disk.status', {
  level: z.enum(['ok', 'warning', 'stop', 'unknown']),
  hold: z.boolean(),
  path: z.string().max(1000),
  freeBytes: z.number().int().nonnegative().nullable(),
  totalBytes: z.number().int().nonnegative().nullable(),
  measuredAt: z.iso.datetime().nullable(),
  readingError: z.string().max(300).optional(),
  warnBytes: z.number().int().positive(),
  stopBytes: z.number().int().positive(),
  warnClearBytes: z.number().int().positive(),    // warn + margin
  resumeBytes: z.number().int().positive(),       // stop + margin
  limitSource: z.enum(['workstation_setting', 'runner_config', 'default']),
  breakdown: DiskBreakdownSchema.optional(),
});
```

- Add `disk.status` to the runner-to-server union and the schema list (~3358).
- Add `diskLimits: DiskLimitsWireSchema.optional()` to `WelcomeSchema`.
- Add a `'disk.limits'` command name (`RunnerCommandNameSchema`) with payload `DiskLimitsWireSchema`.
- All additions are optional or behind the feature and capability, so old runners and old servers keep working.

### 6. Server (`apps/server`)

- **Migration** `30xx_workstation_disk_limits.sql`:
  - `ALTER TABLE workstations ADD COLUMN disk_warn_gb double precision CHECK (disk_warn_gb IS NULL OR disk_warn_gb > 0),
    ADD COLUMN disk_stop_gb double precision CHECK (disk_stop_gb IS NULL OR disk_stop_gb >= 1),
    ADD COLUMN low_disk_since timestamptz;`
  - Use the next free number at build time.
- **Event** `WorkstationDiskLimitsSet { workstationId, warnGb: number|null, stopGb: number|null, changedBy }` in
  `packages/shared/src/events/workstation.ts`, projected in `apps/server/src/projections/workstations.ts` like
  `WorkstationShiftLimitSet`.
- **Command** `setDiskLimits(ctx, user, id, {warnGb, stopGb})` in `commands/workstations.ts`, next to `setShiftLimit`:
  - Owner only (same `ws.user_id !== user.id → notFound` rule).
  - Validate the effective pair (the chosen value or the default for each) with the shared `validateDiskLimits`. Refuse
    with a 400 and a plain message, for example:
    - "The stop limit (20 GB) must be lower than the warning limit (15 GB)."
    - "Limits must be numbers of at least 1 GB."
  - Round to 0.5 GB.
  - Append the event.
  - If the runner has `DISK_GUARD_CAPABILITY`: drop stale `disk.limits` commands, enqueue `disk.limits` with bytes, and
    `deliverPending`.
- **Route** `PUT /api/workstations/:id/disk-limits` with `SetDiskLimitsRequestSchema`
  (`{ warnGb: number|null, stopGb: number|null }`, zod: finite numbers or null) in `routes/workstations.ts`. A non-numeric
  value fails zod with a clear message.
- **Welcome** (`handlers.ts` ~1474): add `DISK_GUARD_FEATURE` to `features`, and `diskLimits` from the row (GB to bytes;
  null stays null).
- **`disk.status` handler** (`handlers.ts`, new `case 'disk.status'`):
  - `conn.disk = { ...msg, receivedAt: now }` (in memory, new field on `RunnerConn`).
  - If `hold` went from true to false, call `ctx.services.dispatcher.trigger()` so waiting cards start at once.
  - Then `await syncLowDiskNotice(ctx, { id, userId }, msg)`.
- **Dispatcher**: in `full()` (`dispatcher.ts:303`) return true when `conn.disk?.hold === true`. Every claim site already
  calls `full()`. DevOps dispatch is unaffected, matching the runner's exemption. No report (older runner, offline):
  `conn.disk` undefined, not held.
- **Rejection text**: in `commands/shifts.ts` (~1996), a `busy` whose `detail` starts with `disk_low:` gets the card
  message "Waiting: workstation <name> is low on disk space (<detail without the prefix>). The card is back in the
  queue." `busy` already has no back-off and no storm item.
- **Desk notice** `syncLowDiskNotice` in `commands/workstation-notices.ts`:
  - `level` is `unknown`: nothing changes. Unknown is not recovery.
  - `level` is `ok`:
    1. If `low_disk_since` is set, call `reconcile(..., DESK_SUBKIND.workstationLowDisk, 'low_disk:<ws>:', [])`, which
       closes the open item with "Fixed: this no longer needs attention.".
    2. Set `low_disk_since = NULL`.
  - `level` is `warning` or `stop`:
    1. `UPDATE workstations SET low_disk_since=$now WHERE id=$1 AND low_disk_since IS NULL RETURNING low_disk_since`
       (one winner per episode).
    2. If the breakdown is still `pending` and `low_disk_since` is less than 5 min old, wait for the next report.
    3. Raise once per episode, using `reconcile` with key `low_disk:<ws>:<since ISO>`, `keepOwnerClosed: [key]` and
       `orgIds: [first of (await agentOrgs(tx, ws.id)).sort()]`. That is one org, so the owner gets **exactly one** item.
    4. Raise only when no item with that key exists yet (open or owner-closed). Never reconcile again with a new body
       during the episode, because `reconcile` would replace the item.
    5. Mail the owner once on creation (`sendMails`, as the Claude-login notice does).
- **Subkind**: `workstationLowDisk: 'workstation_low_disk'` in `DESK_SUBKIND` (`packages/shared/src/testing/index.ts`), with
  a `notice` row in `DESK_SUBKIND_LEVEL` (`packages/shared/src/desk/levels.ts`): closing it does nothing else.
- **Text** (`lowDiskText(name, status)`, exported for tests):
  - Title: `Low disk space on <name>: <free> free`.
  - Body: `<name> has 12.4 GB free on the drive that holds the runner's data (<path>); the warning limit is 15 GB. Below
    5 GB it starts no new shifts (running shifts go on) until 6 GB is free again. What uses the most: card folders
    18.2 GB, Docker 12.0 GB, caches 6.1 GB, agent folders 2.3 GB, other runner data 0.4 GB. Free space by removing card
    folders of finished cards, pruning Docker or clearing caches; the runner deletes nothing itself. This notice closes
    by itself once 17 GB is free.`
  - Breakdown `partial`: add "Not measured: <note>." Breakdown `failed`: replace the list with "What uses the space could
    not be measured (<note>)."
  - Docker `elsewhere`: "Docker 40 GB (on another drive)".
  - `data`: `{ freeBytes, warnBytes, stopBytes, breakdown }` for the Desk block.
- **DTOs**:
  - `WorkstationDto.disk` (`packages/shared/src/api/workstations.ts`, built in `queries/misc.ts` from the live conn):
    `{ state: 'ok' | 'warning' | 'paused' | 'unknown', freeBytes, warnBytes, stopBytes, resumeBytes, measuredAt,
    readingFailed }`, with `.default({ state: 'unknown', ... })`. Offline or no report: `unknown`.
  - `HealthComputer.diskLimits` (`packages/shared/src/api/health.ts`, built in `queries/org-health.ts`):
    `{ warnGb: number|null, stopGb: number|null, defaultWarnGb: 15, defaultStopGb: 5, supported: boolean|null }`.

### 7. Web (`apps/web`)

- `pages/Workstations.tsx` `WorkstationCard`, near "Shifts running" (~525):
  - `w.disk.state === 'paused'`: a warning banner `data-testid="workstation-disk-paused"`: "Not starting new shifts: low
    disk space. 3.5 GB free, stop limit 5 GB. Running shifts go on; shifts start again by themselves at 6 GB."
  - `warning`: a quiet line `data-testid="workstation-disk-warning"` with free space and the warning limit.
  - `ok` / `unknown`: nothing. Unknown is never shown as low.
- `pages/settings/SettingsComputers.tsx` `ComputerCard`: under the existing "Disk" row, for `c.mine` only, a small
  `DiskLimits` editor (`data-testid="computer-disk-limits"`):
  - two number inputs in GB (placeholders are the defaults), Save, and "Use defaults" (both null);
  - client-side validation shows the same messages as the server (shared `validateDiskLimits`), and the server's 400
    message is shown on refusal;
  - `supported === false`: "Update the runner on this computer to use disk limits."
  - Mutation `useSetDiskLimits(id)` in `api/queries/workstations.ts` (like `useSetShiftLimit`) invalidates the health
    and workstation queries.
- `pages/Desk.tsx`: optional `LowDiskBlock` for `subkind === DESK_SUBKIND.workstationLowDisk` that lists
  `data.breakdown.items` as a small table. The body already carries the same text, so the generic alert rendering is
  enough if time is short.

### 8. Docs

Add a "Disk space" section to `docs/RUNNER.md` covering: defaults (15 / 5 GB), margins (2 / 1 GB), what is held and what
is exempt, where to change the limits, the `config.json` keys `diskWarnGb` / `diskStopGb`, and the 1 GB / 512 MB hard
floor that stays. Add a line in the user guide for Settings > Computers.

## How each acceptance criterion maps to the design (and its test)

| Acceptance criterion | Design | Test |
|---|---|---|
| Below warning, above stop: reported; exactly one owner Desk item with workstation, free, limit, breakdown largest first | Guard level `warning` → `disk.status` → `syncLowDiskNotice` (one org, key per episode) | runner `disk-guard.test.ts` (fake reader: level `warning`, hold false, breakdown sorted); server test: one `DeskItemCreated`, addressee = owner, body has name/free/limit/categories in order |
| No second item while open; recover above warn + margin, drop again → new item | `low_disk_since` episode; `ok` closes and clears; new drop → new key | server test: 3 reports → 1 item; `ok` → resolved; warning again → 2nd item with a new key; owner-dismissed item not raised again in the same episode |
| Below stop: no new shift; running ones continue; queued work not failed | `full()` skips held workstation; `handleStart` refuses with `busy` (no back-off); running shifts untouched; resumed shifts exempt | supervisor test (fake `diskHold`): new card shift rejected `busy` + `disk_low:`, an active shift keeps running, a resumed shift and a DevOps shift start; server dispatcher test: held workstation gets no claim, card stays `queued`; shifts test: `busy`+`disk_low:` adds no back-off |
| Workstations page shows the pause with free and stop limit; disappears when lifted | `WorkstationDto.disk` from `conn.disk` | web test on `WorkstationCard` for `paused`, `warning`, `ok`, `unknown` |
| Back above stop + margin: starts again by itself (both limits' way back tested) | `nextDiskLevel` hysteresis; `hold` false → `dispatcher.trigger()` | runner: stop → free = stop + margin → `startHold()` null, status hold false; warning → warn + margin → `ok`; server: hold true→false triggers the dispatcher |
| Oscillation does not flap | margins in `nextDiskLevel` | runner table test: free stepping just above/below each limit inside the margin keeps the level; one status per real change |
| Documented defaults; per-workstation; applied without restart; invalid rejected | constants + docs; `setDiskLimits` + `disk.limits` command; `validateDiskLimits` | server command test (owner only, stop ≥ warn / negative / non-numeric rejected with message, command enqueued); runner test: `disk.limits` changes the level at once; web test: validation messages |
| Failed reading never refuses a shift | `startHold` → null on error/timeout without a recent good reading; last good reading used when recent; logged | runner: reader throws → `startHold()` null + warn logged; reader throws after a recent `stop` reading → hold kept; timeout path with fake timer; supervisor: `diskHold` that rejects → shift starts |
| Failed breakdown still produces the item with a note | `measureDiskUsage` never throws; `partial` / `failed` with note; server raises after the breakdown is no longer pending (or after 5 min) | runner: fake `du` fails / Docker absent → `partial` with note; server: item body says the breakdown is incomplete |
| Existing tests still pass | `freeBytes`, `diskProblem`, `scratchCloneSpaceProblem`, doctor check unchanged | run `doctor-checks.test.ts`, `shift-limit.test.ts`, the supervisor tests, `devops-request-folders` tests |

Unit tests use injected fakes only: a fake `read` function, a fake `exec` for `du`, and a fake `DockerCli`. No real disk
filling. The disk guard has no new E2E spec. The tester may add one later (Workstations page banner with a mocked
status).

## Risks and traps

- **Race in `handleStart`**: the slot check and `active.set` must stay synchronous. Put the awaited disk gate before them
  and re-check `active.has` after the await.
- **Resumed shifts** also go through `handleStart` after a runner restart. They must never be held (`resume` set).
- **Older server**: it does not know `disk.status`. Send it only when `welcome.features` has `DISK_GUARD_FEATURE`, and
  refuse with `worktree_failed` instead of `busy` so that server backs off.
- **Older runner**: no `disk.status`, so `conn.disk` is undefined: state `unknown`, never held, never warned. Settings shows
  "update the runner".
- **`reconcile` replaces items whose text changed.** Never call it with a new body during an episode. Raise once, close
  once.
- **Multiple orgs**: `reconcile` raises one item per org. Pass exactly one org (sorted first of `agentOrgs`) to meet
  "exactly one item". With no agent org, nothing is raised; log it.
- **`du` cost**: big worktree trees (node_modules). Bound it with `nice`, a 120 s kill and a 30 min minimum interval, run
  only while low, one at a time, off the shift-start path. One `du` call so pnpm hard links are counted once.
- **Platforms**: `fs.promises.statfs` exists on Node 18.15+ on all three platforms. Windows has no `du`, so the breakdown is
  `failed` with a note while the warning and hold still work. On Docker Desktop the root is in the VM, so it is marked
  `elsewhere`.
- **Nothing is deleted automatically.** The text only suggests what the owner can clean.
- **Merge overlaps**: GWP-537 and GWP-541 also edit `supervisor.ts` and `runner.ts` start paths. Keep the gate a small,
  self-contained block.

## Recommendation

Build option C. Hold new starts on both sides: the runner reports `hold`, the dispatcher skips the workstation, and the
runner refuses without penalty as the safety net. Use one reader in `health/disk.ts` with a stateful `DiskGuard`
(hysteresis 2 GiB / 1 GiB) and defaults of 15 GiB / 5 GiB. Store the per-workstation limits with the shift-limit pattern
(event, column, command, `welcome`). Keep the server-side low-disk episode in `low_disk_since` with one owner Desk notice
per episode. Keep the existing 1 GB / 512 MB checks and the doctor check unchanged as the hard floor.
