# Maintenance permission (4/4): run the review benchmark with the main sign-in, and restore a tool folder, under the grant

This is the design for the last of four cards (GWP-423, GWP-424, GWP-425, GWP-426). The card adds two maintenance
actions. Both run in the runner process for a DevOps shift, and only while the maintenance permission from GWP-423
("the grant") is on for the shift's organization on this computer:

- **A. Review benchmark with the main sign-in** (kind `review.benchmark.main_signin`).
- **B. Tool-folder restore** (kind `tool.folder.restore`).

Design sources:
- `docs/design/v2/GW2-07-INVOLVEMENT-LEVELS.md`: section 12 follow-up 5 ("bounded by the computer's ceiling and never
  covers deletion, secrets or live systems"), section 10 risk 3 (the local trust boundary), and rule G6 (saying no
  never needs a confirmation).
- The GWP-423 design (`docs/investigations/GWP-423-2-0-maintenance-permission-1-4-the-per-computer-gr.md`, now landed)
  and its CEO-confirmed wording (ledger 833f0fff).

GW2-07 has no board and no words for these two actions. Everything below either follows those sources or is a
decision from section 3. The CEO confirmed those decisions on the card (ledger 4fbb3dc6).

**Revision after GWP-423 landed (assumption review, section 8):** assumptions A1 to A4 and A6 hold against the landed
code. A5 holds only in part. The trigger is there, but `reportSafetyState` returns early when the server is not
connected or does not announce `SAFETY_STATE_FEATURE`, so it cannot carry the D5 stop. D5 now hooks the approvals
2-second tick directly (4.2 "Stop on switch-off", 5, 8). Section 4.1 also now names the landed send path for the log
entries.

## 1. The questions

1. How can a DevOps shift run `review-benchmark run` with this computer's data dir, the main Claude sign-in, an enforced
   sandbox and no `CI` set, with no owner session, and without the shift ever seeing the credential? On 2026-12-19
   (GWP-319), the owner's devbox session had to do it (ledger 7e401d93).
2. What does "restore a tool folder it changed" mean, given that the runner today keeps only a **hash** of a tool folder
   (and a manifest of digests), not its content?
3. How do both actions check the grant, get refused exactly as today when it is off, get logged in both DevOps logs,
   and stay inside "this computer, this organization"?

## 2. Findings (code read on the working branch)

### 2.1 The benchmark
- `apps/runner/src/cli.ts` registers the hidden `review-benchmark run|compare` subcommand. It works **only from source**:
  `review/benchmark/load.ts` refuses in a runner release ("only available from a source checkout"), and tsup stubs
  `source-entry.ts`. So the benchmark always runs **the repository's code at some commit**, never the installed runner.
- `review/benchmark/cli.ts` `reviewBenchmarkRun` refuses in four cases: `CI` is set, `--model` is missing,
  `--samples` is outside 1..20, or `--yes` is missing when not on a TTY. After the plan it calls `deps.runtime()`. It
  refuses unless every adapter's `sandboxState` is `enforced` and `accountGate('main')` is `ok`. So the harness already
  enforces the sandbox and the main sign-in. This card must not weaken or bypass those checks.
- `review/benchmark/runtime.ts` `realBenchmarkRuntime(paths)` reads the main credential **inside the benchmark
  process**, from the runner's secrets store (`ClaudeCredentialStore(claudeFile(paths.secrets))`,
  `resolveClaudeCredential`). It builds the adapters on the real data dir, and the reviewer sandbox masks the data dir.
  So nobody needs to pass the credential in. The process only has to run as the runner user, with `--data-dir` or
  `--pairing` pointing at the right data dir.
- Nested bubblewrap fails (ledger 7a8305a7), and the harness spawns the reviewer in bwrap. So the benchmark's parent
  process must run **unboxed** as the runner user. No DevOps box mode can do that today, which is why 2026-12-19 needed
  the owner.
- Output (GWP-315/319): `--out <dir>` gets `result.json`, `report.md` and `samples/...`. The staged cases live in
  `<dataDir>/benchmarks/review/<16 hex>/staged.json`, plus `host.git` and `clone` per case, and an agent cannot read
  them.
- Dependencies: the worktree needs `node_modules`. `toolchain/prepare-worktree.ts` `prepareWorktree` already installs a
  card worktree's dependencies offline, in the run-step sandbox, from the shared store. That is the existing install
  path that needs no network.

### 2.2 How a DevOps shift reaches runner-side actions
- `aom` verbs are IPC RPCs, handled in `shifts/supervisor.ts` `handlerFor().rpc`. A DevOps shift starts in **box** mode
  (`devopsMode === 'box'`). In the box, only the verbs in `INSIDE_BOX_RPC` (`devops/requests.ts`) are answered. Every
  other verb gets `boxRefusal(method)`. Outside the box, an unknown verb falls through to `this.deps.rpc` (the server).
- Some runner-executed verbs already run their own checks: `fetch.pinned`, `devops.install`, `git.push|fetch`
  (`devopsGit`, which refuses clones inside `devops-grant-folders.json` folders), `test.services.up`, `recipe.save` and
  `deploy.probe`. Those are the patterns to copy.
- `devops/audit.ts` `recordDevopsAudit` appends to `<data dir>/logs/devops-audit.jsonl` and sends `devops.audit`
  through `this.deps.transport.send`. The guard hook makes those entries, so they are not trusted. Since GWP-423 it
  also **drops every entry of kind `maintenance` or with an `orgId`**, so a session cannot forge one. This card's entries
  are made by the runner itself. They must never go through `recordDevopsAudit`: they are written to the same file and
  sent through the same transport by the runner directly (4.1).
- The runner has no message that comments on a card when no shift is live.

### 2.3 Tool folders
- `box/tool-box.ts` `guardRoots(home, tcRoot)` returns two sets of roots:
  - **Whole** roots: the Guildwise tool folder `tcRoot` (its hash leaves out `<tcRoot>/devops`), and each DevOps
    subroot `<tcRoot>/devops/<tool>/<version>`.
  - **Legacy** roots: the user's own `~/.dotnet`, `~/.nvm`, `~/.cargo` and the others in `LEGACY_TOOL_ROOTS`, with
    bin pins that are not recursive.
- `TreePins` (`tree-pins.json`, sealed in the policy dir) records a hash for each whole root, and a manifest
  (`tree-pin-manifest/<sha(root)>.json`) that maps each relative path to `d <mode>`, `f <mode> <sha256>` or
  `l <target>`. It records only after one of three things: the runner's own install, the one-time adoption, or the
  owner's yes (`toolchain trust`).
  - A root whose hash no longer matches is `changed`, and its bins stay off every unboxed PATH.
  - That is the 2026-12-18 symptom: "the 'guildwise' toolchain is listed as unavailable (a tool folder changed outside
    Guildwise's own installs)" (ledger ba783e18). Today only the owner can fix it, by trusting the new content.
- **No content is kept anywhere.** A manifest holds digests, not bytes. So a restore needs a copy of the content taken
  *before* the change, and nothing in the code takes one today.
- A DevOps action changes tool folders only in an **approved run outside the box**:
  - With `toolchainWrite` (Linux, "download tools" on), it may create new `<tcRoot>/devops/<tool>/<version>` folders.
    Pinned subroots are read-only, and anything else in `tcRoot` is `toolchain_fixed`.
  - Through write-grant folders (`--write`, `allowedPaths`) under the ceiling roots. `PATH_GRANT_DENY_REL` keeps
    `.nvm`, `.bun`, `.deno`, `.volta`, `.pyenv` and `.local/share` (and so `tcRoot`) closed. But `~/.dotnet`,
    `~/.rustup`, `~/.sdkman`, `~/go` (except `go/bin`) and `~/.cargo` (except `.cargo/bin`) can be opened when they
    lie under a ceiling root.
  - The box itself (inner) and the tool box write no tool folder that a DevOps action owns. The tool box holds the
    runner's own installs, and the runner pins those again itself.
- Two things tell whether an outside run is active: `addToolchainWriter`/`withNoToolchainWriter`
  (`<policyDir>/toolchain-writer.lock`), and the runner's `outsideState()`.

## 3. Decisions (the design was silent; the CEO confirmed all of them on 2026-12-20, ledger 4fbb3dc6)

| # | Decision | Why |
| --- | --- | --- |
| D1 | **The benchmark runs only a commit that is on the project's working branch**: an ancestor of, or equal to, the runner's freshly fetched `origin/<workingBranch>`. It runs in a detached worktree the runner makes. A card-branch commit is refused. | The process runs unboxed as the runner user and can read the secrets store. Running an unmerged card branch would let any builder put code next to the main sign-in. Working-branch code has passed review and merge. This keeps GW2-07's "never covers secrets" true. **CEO note:** the GWP-319 case, where the benchmark was fixed on a card branch, is the accepted exception. A benchmark fix is merged first and then run under the grant, or the owner runs it in their own session. The acceptance does not cover unmerged code. The DevOps note and the card note at start say so (4.6). |
| D2 | **A restore point is recorded only when an approved outside DevOps run starts while the grant is on** for that run's organization, and only for the tool folders that run can write. A restore goes back only to such a point. | AC 4 ("only folders changed by a DevOps action under the grant, with a recorded prior state"). With the grant off nothing new happens, and no copy is taken. |
| D3 | **Restore points copy content**, deduplicated by digest, with a size cap: 2 GiB per point by default (runner config `maintenanceRestoreMaxBytes`). Over the cap there is no point, the log says so, and a later restore of that folder is refused with plain words that name the cap (4.3). When a run ends, points whose folder did not change are dropped. | Without bytes there is nothing to restore. The cap keeps the data dir bounded. Dropping unchanged points keeps only the folders it changed. |
| D4 | **A restore never deletes the replaced content.** It moves it aside into `<dataDir>/maintenance/restore/replaced/<id>/`, or keeps it beside the folder as `.<name>.replaced-<id>` when the data dir is on another filesystem. The log names the place. | Section 12/5: the permission never covers deletion. The content DevOps made stays for the owner to inspect or remove. |
| D5 | **Switching the grant off stops a running benchmark at once**: SIGTERM to the process group, then SIGKILL after 10 s. The log says "stopped: the maintenance permission was switched off". The approvals 2-second tick sees the switch (4.2), whether or not the server is connected. A restore in progress finishes its swap or its rollback, because that takes seconds and stopping half way would leave a broken folder. | The confirmed words promise "It stops at once." The requirement is that no new action starts after the switch-off. |
| D6 | **One benchmark at a time per computer.** The start returns at once, and the run is not tied to the shift. | A full run is 63 calls of up to 10 minutes each, which is longer than a shift. |

## 4. Design

### 4.1 Shared: one dispatch point, grant first (`apps/runner/src/maintenance/`, new folder)

```ts
// maintenance/rpc.ts
import type { MaintenanceKind } from '../policy/maintenance.ts';
export const MAINTENANCE_RPC = {
  benchmarkStart: 'maintenance.benchmark.start',
  benchmarkStatus: 'maintenance.benchmark.status',
  restoreList: 'maintenance.restore.list',
  restore: 'maintenance.restore',
} as const;
export const KIND_OF: Record<string, MaintenanceKind> = {
  [MAINTENANCE_RPC.benchmarkStart]: 'review.benchmark.main_signin',
  [MAINTENANCE_RPC.benchmarkStatus]: 'review.benchmark.main_signin',
  [MAINTENANCE_RPC.restoreList]: 'tool.folder.restore',
  [MAINTENANCE_RPC.restore]: 'tool.folder.restore',
};
export const isMaintenanceRpc = (m: string) => Object.hasOwn(KIND_OF, m);
```

In `ShiftSupervisor.handlerFor().rpc`, add this **as the first branch, before the read-only-scan and box checks**:

```ts
if (isMaintenanceRpc(req.method)
    && s.msg.kind === 'devops' && s.msg.agent.isDevops === true
    && this.deps.authority.maintenanceAllowed?.(s.msg.orgId, KIND_OF[req.method]) === true)
  return this.deps.maintenance.handle(s, req.method, req.params);   // runner-side, logs every outcome
// otherwise: fall through unchanged -> box: boxRefusal(method); outside: forwarded to the server, exactly as today
```

- **Grant off (or not a DevOps shift, or another organization): nothing intercepts.** The verb takes exactly today's
  path: today's `boxRefusal` text in the box, and today's server answer outside it. There is no new message and no new
  log line. This covers AC 5 and requirement 3. The verbs are **not** added to `INSIDE_BOX_RPC`, so the box allowlist
  is unchanged.
- The landed `FileAuthority.maintenanceAllowed(orgId, kind)` calls `policy/maintenance.ts` `maintenanceAllowed(store,
  orgId, kind)`, which reads the sealed policy again on every call. The grant is checked again at each of these points,
  so a switch-off is seen by the next action:
  - the benchmark start
  - every status call
  - the restore
  - the recording of restore points
  - the approvals tick (D5)
- If you need the reason for a refusal (logged when the grant is on but another check fails), `maintenanceRefusal` is
  exported beside it.
- Organization scope: `s.msg.orgId` is the shift's organization. Every lookup below (project, clone, restore point) is
  filtered by it. A point or a run of another organization is "not found", never shown.

**`aom` verbs** (`aom/aom-cli.ts`, new `maintenance` command; the runner checks everything again):

```
aom maintenance benchmark --model <id> [--model <id>]... [--samples <1-20>] [--cases <id,id>] [--project <KEY>] [--commit <sha>] [--dry-run]
aom maintenance benchmark-status <run id> [--wait <minutes, max 30>]
aom maintenance restore-points
aom maintenance restore --folder <full path> [--point <id>]
```

The usage lines go into the DevOps note (`DEVOPS_BOX_NOTE` and the outside note) **only when the grant is on for the
shift's organization at shift start**. They form a short section, "Maintenance permission on this computer" (words in
4.6). With the grant off, the note is byte-identical to today. The general `aom` help lists the verbs as "DevOps, with
the maintenance permission on".

**Logging (both logs, requirement 4, AC 6).** One helper, `maintenance/log.ts`:

```ts
export function logMaintenance(
  d: { logFile: string /* join(paths.logs, 'devops-audit.jsonl') */;
       send: (e: DevopsAuditEntry[]) => void;          // the runner's transport, never recordDevopsAudit
       features: () => ReadonlySet<string> },          // the runner's serverFeatures
  e: { shiftId: string; orgId: string; kind: MaintenanceKind; decision: 'allowed' | 'refused'; text: string }): void
```

- It writes one line to `<dataDir>/logs/devops-audit.jsonl` (mode 600) and validates the entry with
  `DevopsAuditEntrySchema`. The landed shape is `{ at, sessionRef: shiftId, kind: 'maintenance', orgId, decision,
  rule: <MaintenanceKind>, command: text }`, with `rule` at most 80 characters, `command` at most 2000 and `orgId` a
  required UUID.
- It sends only when `serverTakesMaintenance(features())` (`policy/maintenance-log.ts`). Without the feature, the local
  line is still written.
- In `runner.ts`, wire `send` to the shift transport (`transport.send('devops.audit', { entries })`) and `features` to
  `this.serverFeatures`. **Never route these entries through `recordDevopsAudit`**: since GWP-423 it drops every
  `maintenance` entry on purpose.
- The runner builds `text` from validated values only, never from agent free text. As a last guard, `text` passes
  `redactSecrets`.
- `applyDevopsAudit` on the server stores `org_id` only when this workstation serves that organization. So the entry
  appears in the workstation's log and in that organization's log, with no server change.

Log texts (plain words; "under the maintenance permission" marks them):
- start: `Review benchmark started under the maintenance permission: <repo> at <commit12>, model <m>, <samples> samples, <cases|all cases>, output <out path>`
- end: `Review benchmark finished under the maintenance permission: <repo> at <commit12>, model <m>, <samples> samples, output <out path>, result <completed | failed (exit N) | stopped: ... | timed out>; <k> files withheld`
- refused (grant on, another reason): `Review benchmark refused under the maintenance permission: <reason>`
- restore: `Tool folder put back under the maintenance permission: <folder>, from <before hash12> to <after hash12> (recorded <point at>), result <done | failed: reason>; the replaced content is in <path>`
- point: `Tool folder state recorded under the maintenance permission before a DevOps run: <folder> <hash12>`, or `... not recorded: <reason>`

### 4.2 A. Review benchmark with the main sign-in (`maintenance/benchmark.ts`)

**Start** (`maintenance.benchmark.start`) runs these steps in order. Every refusal is logged as `refused` with its
reason.
1. **Validate the params:**
   - `model`: 1 to 3 ids, each matching `^[A-Za-z0-9._:/@-]{1,100}$`.
   - `samples`: an integer from 1 to 20 (default 3).
   - `cases`: `^[a-z0-9][a-z0-9-]{0,40}(,[a-z0-9][a-z0-9-]{0,40}){0,49}$`.
   - `dryRun`: a boolean.
   - `commit`: 7 to 40 hex characters, or absent (meaning the working-branch tip).
   - `project`: a key. The default is the request card's `devops.card.project.key`.
2. **One run at a time:** refuse while a job is live ("a review benchmark is already running: <id>").
3. **A repository of this organization:** resolve the project among the projects the runner serves **for
   `s.msg.orgId`** (the same registry `findRepo` uses for env.ensure), and take its registered clone in the runner's
   code folder. Refuse when the clone is inside a DevOps write-grant folder (`devopsWrittenFolderOf`, the card 22 rule).
4. **A working-branch commit (D1):** the runner fetches origin with its own git, as `architectGit`/`devopsGit` do. It
   requires `git merge-base --is-ancestor <commit> origin/<workingBranch>`. It also requires
   `git cat-file -e <commit>:benchmarks/review-defects/manifest.json` and `git cat-file -e <commit>:apps/runner/src/cli.ts`.
   The refusal for a card-branch commit reads: "This commit is not on the working branch. The benchmark runs only
   merged code under the maintenance permission; merge the fix first, or ask the owner to run it in their own session."
5. **Worktree:** run `git worktree add --detach` from that clone into `<dataDir>/maintenance/benchmark/by-commit/<sha>`,
   a folder the runner makes outside every box-writable folder. Then call `prepareWorktree({ worktree, launch:
   <run-step sandbox>, ... })`, the same offline, sandboxed dependency install a card worktree gets. If a step fails,
   the start is refused with that step's `prepNote`. The worktree is keyed by commit, so the smoke and full runs share
   one install. Per-run files go in `<dataDir>/maintenance/benchmark/<runId>/` (`out/`, `tmp/`).
6. **Process.** There is no shell, and the argv is built only from validated values, so no other command can run
   through it:
   ```ts
   const argv = [pnpmBin, '--filter', '@aom/runner', 'exec', 'tsx', 'src/cli.ts', 'review-benchmark', 'run',
     ...models.flatMap(m => ['--model', m]), '--samples', String(samples), ...(cases ? ['--cases', cases] : []),
     ...(dryRun ? ['--dry-run'] : ['--yes']), '--out', outDir, '--data-dir', paths.root /* or --pairing <name> */];
   spawn(argv[0], argv.slice(1), { cwd: worktree, env: benchEnv(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
   ```
   - `benchEnv()` is built from nothing:
     - `PATH`: the Guildwise tool folder's node and pnpm bins, **only when `treePins.ok(bin)`**, then
       `/usr/local/bin:/usr/bin:/bin`.
     - `HOME` (the runner user's), `LANG`, and `TMPDIR` (`<dataDir>/maintenance/benchmark/<runId>/tmp`).
     - Nothing else: **no `CI`**, and no `AOM_*`, `ANTHROPIC_*`, `CLAUDE_CODE_*` or `*_TOKEN` variable.

     The child reads the credential itself from the store (`realBenchmarkRuntime`). So the credential never passes
     through argv, env, the agent or this module.
   - The process runs unboxed, because nested bwrap fails (F2.1). The harness's own checks still decide. If the
     sandbox is not enforced or the main account is unavailable, the harness exits with its existing
     `BenchmarkRefusal`, and that is logged as the result.
   - stdout and stderr are copied into `<runDir>/out/console.log` (capped at 20 MB, then cut off with a marker). The
     last 200 lines are kept in memory for `status`.
   - Timeout: `plannedCalls × PR_REVIEW_TIMEOUT_MS + 30 min`. After that the run is stopped, as in D5.
7. **Return at once** with `{ runId, out: <runDir>/out, plan: <the plan line from the dry print> }`. The runner posts
   a card note through the live shift (`this.deps.rpc(shiftId, 'card.comment', { note })`, as `fetchPinnedRpc` does):
   "Review benchmark started under the maintenance permission ... Output folder: <path>. Only merged code of the
   working branch runs here." That puts the **path on the card** (AC 1).

**End** (when the process exits, times out or is stopped):
1. Copy the staged index, `<dataDir>/benchmarks/review/<16hex>/staged.json`, into `out/staged/`. The 16 hex come from
   `result.json` `meta.setChecksum`. Write `out/staged/refs.txt` with, for every staged case:
   - `for-each-ref` of `host.git` and of `clone`;
   - `status --porcelain` of `clone`.

   This is GWP-319 5.3 item 3, now done by the runner.
2. **Secret scan (AC 2)**, in `maintenance/secret-scan.ts`:
   - The runner reads the main credential in its own process (the same `resolveClaudeCredential`) and keeps the values
     only in memory.
   - It scans every regular file under `out/` for each value, its base64 form, and the `redactSecrets` patterns. It
     does not follow links; it removes them.
   - A file with a hit is replaced by `<name>.withheld.txt` ("Withheld: this file contained a sign-in secret. The
     original was deleted by the runner."), and the count goes into the log. This is the one deletion in the card. It
     removes only a copy of the owner's secret, never the owner's data.
   - The scan summary goes to `out/secret-scan.txt`: the file count and the withheld names, with no values.
3. Log the end line (4.1). If the starting shift is still live, post the end as a card note too. If not, the result
   is in both DevOps logs and in `benchmark-status`.
4. The `by-commit` worktree is **not** removed with `git worktree remove`. It is kept for reuse, and the existing
   hygiene removes it after 7 days. It is a runner folder, not owner data.

**Status** (`maintenance.benchmark.status <runId>`) answers for this organization's runs only. It returns:
- the state (`running`, `completed`, `failed`, `stopped` or `timed_out`) and the exit code;
- the plan line and the last 50 console lines (redacted);
- the output path and the withheld count.

`--wait` blocks for up to 30 minutes or until the run ends.

**Stop on switch-off (D5, revised).** The service exposes `enforceGrant()`. For each live job it calls
`authority.maintenanceAllowed(job.orgId, 'review.benchmark.main_signin')`, and when that is false it stops the job (D5)
and logs the stop.
- `runner.ts` calls it from the approvals `onTick` (every 2 s, `Approvals.tick()`, started for every runner in
  `start()`). Make it **a separate call beside** `reportSafetyState()`, **not inside it**: `reportSafetyState` returns
  early when the client is not ready or the server lacks `SAFETY_STATE_FEATURE`.
- A switch from any path is seen within 2 s, with or without a server: the CLI and setup in another process, and the
  approvals page in this process (`window/api.ts` `switchMaintenance`).
- `enforceGrant()` is a no-op when no job is live, so the tick costs nothing then.
- Every status call also re-checks the grant (4.1), so a status call can stop the job too.

**Job registry**: `maintenance/benchmark-jobs.json` in the data dir (mode 600), with `{runId, orgId, shiftId,
requestId, project, repo, commit, models, samples, cases, out, startedAt, pid, state, exit}` per job. On runner start,
a `running` job whose pid is gone becomes `stopped: the runner restarted`, and that is logged.

**Copy for the shift**: after the scan, the runner copies `out/` into the starting shift's request folder
(`devopsRequestDir(root, requestId)/benchmark-<runId>/`) when that folder still exists. The DevOps engineer can then
read `report.md` and quote it on the card. The original stays in the data dir.

### 4.3 B. Tool-folder restore (`box/restore-points.ts`, new)

**Data model.**
- Index: `<policyDir>/restore-points.json`, **sealed** with the policy key (`seal`/`checkSeal`, as `tree-pins.json` is)
  and written under a file lock. A bad seal means "no points", so it fails closed. Boxes cannot reach the policy dir.
  ```ts
  interface RestorePoint {
    id: string;              // uuid
    orgId: string; shiftId: string; requestId: string;
    folder: string;          // real path of the guarded root
    rootKind: 'whole' | 'devops-dir' | 'legacy';
    hash: string;            // rootTreeHash(folder, { exclude: excludeOf(folder), budget: Infinity, manifest: true })
    manifestSha: string;
    entries: number; bytes: number;
    at: string;              // ISO
    changed?: boolean;       // set at run end: the folder's hash differs from `hash`
  }
  ```
- Manifest per point: `<dataDir>/maintenance/restore/points/<id>.json`, the `Manifest` (each relative path maps to
  `d <mode>`, `f <mode> <sha256>` or `l <target>`). Its sha256 is `manifestSha` in the sealed index, so any tampering
  shows.
- Content: `<dataDir>/maintenance/restore/objects/<sha256>` (mode 600, read-only), stored by content hash.
  - Copies use `copyFileSync(src, dst, constants.COPYFILE_FICLONE)`: a reflink where the filesystem supports one,
    otherwise a plain copy.
  - The digest is checked after each copy.
  - If an object's digest does not match at restore time, the restore fails.
- Keep at most 5 points per folder, and none older than 30 days. Pruning removes objects no point uses any more
  (runner data, not owner data).

**Recording** (`recordRestorePoints(run)`): the runner calls it where an approved outside DevOps run is set up, in the
same place that computes `toolchainWrite()` and opens the write-grant folders, **before** the run starts.
1. Only if `authority.maintenanceAllowed(run.orgId, 'tool.folder.restore')`. Otherwise do nothing: no copy and no log,
   as today.
2. The folders: every guarded root in `allGuarded(guardRoots(home, tcRoot))` that the run can write, plus
   `<tcRoot>/devops` itself (kind `devops-dir`) when `toolchainWrite` is set. "Can write" means the root equals, is
   inside, or contains one of the run's writable folders: `toolchainWrite.dir`, the opened write-grant folders, or the
   `allowedPaths` binds. Paths are compared by real path.
3. For each folder:
   - Compute the full `rootTreeHash` with its manifest. A `fail` result (a mount, a device, a link that points outside)
     gives no point, and that is logged.
   - Sum the bytes. Over the cap, record no point and log it (D3).
   - Copy the missing objects.
   - Write the manifest, then the sealed index entry.
   - Log "state recorded".
4. At the run's end (the same place `removeToolchainWriter` runs), compute each point's folder hash again. If it is
   unchanged, drop the point. If it changed, set `changed: true`.

**Restore** (`maintenance.restore --folder <path> [--point <id>]`):
1. **Find a point.** Take the newest point (or the named one) for `realpath(folder)` with `orgId === s.msg.orgId` and
   `changed === true`. If there is none, refuse and log: "This folder has no state the runner recorded before a DevOps
   change, so it cannot be put back." That covers AC 4: any other folder is refused. When the only reason is the cap
   (step 3 of recording logged "not recorded: over the size limit" for this folder), the refusal reads: "This folder
   was larger than the 2 GiB the runner copies before a DevOps change, so no copy was kept and it cannot be put back."
   The CEO asked for these plain words.
2. **Check that nothing is writing the folder.** Refuse while an approved outside run is active
   (`outsideState().active > 0`), while `liveToolchainWriters(policyDir)` is not empty, or while a tool-box install
   runs. The swap runs inside `withNoToolchainWriter`, so nothing can write the folder during it.
3. **Check the stored copy.** Check the manifest sha against the index, and check every object's digest.
4. **Build the staging tree** at `<parent>/.<name>.restore-<id>` (mode 700, on the same filesystem as the folder):
   - folders with their modes;
   - files copied from the objects (`COPYFILE_FICLONE`, then `chmod` to the recorded mode);
   - links with their recorded text.

   Once the tree is in place, each link is checked with `linkRefusal`, the same rule hashing uses.
5. **Swap.** `rename(folder, <aside>)`, then `rename(staging, folder)`, then compute `rootTreeHash(folder, { exclude })`
   again.
   - **If it equals the point's hash, the restore is done (AC 3).**
   - Otherwise rename back, remove the staging tree (runner-made), and report the result `failed: the folder did not
     match its recorded state after the restore`.
   - For `tcRoot`, the hash leaves out `devops/`. Step 4 builds the tree without `devops/`. Before the final hash,
     step 5 moves the live `devops/` folder (with its pinned subroots) from the aside tree into the new folder. The
     DevOps subroots are restored through their own points.
   - For `devops-dir`, pinned subroots are read-only during runs, so a point there restores the unpinned content. The
     pinned subroots are moved over from the aside tree unchanged.
6. **Keep the replaced content (D4).** Move the aside tree to `<dataDir>/maintenance/restore/replaced/<id>/` when that
   is on the same filesystem. Otherwise keep it as `.<name>.replaced-<id>` beside the folder. Its path goes in the log.
7. **Re-check the pin.** Call `treePins.clearMemo()` and `treePins.status(root)`. If the point's hash equals the pinned
   hash, the root is `ok` again and the toolchain is usable without the owner. That is the 2026-12-18 case. The restore
   **never pins**: it never writes `tree-pins.json`, and it never downloads or installs anything.

**List** (`maintenance.restore-points`): this organization's changed points, with folder, recorded time, hash12 and
size.

### 4.4 The credential never reaches the agent (requirement 5, AC 2)
- Only the benchmark child (its own `realBenchmarkRuntime`) and the runner's scan read the credential, both as the
  runner user. It is never sent through IPC, argv, env, a card note, a log line or a file the runner writes.
- `benchEnv` is built from nothing, with no inherited env. A test checks that no variable name or value of the
  parent's env reaches the child, except PATH, HOME, LANG and TMPDIR.
- The output folder is scanned before any copy leaves the data dir. A unit test plants a fake credential in a sample's
  `events.jsonl` and in `console.log`. It checks that both files are withheld, that the log says "2 files withheld", and
  that the value appears in no log line, no note and no file under `out/`.

### 4.5 Off means as today
- Dispatch: the maintenance branch runs only when allowed. Otherwise the code paths are today's. Tests compare the
  exact response objects: `{ ok: false, error: boxRefusal(method) }` in the box, and the server's answer outside it.
- Recording: when off, there is no restore point and no copy, and the outside run starts exactly as today. A test spies
  on the recorder to check this.
- DevOps note: byte-identical when off (snapshot test).
- No new log line when off. `enforceGrant()` does nothing when no job is live.

### 4.6 Words (plain, for the DevOps note and the CLI; the owner-facing words stay in GWP-423's `MAINTENANCE_WORDS` in `policy/maintenance.ts`)
Put these in `maintenance/words.ts` (runner), as `MAINTENANCE_DEVOPS_WORDS`:
- Note heading: "Maintenance permission on this computer"
- "The owner lets you run the review benchmark with this computer's main sign-in and put back a tool folder a DevOps
  run changed, for {organization} only. Every action is written to the DevOps log."
- "`aom maintenance benchmark --model <id> [--samples 1 --cases edge-01]`: the runner runs the benchmark on a commit
  of the working branch and tells you the output folder. Only merged code runs here: a fix on a card branch is merged
  first. You never see the sign-in."
- "`aom maintenance restore-points` and `aom maintenance restore --folder <path>`: only folders with a state recorded
  before a DevOps run. Nothing is downloaded or installed."
- The refusal texts from 4.1 to 4.3.

Do not change `MAINTENANCE_WORDS` or `MAINTENANCE_DESCRIPTION`. Their CEO-confirmed text already names both actions.

### 4.7 Docs
`docs/RUNNER.md` already has a "Maintenance permission" section from GWP-423. Add two short paragraphs to it:
- The benchmark: working-branch commits only (merge a fix first), the output folder, and how the credential is handled.
- The restore: what is recorded and where, the 2 GiB cap, and that replaced content is kept.

## 5. Files to change

| File | Change |
| --- | --- |
| `apps/runner/src/maintenance/rpc.ts` (new) | RPC names, `KIND_OF` (typed with the landed `MaintenanceKind`), `isMaintenanceRpc` |
| `apps/runner/src/maintenance/handler.ts` (new) | `handle(s, method, params)`: dispatch, validation, refusals, log |
| `apps/runner/src/maintenance/benchmark.ts` (new) | start, status, stop and `enforceGrant()`; `benchEnv`; argv builder; job registry; end steps |
| `apps/runner/src/maintenance/secret-scan.ts` (new) | scan and withhold |
| `apps/runner/src/maintenance/log.ts`, `words.ts` (new) | `logMaintenance` (direct file and transport, feature gate through `serverTakesMaintenance`), texts |
| `apps/runner/src/box/restore-points.ts` (new) | index (sealed), objects, record, end-of-run mark, restore, list, prune |
| `apps/runner/src/shifts/supervisor.ts` | the first-branch maintenance dispatch (4.1); `deps.maintenance` |
| `apps/runner/src/runner.ts` | build the maintenance service (`send` = transport, `features` = `this.serverFeatures`); record points at outside-run setup and mark them at its end; call `maintenance.enforceGrant()` in the approvals `onTick` beside, not inside, `reportSafetyState()` (D5); mark stale jobs at start |
| `apps/runner/src/devops/requests.ts` | the note section when on (not `INSIDE_BOX_RPC`) |
| `apps/runner/src/aom/aom-cli.ts` | `maintenance` command and help lines |
| `apps/runner/src/config.ts` | `maintenanceRestoreMaxBytes` (default 2 GiB) |
| `docs/RUNNER.md` | 4.7 |
| tests (new): `apps/runner/test/maintenance-benchmark.test.ts`, `maintenance-restore.test.ts`, `maintenance-dispatch.test.ts`, `maintenance-secret-scan.test.ts` | section 7 |

No server, web or shared-schema change beyond what GWP-423 landed (`kind: 'maintenance'`, `orgId`,
`MAINTENANCE_FEATURE`). No change to `review/benchmark/*`, `review/*`, `packages/shared/src/review`, the tool-box plans,
the guard rules, `devops/audit.ts` or `policy/maintenance.ts`.

Size: large. It touches two runner subsystems, adds a new sealed store and process control, and comes to about 800 to
1000 lines with tests. It also touches the local trust boundary: an unboxed process next to the secrets store, and
writes into tool folders.

## 6. Risks

1. **Code next to the credential.** The benchmark's parent process is unboxed and can read the secrets store.
   Mitigation: D1 (working-branch commits only), a worktree the runner makes outside box-writable folders, and a fixed
   argv. What remains: merged code is trusted, just as the runner itself is built from it.
2. **Spend.** The calls use this computer's Claude plan. The plan line is in the start log and on the card. Spend is
   bounded by one run at a time, at most 20 `--samples`, and the timeout.
3. **A restore swapping a live tool folder.** Mitigations: refuse during outside runs, writers or tool-box installs; do
   the swap under `withNoToolchainWriter`; roll back on a hash mismatch; keep the replaced tree. Processes already
   running from the old folder keep their open files (inode semantics).
4. **Disk.** Restore objects are capped per point, deduplicated, reflinked where possible, and pruned (5 per folder,
   30 days). The benchmark `by-commit` worktrees are pruned after 7 days.
5. **Old server.** All server traffic is GWP-423's `devops.audit` entry, gated by the feature. Without the feature, only
   the local log line is written.
6. **Overlap with GWP-424/425.** Neither has landed code yet (their branches have no commits beyond the base). They use
   the same dispatch and the same `logMaintenance` helper. Whichever card lands first adds `maintenance/rpc.ts` and
   `maintenance/log.ts`, and the later ones extend them rather than add a second helper.

## 7. Acceptance criteria to design and tests

| AC | Design | Unit test (apps/runner) |
| --- | --- | --- |
| Grant on: smoke then full benchmark for a commit of this org's repo with the main sign-in; output path on the card; no owner session | 4.1 dispatch (box mode included); 4.2 start and end; card note at start | `maintenance-benchmark`: a fake launcher captures argv, cwd and env. Check `review-benchmark run`, `--yes`, `--out <runDir>/out` and `--data-dir <root>`, and the smoke run's `--samples 1 --cases edge-01`. Check there is no `CI` even when the parent has `CI=1`, and that PATH comes only from verified bins. The card note contains the output path. A second start while one runs is refused. A fake child writes `result.json` and exits 0; then the state is `completed`, and the end log has the path and the result. A card-branch commit is refused (temp git repo with `main` and `card` branches). A project of another org is refused. |
| The credential never appears in files, the log, the card or the output | 4.2 env built from nothing; 4.4 scan | `maintenance-secret-scan`: plant a fake token in two output files. Both are withheld, the count is in the log, and the token is in no log line, note or `out/` file. The fake child's env holds no token-like variable. |
| Grant on: restore a folder it changed; the hash matches the recorded one afterwards | 4.3 record, mark, restore | `maintenance-restore` (temp dirs, memory `DigestCache`, a test policy key): record a point for a legacy-like root and for a `tcRoot`-like root with `devops/`. Change files, modes and links, add and remove entries, mark the point changed, then restore. Afterwards `rootTreeHash` equals the point's hash, the `devops/` content is kept, and the replaced tree exists at the logged path. A corrupted object makes the restore fail with a rollback (the folder is unchanged). |
| Only folders with a recorded prior state from a DevOps action under the grant | 4.3 step 1; D2 | No point gives a refusal with the exact text. An over-cap folder gives the cap refusal text. A point of another org is refused. An unchanged point is dropped at run end, so a restore is refused. A tampered index seal means no points. |
| Grant off: both refused exactly as today | 4.1, 4.5 | `maintenance-dispatch`: with the grant off, box mode gives `{ok:false,error:boxRefusal(m)}` (deep-equal) for all 4 verbs, and outside mode forwards to `deps.rpc` unchanged. There is no log line, no recorder call at outside-run setup, and the DevOps note is byte-identical. Switching off between two calls on the same store refuses the second. A running fake job is stopped by `enforceGrant()` after a switch-off, with the client **not ready** (D5 does not depend on the server). |
| Each run and each restore appears in the workstation and org log | `logMaintenance` | Every case above checks one `devops-audit.jsonl` line and one sent entry `{kind:'maintenance', orgId, rule:<kind>, decision}` that passes `DevopsAuditEntrySchema`, and that nothing is sent without `MAINTENANCE_FEATURE`. The server side is covered by GWP-423's `maintenance-permission.test.ts`. |

Regression (run unchanged): `review-benchmark*`, `tool-box*`, `tree-hash*`, `tree-pins*`, `folder-check*`,
`grant-record*`, `devops-requests*` and the box allowlist tests, `quiet-approvals*`, `gate-fixes-3*`, `maintenance.test.ts`
(GWP-423) and `runner-v3-units.test.ts` (the hook drops `maintenance` entries).

Manual, on a real workstation (it needs the main sign-in; for the tester or the owner's UAT):
- With the grant on, a DevOps request "run the smoke benchmark" gives
  `aom maintenance benchmark --model sonnet --samples 1 --cases edge-01`, and the card gets the output path. Then do the
  full run (`--samples 3`).
- With the grant off, the same verb gets today's box refusal.
- For restore: with the grant on, approve an outside run that writes `<tcRoot>/devops/x/1`. Then run
  `aom maintenance restore --folder <tcRoot>/devops` and check the hash.

## 8. Assumptions about GWP-423, checked against the landed code (merge 691fa191c)

| # | Assumption | Result |
| --- | --- | --- |
| A1 | `policy/maintenance.ts` exports `maintenanceAllowed(store, orgId, kind)` with a fresh read per call, and the kinds `'review.benchmark.main_signin'` and `'tool.folder.restore'`. `LocalAuthority`/`FileAuthority` get an optional `maintenanceAllowed(orgId, kind)`. | **Holds.** `maintenanceAllowed` calls `store.read()` on each call (and `maintenanceRefusal` gives the reason). Both kinds are in `MAINTENANCE_KINDS` with the type `MaintenanceKind`. `LocalAuthority.maintenanceAllowed?` is optional, and `FileAuthority` implements it (`policy/authority.ts`). |
| A2 | `DevopsAuditEntrySchema` accepts `kind: 'maintenance'` with `orgId`; the runner sends it only with `MAINTENANCE_FEATURE`; the server shows it in the workstation and org logs. | **Holds.** The schema requires `orgId` for `maintenance`. `serverTakesMaintenance(features)` is the gate. `applyDevopsAudit` stores `org_id` only for a served organization, and the org log query includes `kind = 'maintenance' AND org_id = $1`. **Note for the build (already in 4.1):** `recordDevopsAudit` now drops `maintenance` entries, so `logMaintenance` writes the file and calls the transport directly. |
| A3 | The grant is per org in the sealed local policy, off when absent or unreadable, never set from the server. | **Holds.** `policy.devops.maintenance` is keyed by org UUID. A read error, a missing policy or unfinished setup counts as off. It is switched only by setup, the CLI and the approvals page (`switchMaintenance`). |
| A4 | `MAINTENANCE_WORDS` (runner) holds the owner-facing words; this card adds DevOps-facing words beside it. | **Holds.** `MAINTENANCE_WORDS` and `MAINTENANCE_DESCRIPTION` are in `policy/maintenance.ts`, and they already name both actions. The new DevOps-facing words go in `maintenance/words.ts` (4.6). |
| A5 | The runner re-reports or reacts on a policy change (the `reportSafetyState` trigger), and D5 hooks the job stop to that trigger. | **Holds only in part; revised.** `reportSafetyState` runs from the approvals `onTick` (every 2 s) and after `safety.request`, but it returns early when the client is not ready or the server lacks `SAFETY_STATE_FEATURE`. A stop inside it would miss a switch-off while offline. D5 therefore calls `maintenance.enforceGrant()` as a separate call in the same `onTick`, so it does not depend on the server. No new watcher is needed (4.2, 5, 7). |
| A6 | GWP-424/425 do not land a conflicting `maintenance.*` RPC namespace or a different dispatch. | **Holds.** No `maintenance.*` RPC or dispatch exists on the working branch, and the GWP-424/425 branches have no commits beyond the base. The first of these cards to land creates `maintenance/rpc.ts` and `log.ts`, and the others extend them (risk 6). |

## 9. Recommendation

Build A and B as runner-executed `aom maintenance` verbs:
- **Dispatch.** The supervisor dispatches them first, **only when** the landed `authority.maintenanceAllowed` allows
  the kind for the shift's org. Otherwise they fall through untouched, so the grant-off path is today's code.
- **The benchmark** runs the real harness, from a worktree the runner makes of a working-branch commit (merged code
  only), unboxed as the runner user, with an environment built from nothing. The harness reads the main sign-in
  itself, and its own sandbox and account checks still apply. The output is scanned for the credential before it
  leaves the data dir.
- **Switch-off.** The approvals tick stops a running benchmark within 2 s of the switch-off, with or without the server.
- **Restore points** (a sealed index and content-addressed copies) are recorded at the start of an approved outside
  DevOps run under the grant, and kept only when the folder changed. A restore swaps in the recorded tree, verifies its
  hash, rolls back on a mismatch and keeps the replaced content.
- **Logging.** Both actions log to the workstation and org DevOps logs through GWP-423's `maintenance` entry, written
  and sent by the runner directly.
