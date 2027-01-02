# GWP-591 Merge check 1/5: merge-check service and sealed test box

Status: design, for the owner's approval before the build.
Scope: `apps/runner` (new `merge-check/` module, refactor of `checks/post-merge.ts`), `apps/runner/admin/guildwise-admin.cjs`,
`packages/shared` (job and result types), `docs/RUNNER.md`. No server or web change in this card: the queue (GWP-592),
agent test requests (GWP-593), the switch (GWP-594) and the board (GWP-595) build on the contract defined here.

## 1. The question

Build a code-only service, next to the runner, that takes a job (repository, a working-branch commit, card branches to
merge in order, suites or named test files), merges in a fresh throw-away checkout, runs the tests in a sealed box and
returns per-suite results. Decide how it is installed and limited, where the box's boundaries are, which programs are
allowed inside, what the job contract is, and how the existing post-merge code is reused rather than copied.

## 2. Findings (what exists today)

| Piece | Where | What it does | Reusable as-is? |
| --- | --- | --- | --- |
| Post-merge runner | `checks/post-merge.ts` `PostMergeRuns` | Queue (in memory, one chain), `started.json`/`result.json` per run under `<data>/post-merge/<runId>`, detached checkout, offline `prepare`, per-suite `checkLaunch` + `capture` + `judgeUnit` + `failingTests` + redaction, cleanup of checkouts a restart cut (`sweepLeftCheckouts`). A run cut by a restart is answered `interrupted`, never re-run. | The per-suite part (`runSuite`) and the left-checkout cleanup are reusable after extraction; the queue is not (in memory, no resume). |
| Throw-away checkout | `delivery/checkout.ts` `detachedCheckout` | `git worktree add --detach` from the runner's clone, fetches a missing commit, fills submodules, gives `cleanup()`. | Yes, unchanged. |
| Run-step sandbox | `runs/sandbox.ts` `bwrapArgs`/`sandboxCommand`, used by `RunManager.checkLaunch` (`runs/manager.ts:1560`) | `--ro-bind / /` and then masks a deny list (runner data dir, `HOME_SECRETS`, `/run/user`, container sockets). Network `none` = `--unshare-net`. `--cap-drop ALL`. Falls back to **unsandboxed** when bwrap is missing (`requireSandbox` refuses instead). | Not as the box: it is a deny list. Every file the runner user can read and nobody listed (the owner's home if it is 0755, other repositories, `/opt`, `/srv`, `/var`) is readable. Its helpers are reusable (fd-3 env, host env, cache env, offline env, service bridge). |
| Env of a check | `RunManager.baseEnv(true)` + `offlineEnv` + `cacheEnv` + `sandboxEnvArgs` (`--args 3`, env never on the command line) | Scrubbed env, toolchains on PATH, offline package managers. | Yes, extract into a pure function. |
| Declared test services | `sandbox/test-services.ts` `decidePostMergeServices` + `allowedServices`; `runs/forward.ts` `startServiceForwards`; `shims.ts` `CHECK_BRIDGE_SCRIPT` | Per declared loopback `host:port`: rules (platform, runner/approval ports); then a Unix-socket bridge into the check's own netns on the same port. | Yes, unchanged. |
| Named test files | `checks/units.ts` `withFiles(handoffCmd, files)`, `UNIT_FILES_MAX` | Replaces `{files}` in the suite's `handoffCmd`, `-x` names safe. | Yes. |
| Redaction | `secrets/redact.ts` `redactSecrets` | Registered secrets + common secret shapes. | Yes. |
| Install | `admin/guildwise-admin.cjs` `serviceInstall`/`serviceRemove`/`unitText` | One root-written systemd **system** unit `User=<runner user>`, `Restart=always`, `ProtectSystem=full`, `NoNewPrivileges` probed (`noNewPrivilegesWorks`). macOS: a LaunchDaemon. Admin fixes (`fix <id>`, `fix --needed` driven by the runner's `doctor --json` `fixId`). | Extend: a second unit + a new admin fix id for machines installed before. |
| Update | `update/updater.ts`, `update/layout.ts` | Switches `<root>/current` and restarts **by exiting** (systemd `Restart=always` brings it back). No `systemctl` call. | The service runs from the same `current` link, so code updates ride along; it must notice the switch itself (PartOf does not see an exit-restart). |
| IPC pattern | `ipc/server.ts` | HTTP on a Unix socket in a 0700 dir. | Same pattern for the service socket. |

Host facts checked on this workstation: bubblewrap 0.11.1, cgroup v2, systemd 259, the runner runs as
`system.slice/<instance>.service`, `kernel.unprivileged_userns_clone=1`, `apparmor_restrict_unprivileged_userns=0`.
Inside an agent sandbox `user.max_user_namespaces` is 0 and a nested `bwrap` fails ("No permissions to create a new
namespace"); ledger f27642f1 (GWP-560) also records `listen()` on a Unix socket failing with EPERM in an agent sandbox.
This is exactly what the box must allow, and it means **the builder cannot run the real box tests in a build shift**
(section 9). `claude` and `opencode` are installed for the runner user; `codex`, `gemini`, `postgres`/`initdb` and `nginx`
are not on this host.

Related cards: GWP-574 (hide other AI tools' sign-in folders, in review) extends `HOME_SECRET_ENTRIES`; the box does not
mount the home at all, and its self-check (section 5.6) uses that list, so it picks the new entries up without a change
here. GWP-576 (Gemini/Codex adapters, in build) owns how those CLIs are detected (`detectCodex`/`findBinary`, install
dirs); the box reuses the adapters' detection, it does not keep its own list of paths.

## 3. Options compared

### 3.1 How the service runs

| Option | Separate process | Own limits | Installed/updated with runner | Survives runner restart | Verdict |
| --- | --- | --- | --- | --- | --- |
| A. Second systemd **system** unit written by `guildwise-admin`, `ExecStart=<runnerRoot>/current/aom-runner merge-check serve`, `Delegate=yes` for per-job cgroups | yes | yes: unit totals set by root, per-job cgroups below; the runner user cannot raise the totals | installer: yes; code: rides on `current`; unit text: admin fix for older installs | yes | **Recommended** |
| B. Runner starts it with `systemd-run --user --unit=... -p CPUQuota=...` | yes | yes, but the runner user sets (and can raise) its own limits | no installer step needed | yes | Weaker: limits are not a boundary; needs a user manager (linger) |
| C. Child process of the runner, limits by `prlimit`/nice | yes | memory per job only via RLIMIT_AS (breaks Node/V8, JVM); no reliable kill of a daemonised Postgres | yes | no: dies with the runner | Rejected |

### 3.2 Box filesystem

| Option | Default | Owner files | Verdict |
| --- | --- | --- | --- |
| Reuse `runs/sandbox.ts` (ro-bind `/`, mask a deny list) | allow | readable unless listed | Rejected: the card asks for default deny |
| **Allow-list root**: empty root, bind only system dirs, the checkout, toolchains, approved programs | deny | not mounted, so not reachable (ENOENT) | **Recommended** |
| Allow-list + a dedicated OS user for the service | deny | also blocked by file permissions (EACCES) | Stronger, but the service then needs shared access to the runner's clones and `.git` writes (`worktree add`, merges); the `readersAdd`/group machinery would have to grow write rights. Proposed as a later hardening card, not v1. |

### 3.3 Checkout and git inside the box

| Option | Verdict |
| --- | --- |
| **`detachedCheckout` (linked worktree of the runner's clone), merges done by the service outside the box; inside the box the clone's `.git` is readable minus `config`/`config.worktree` (`scanCloneEntries` pattern) and read-only** | **Recommended**: reuses the checkout code (submodules included); tests that call `git rev-parse` work; no remote URL, no credential helper, nothing writable in the clone |
| `git clone --shared` into a private repo per job | Cleaner git view, but re-implements checkout and submodule filling, which the card forbids |

## 4. Recommendation (summary)

1. A new subcommand `aom-runner merge-check serve`, run by a second systemd system unit
   `<instance>-merge-check.service`, same user as the runner, written by `guildwise-admin service install` and removed by
   `service remove`. Totals (`CPUQuota`, `MemoryMax`, `TasksMax`, low `CPUWeight`/`IOWeight`) in the root-owned unit;
   per-job limits in a delegated cgroup per job; a wall-clock limit per suite and per job.
2. A persisted job queue under `<data>/merge-check/` with resume: a job that was running when the service stopped is
   reset to queued and run again from the start; a result file is written only at the very end.
3. The sealed box: a new allow-list bwrap profile (`merge-check/box.ts`), no network but the declared test services,
   no secrets, no sign-ins, no push; nested bwrap, Unix sockets, Postgres, nginx and the approved assistant CLIs work.
4. The post-merge per-suite code, checkout cleanup and prepare adapter are extracted and called by both the existing
   post-merge run and the merge check. The after-merge run keeps working unchanged until GWP-594.
5. Linux with systemd only in v1. On macOS, WSL without systemd and the background launcher the service reports
   `unavailable` with a plain reason, and the after-merge run stays the only check (decision D2 for the owner).

## 5. Design

### 5.1 Files and modules

New (all in `apps/runner/src/merge-check/` unless noted):

| File | Content |
| --- | --- |
| `packages/shared/src/runs/merge-check.ts` (+ export from the shared index) | Job, result and API schemas (5.2), constants. |
| `service.ts` | `MergeCheckService`: socket server, queue, worker loop, update watch, start-up recovery. Entry for `aom-runner merge-check serve`. |
| `store.ts` | `JobStore`: persisted jobs (atomic writes), queue order, state transitions, recovery, pruning. |
| `job.ts` | `runJob(job, deps)`: checkout, merges, prepare, suites, cleanup. Uses the extracted post-merge helpers. |
| `merge.ts` | `mergeOnto(checkout, clonePath, merges)`: the in-order merges with a fixed identity, hooks off; returns `{commit, tree}` or the conflict. |
| `box.ts` | `boxSpec`/`boxCommand`: the allow-list bwrap profile; `boxLaunch()` returning the same `CheckLaunch` shape `capture` takes. |
| `programs.ts` | The approved-program list: resolves, checks and describes each program; the box bin dir. |
| `limits.ts` | Config parsing and clamping; `JobCgroup` (create, set `cpu.max`/`memory.max`/`memory.swap.max`/`pids.max`, enter, `cgroup.kill`, remove). |
| `probe.ts` | Capability probe at start: delegated cgroup writable, bwrap with `--unshare-net`, nested bwrap inside the box, AF_UNIX listen inside the box, each approved program `--version`. Result served on `/v1/health`. |
| `client.ts` | `MergeCheckClient` for the runner (and the later cards): submit, get, list, cancel, health over the Unix socket. |
| `checks/suite-run.ts` | Extracted from `PostMergeRuns.runSuite`: `runUnitSuite(...)` (5.7). |
| `checks/left-checkouts.ts` | Extracted from `PostMergeRuns.removeLeftCheckout`/`sweepLeftCheckouts`, parameterised by base folder. |
| `runs/check-env.ts` | Extracted env building of `checkLaunch` (scrubbed base env, toolchain PATH, offline env, cache env, `NO_COLOR`, `AOM_TEST_RUN_ID`, `AOM_TEST_TMP`) as a pure function both launchers use. |

Changed:

| File | Change |
| --- | --- |
| `checks/post-merge.ts` | `runSuite` calls `runUnitSuite`; left-checkout code calls `checks/left-checkouts.ts`. Behaviour and the `postmerge.run` wire format unchanged. |
| `runs/manager.ts` | `checkLaunch` builds its env through `runs/check-env.ts` (same output). |
| `runner.ts` | The prepare adapter that `createPostMergeRuns` and `createSuiteJobs` duplicate today moves to one function, also used by the service. Runner creates a `MergeCheckClient`; a doctor check `merge-check` (state, version, capabilities, `fixId: 'merge-check-unit'` when the unit is missing). No server command yet. |
| `cli.ts` | `merge-check serve` (hidden), `merge-check status`, `merge-check run --job <file.json>` (hidden: for the tester's probes and manual runs; submits to the local service and prints the result). |
| `admin/guildwise-admin.cjs` | `mergeCheckUnitText`, written by `serviceInstall` (Linux), removed by `serviceRemove`, controlled by `serviceControl`, checked by `verifyInstall`; new `ADMIN_FIX_IDS` entry `merge-check-unit`; options `--merge-check-cpu`, `--merge-check-memory`. |
| `docs/RUNNER.md` | New section "Merge check service and test box" (what it is, limits and how to change them, the box rules, the approved programs, macOS/background status, the admin fix). |

### 5.2 Job contract (`packages/shared/src/runs/merge-check.ts`)

```ts
export const MERGE_CHECK_BATCH_MAX = 8;         // card branches per job
export const MERGE_CHECK_CAPABILITY = 'merge-check:1';

const Sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

export const MergeCheckTestSchema = z.object({
  suite: IntegrationSuiteSchema,                 // a confirmed suite, resolved by the submitter
  /** Named test files, relative to the suite folder: run with withFiles(suite.handoffCmd, files). Absent: the whole suite (suite.cmd). */
  files: z.array(z.string().min(1).max(300)).min(1).max(UNIT_FILES_MAX).optional(),
});

export const MergeCheckJobSchema = z.object({
  jobId: z.uuid(),
  purpose: z.enum(['merge', 'request']),         // merge queue (GWP-592) | agent request (GWP-593)
  projectId: z.uuid(),
  projectKey: z.string().max(40),
  repo: z.object({ id: z.uuid(), name: z.string().max(400), remoteUrlNormalized: z.string().max(1000) }),
  base: z.object({ branch: z.string().max(255), commit: Sha }),       // the newest working branch
  /** Merged onto base in this order; empty = the working branch alone (the "fails without the card" run). */
  merges: z.array(z.object({ ref: z.string().max(40), branch: z.string().max(255), commit: Sha }))
           .max(MERGE_CHECK_BATCH_MAX),
  tests: z.array(MergeCheckTestSchema).min(1).max(UNIT_SUITES_MAX),
  testServices: LocalTestServicesSchema.default([]),
  projectPath: z.string().max(300).optional(),
  /** Lower than the service's own limit only; the service clamps. */
  jobMinutes: z.number().int().min(1).optional(),
});

export const MergeCheckSuiteOutcomeSchema = z.enum(['passed', 'failed', 'could_not_run', 'timed_out']);
export const MergeCheckSuiteResultSchema = PostMergeSuiteResultSchema.extend({
  outcome: MergeCheckSuiteOutcomeSchema,
  files: z.array(z.string().max(300)).max(UNIT_FILES_MAX).optional(),   // what was asked
  log: z.string().max(200).nullable(),                                  // name of the full redacted log (GET .../logs/<name>)
});

export const MergeCheckResultSchema = z.object({
  jobId: z.uuid(),
  status: z.enum(['done', 'conflict', 'timed_out', 'not_run', 'cancelled']),
  reason: z.string().max(500).nullable(),
  reasonKind: z.enum(['checkout', 'interrupted', 'runner_error', 'unavailable', 'limit']).nullable(),
  /** Exactly what was tested. */
  tested: z.object({
    base: Sha,
    merges: z.array(z.object({ ref: z.string().max(40), commit: Sha })),
    commit: Sha,                // HEAD after the merges (pinned as refs/merge-check/<jobId> in the clone)
    tree: Sha,                  // HEAD^{tree}: what GWP-592 compares before landing
  }).nullable(),
  conflict: z.object({ ref: z.string().max(40), files: z.array(z.string().max(300)).max(200) }).nullable(),
  suites: z.array(MergeCheckSuiteResultSchema).max(UNIT_SUITES_MAX),
  attempts: z.number().int().min(1),   // > 1 after a restart re-ran it
  startedAt: z.number().int(), finishedAt: z.number().int(), durationMs: z.number().int().min(0),
});

export const MergeCheckJobStateSchema = z.enum(['queued', 'running', 'done']);
export const MergeCheckJobViewSchema = z.object({
  jobId: z.uuid(), state: MergeCheckJobStateSchema, position: z.number().int().min(0).nullable(),
  acceptedAt: z.number().int(), startedAt: z.number().int().nullable(), attempts: z.number().int(),
  result: MergeCheckResultSchema.nullable(),
});
```

Rules:
- A merge conflict is `status: 'conflict'` with the card ref at which it happened and the conflicting paths; no suite
  runs. It is never a test failure.
- A suite over its own time limit is `outcome: 'timed_out'`; a job over the job limit is `status: 'timed_out'` with the
  suites that finished and the rest absent. `timed_out` is never treated as green by any helper
  (`mergeCheckVerdict()` in shared: `passed` only when status is `done` and every suite is `passed`).
- A named-files test for a suite without `handoffCmd` (or with `{files}` inside another argument) is `could_not_run`
  with "this suite has no command to run single files"; it never silently runs the whole suite.
- `files` must stay inside the suite folder (`isSafeRelativeDir`-style check, no `..`, no absolute path); else
  `could_not_run`.
- Idempotent by `jobId`: a second submit returns the existing view.

Local API (HTTP over `<data>/merge-check/sock/service.sock`, dir 0700, socket 0600; peer uid checked with
`SO_PEERCRED` where Node exposes it, else the file mode is the check):

| Method | Path | Body / answer |
| --- | --- | --- |
| POST | `/v1/jobs` | `MergeCheckJob` → `MergeCheckJobView` (202) ; 409 when the job id exists with a different body |
| GET | `/v1/jobs/:id` | `MergeCheckJobView`; `?waitMs=` up to 30 s long-poll for a state change |
| GET | `/v1/jobs` | queued and running views, in order (for GWP-595) |
| GET | `/v1/jobs/:id/logs/:name` | the redacted full log of a suite |
| DELETE | `/v1/jobs/:id` | queued: dropped; running: killed (`cgroup.kill`), result `cancelled` |
| GET | `/v1/health` | version, package dir, limits in force, capabilities from `probe.ts`, queue length |

The runner is the only client in this card. Agents never reach the socket: it lives in the runner data dir, which every
agent sandbox masks; GWP-593 goes through the runner's IPC.

### 5.3 Persistence and resume

```
<data>/merge-check/
  sock/service.sock
  jobs/<jobId>/job.json        accepted job + seq + acceptedAt (written once, atomic: tmp + rename + fsync)
  jobs/<jobId>/state.json      {state, attempts, startedAt}  (atomic)
  jobs/<jobId>/result.json     only at the very end (atomic); presence = done
  jobs/<jobId>/checkout/       the throw-away checkout (removed after the job)
  jobs/<jobId>/box/            the box tmp: /tmp and HOME inside the box (removed after the job)
<logs>/merge-check/<jobId>/unit-<suite>.log   redacted full logs (kept for the last 50 jobs)
```

- Start-up: every job with `result.json` is done. Every other job is queued, ordered by `seq`. A job whose state was
  `running` is reset to `queued` with `attempts + 1`, its left checkout removed through `checks/left-checkouts.ts`,
  its box folder removed, its job cgroup killed and removed. It is run again from the start.
- A half-run is never green: nothing about suites is persisted before `result.json`, which is written once with all
  results; an unreadable `result.json` is treated as missing (re-run).
- Crash loop guard: after 3 attempts the job ends `not_run` / `interrupted` ("the service stopped during this job 3
  times"). The submitter decides what to do (GWP-592).
- Pruning: done jobs older than 14 days (or beyond the last 500) lose their folder and their `refs/merge-check/<jobId>`.

### 5.4 Running a job (`job.ts`)

1. Clamp the job's limits; create the job cgroup (5.5).
2. `detachedCheckout({ findRepo, remoteUrlNormalized, branch: base.branch, commit: base.commit, dest: jobs/<id>/checkout, fetchSha: true })`.
   `findRepo` reads the runner's repo registry from the data dir with the same module the runner uses.
3. `mergeOnto`: for each merge in order: make sure the commit exists (`hasCommit`, else `git fetch origin <branch>` and
   the commit), then, outside the box, in the checkout:
   `git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.name=merge-check -c user.email=merge-check@localhost
   merge --no-ff --no-edit -m "merge-check <ref>" <commit>`. On conflict: collect `git diff --name-only --diff-filter=U`,
   `git merge --abort`, finish with `status: 'conflict'`. After all: record `commit`, `tree` (`rev-parse HEAD^{tree}`),
   `git update-ref refs/merge-check/<jobId> <commit>` in the clone so GWP-592 can land exactly that commit.
4. Prepare (dependency install, offline) with the shared prepare adapter, launched in the box in **prepare mode**.
5. For each test: build argv (`suite.cmd`, or `withFiles(suite.handoffCmd, files)`), run `runUnitSuite` with
   `launch = boxLaunch(...)` in **suite mode**, `timeoutMs = min(suite.timeoutMin, job remaining)`.
6. `finally`: kill and remove the job cgroup, `co.cleanup()`, remove `jobs/<id>/box`; then write `result.json`.

One job at a time per service (config `concurrency`, default 1, max 2). No idle wait for the workstation: the limits do
that job (section 5.5); shifts are never delayed by a merge-check job.

### 5.5 Limits

Unit (root-owned, the runner user cannot raise them):

```
[Unit]
Description=Guildwise merge check (user <u>)
After=<runner unit>
PartOf=<runner unit>
[Service]
Type=simple
User=<u>
WorkingDirectory=<home>
Environment="HOME=<home>"  Environment="PATH=<same as runner>"  (+ NODE_EXTRA_CA_CERTS when the runner has it)
ExecStart="<runnerRoot>/current/aom-runner" merge-check serve
Restart=always
RestartSec=10
RestartPreventExitStatus=78
NoNewPrivileges=<same probe as the runner unit>
ProtectSystem=full
Delegate=cpu memory pids
CPUWeight=20
IOWeight=20
Nice=10
CPUQuota=<--merge-check-cpu, default 50% of the cores, at least 100%>
MemoryMax=<--merge-check-memory, default 25% of RAM, at least 4G>
MemorySwapMax=0
TasksMax=8192
[Install]
WantedBy=<runner unit>
```

`PartOf` + `WantedBy=<runner unit>`: `systemctl stop|restart|start` of the runner (and `guildwise-admin service
stop|start|restart`) also stops/restarts/starts the service. The runner's self-update restarts by exiting, which `PartOf`
does not see, so the service also watches `realpath(<runnerRoot>/current)` every 30 s: when it no longer equals its own
package dir it kills the running job (re-queued, 5.3) and exits 0; systemd starts the new version.

Per job (runner config `mergeCheck` in `config.json`, clamped to the unit totals): `cpus` (default 2), `memoryMb`
(default 4096), `pids` (default 4096), `jobMinutes` (default 60), `tmpfsMb` for `/dev/shm` (default 1024). With
`Delegate=`, the service moves itself into `<unit cgroup>/service` (the no-internal-process rule) and creates
`<unit cgroup>/jobs/<jobId>` with `cpu.max`, `memory.max`, `memory.swap.max=0`, `pids.max`. Every box process is started
as `sh -c 'echo $$ > "$1/cgroup.procs" && exec "$@"'` so it is in the job cgroup before `bwrap` starts. Timeout and cancel:
`capture` times out as today, then the service writes `1` to `cgroup.kill` (kills everything, also a daemonised Postgres
or a process that left the process group) and removes the cgroup. bwrap also gets `--die-with-parent`.

When the probe finds no writable delegated cgroup (no unit, old systemd, macOS, background mode) the service answers
every job `not_run` / `unavailable` with the reason, and `/v1/health` says why. It never runs a job without limits.

### 5.6 The box (`box.ts`)

One bwrap command per launch (prepare or a suite), environment over fd 3 (`sandboxEnvArgs`, as today):

```
bwrap --unshare-all (user, ipc, pid, net, uts, cgroup; no --share-net) --die-with-parent --new-session --cap-drop ALL
      --hostname merge-check   (env: --clearenv + --setenv over fd 3, as checkLaunch does)
      --ro-bind /usr /usr   (+ /bin /sbin /lib /lib32 /lib64 as binds, or --symlink usr/... on usr-merged hosts)
      --ro-bind /etc /etc
      --ro-bind /sys /sys
      --proc /proc  --dev /dev  --size <tmpfsMb> --tmpfs /dev/shm
      --tmpfs /run  --tmpfs /var  --dir /var/tmp
      --bind <job>/box/tmp /tmp                      (HOME=/tmp/home, TMPDIR=/tmp, AOM_TEST_TMP=/tmp/test-root)
      --bind <job>/checkout <job>/checkout           (read-write)
      --ro-bind <clone .git entries except config, config.worktree>   (scanCloneEntries; submodule git dirs the same way)
      --ro-bind <each toolchain dir> <same path>     (registry PATH dirs + env roots, after checkSafe)
      --ro-bind <shared cache> <same path>           (suite mode; prepare mode: --bind, as today's post-merge)
      --ro-bind <each approved program dir> <same path>  and  --ro-bind <job>/box/bin /opt/merge-check/bin (PATH first)
      --chdir <checkout>/<suite.cwd>
      -- [bridge script for declared services] argv...
```

Default deny, by construction: no `/home`, `/root`, `/mnt`, `/media`, `/srv`, `/opt` (except the box bin dir), `/var`
contents, `/run` contents (no D-Bus, systemd, Docker, `/run/user`), runner data dir (only the cache and the clone's git
entries are bound), no agent folders, no vaults. A path not bound does not exist inside the box: a test that opens it
gets `ENOENT` (a read error, which is what AC4 asks).

| Rule | How | Proof (real box test) |
| --- | --- | --- |
| Owner files | home not mounted | `cat <owner home>/<file>` fails |
| Sign-ins | `HOME_SECRETS` paths (incl. GWP-574's additions), `~/.codex`, `~/.gemini`, `~/.config/opencode`, `~/.local/share/opencode`, the agents' homes: none mounted; env scrubbed (`scrubEnv` rules + fd-3 env: no `ANTHROPIC_*`, `CLAUDE_*`, `OPENAI_*`, `GEMINI_*`, `GOOGLE_*`, `GH_*`, `GITHUB_*`, `AOM_*`, `SSH_AUTH_SOCK`, `GIT_ASKPASS`) | read of each path fails; `env` shows none of them |
| Runner secrets | `<data>/secrets`, `keys`, `config.json`, `session-env`, `outbox`… not mounted | read fails |
| Self-check | Before every launch `assertBoxSafe(spec)`: no bound path equals, contains or lies inside any `HOME_SECRETS` path, the runner data dir (except `cache` and the clone git entries), an agent home, the vault folders or the merge-check data dir; a bound program dir holds no file `isSecretFileName` matches. A failure refuses the job (`runner_error`), never runs it. | unit test with a planted path |
| No push | no network namespace route out; no credentials (above); clone `config` hidden (no remote, no helper); clone and all other repositories read-only or absent | `git push origin HEAD` fails; `git push <clone .git> HEAD:refs/heads/x` fails (read-only) |
| Network | `--unshare-net`: loopback only. Declared services: `decidePostMergeServices` + `allowedServices` → `startServiceForwards` + `CHECK_BRIDGE_SCRIPT` (same loopback port, Unix socket bridge) | TCP to an undeclared host/port fails; a declared service answers |
| Nested bubblewrap | no `--disable-userns`, no seccomp filter; `/usr/bin/bwrap` is visible (the `userns-bwrap` AppArmor fix applies by path) | `bwrap --ro-bind / / --unshare-net true` exits 0 inside the box |
| Unix sockets | no seccomp filter; `/tmp` writable | listen + connect on `/tmp/x.sock` |
| Throw-away Postgres | approved program `postgres` (bin dir of the newest `/usr/lib/postgresql/<v>/bin`, or a registered toolchain): `initdb -D /tmp/pg`, `pg_ctl -o "-k /tmp -c listen_addresses=127.0.0.1"` start; `/dev/shm` is a sized tmpfs | start, `psql -c 'select 1'`, stop |
| nginx | approved program `nginx` (`/usr/sbin/nginx`): `nginx -p /tmp/ng -c conf -e stderr` on a port > 1024 | start, `curl` loopback, stop |
| Assistant CLIs | approved programs `claude`, `codex`, `gemini`, `opencode` (5.6.1) | `<cli> --version` exits 0 with a fresh HOME |
| Clean-up | `co.cleanup()`, `rm -rf <job>/box`, cgroup removed | after a job neither folder exists, no process of the job is left |

Nothing in the box can reach the merge-check socket, the runner IPC socket or the Docker socket (none mounted).
`/etc` is the system's world-readable configuration; root-only files there stay unreadable by permissions.

#### 5.6.1 Approved programs (`programs.ts`)

Fixed list in code, each with how it is found and what is bound:

| Id | Found by | Bound read-only |
| --- | --- | --- |
| `claude` | the Claude Code adapter's detection (same binary agents use) | the resolved binary's folder only |
| `codex` | `detectCodex` (GWP-576 state) + `codexInstallDirs` | those dirs + the Node toolchain it needs |
| `gemini` | the Gemini adapter's detection + its package dir | package dir + Node toolchain |
| `opencode` | the opencode adapter's detection + its package dir (`.../node_modules/opencode-ai`) | package dir only (never `~/.local/share/opencode`, which holds its sign-in) |
| `postgres` | newest `/usr/lib/postgresql/<v>/bin` or a registered toolchain | that bin dir (`/usr` is bound anyway) |
| `nginx` | `/usr/sbin/nginx` | already under `/usr` |
| `bwrap` | `/usr/bin/bwrap` (root-owned) | already under `/usr` |

Each found program must pass the existing `lookupBin` R3 rule (only root or the runner user can change the file and the
folders above it) and the secret-file scan. The box bin dir (`<job>/box/bin`, shown at `/opt/merge-check/bin`) holds
one symlink per program. A program that is not installed is listed in `/v1/health` as `missing`; a test that needs it
fails on its own ("command not found"), which `environmentProblem` reports as `could_not_run` with the tool named.
Installing a missing program (Postgres, nginx, Codex, Gemini) is DevOps work on the workstation, not this service's.
Inside the box the CLIs run with no sign-in: fresh HOME, no config dir variables, no keys, no network.

### 5.7 Reuse of the post-merge code (AC9)

`checks/suite-run.ts`:

```ts
export async function runUnitSuite(o: {
  launch: () => Promise<CheckLaunch>;       // checkLaunch(...) for post-merge, boxLaunch(...) for merge check
  checkoutPath: string;
  suite: IntegrationSuite;
  timeoutMs: number;
  logFile: string | null;
  prepNote: string;
  signal?: AbortSignal;
  spawnImpl?: typeof nodeSpawn;
  now?: () => number;
  afterTimeout?: () => Promise<void>;       // merge check: cgroup.kill
}): Promise<PostMergeSuiteResult & { timedOut: boolean }>
```

It is today's `runSuite` body moved verbatim (cwd check, `capture` with `lowPriority`, `stripAnsi`, redacted log,
`failingTestFiles`, `environmentProblem`, `judgeUnit`, `unitCounts`, `failingTests` with the folder prefix, redacted
messages, output tail, launch cleanup). `PostMergeRuns.runSuite` becomes a call with
`launch = () => deps.checkLaunch({... as today ...})`; the merge check maps `timedOut` to `outcome: 'timed_out'`.
No suite resolution is added: suites arrive resolved in the job, as `postmerge.run` receives them.
`apps/runner/test/post-merge-runs.test.ts` must pass unchanged (it proves the after-merge run still works).

## 6. Risks and traps

1. **Builder cannot run the real box tests**: nested bwrap and `listen()` on Unix sockets fail in an agent sandbox (ledger
   f27642f1). Put every real-box test in `test/merge-check-box-real.test.ts`, skipped unless `AOM_BOX_REAL=1`; the tester
   runs it through DevOps or on devbox outside any sandbox. Unit tests use injected spawn/cgroup/fs fakes.
2. **Cgroup delegation details**: the service process must leave the unit's root cgroup first (`<unit>/service`), or the
   kernel refuses enabling controllers for children (EBUSY). Enable `+cpu +memory +pids` in `cgroup.subtree_control`.
3. **AppArmor userns restriction** (Ubuntu 24.04+): nested bwrap inside the box needs the same `userns-bwrap` profile the
   agents need. The probe reports `nestedBwrap: false` with the reason, and the doctor names the admin fix. Never fall
   back to a weaker box.
4. **Shared cache writes during prepare**: prepare gets the shared package cache writable (as today's post-merge does,
   and as agent shells already do). Suites get it read-only. A follow-up could give prepare a copy-on-write layer.
5. **Merges run git on agent-written content outside the box**: only `merge`, with hooks off and our identity; no
   checkout filters beyond what `detachedCheckout` already runs. No repository script runs outside the box.
6. **Disk**: one checkout + `node_modules` per job; removed after each job; `sweep` at start covers crashes.
7. **`PartOf` and the exit-restart**: covered by the `current` watch (5.5); test both paths.
8. **Old installs**: the unit only exists after `guildwise-admin service install` or `fix merge-check-unit` runs as
   root. Until then the doctor shows `needs_you` with the fix id, and `fix --needed` installs it.
9. **GWP-574 / GWP-576 in flight**: depend on their exported lists and detectors, do not copy paths.

## 7. Acceptance criteria → design → test

| AC | Design | Test |
| --- | --- | --- |
| Separate process, installed/updated by the runner's installer/update path, stops/starts with it | 5.5 unit, `PartOf`/`WantedBy`, `current` watch, admin fix | `test/admin/*`: `serviceInstall` writes both units with the right text, `serviceRemove` removes both, `serviceControl` restarts both, `fix merge-check-unit`; service test: `current` switched → running job re-queued, exit 0 |
| Limits configurable; over-time job killed and reported `timed_out` | 5.5 | unit: clamping, cgroup files written, `cgroup.kill` on timeout; a hanging suite (`sleep 600`, limit 1 min injected) → `timed_out`, never `passed`; real: hanging suite killed in the box |
| Merge onto the given commit in a fresh checkout; per-suite pass/fail, failing names, redacted log, duration, tested commit | 5.2, 5.4, 5.7 | `test/merge-check-job.test.ts` with a temp git repo: two branches merged in order, tree recorded, conflict → `conflict` with files, failing vitest output → failing names, secret in output → `***` |
| Cannot read owner files, sign-ins, runner secrets | 5.6 allow-list + self-check | real: probes for each path in the test plan; unit: `assertBoxSafe` refuses planted paths; bwrap argument snapshot has no `/home` bind but the listed ones |
| No push, no network except declared services | 5.6 | real: `git push` to origin and to the clone fail; undeclared host fails; declared service (a loopback listener started by the test) answers |
| Nested bwrap, Unix sockets, Postgres, nginx, approved CLIs without sign-in | 5.6, 5.6.1 | real: each probe; Postgres/nginx/CLI probes skip with a named reason when the program is `missing` on the host, and the test prints which ran |
| Checkout and HOME removed after each job | 5.4 step 6 | unit + real: folders gone after pass, fail, conflict, timeout, cancel |
| Resume after stop/restart; running job re-run from start | 5.3 | `test/merge-check-store.test.ts`: queued jobs resume in order; a `running` job is re-queued with `attempts+1` and its checkout removed; no `result.json` before the end; 3 attempts → `interrupted` |
| Post-merge code reused | 5.7 | `post-merge-runs.test.ts` unchanged and green; `suite-run.test.ts` covers the moved function; no second copy of `judgeUnit`/`failingTests` calls in `merge-check/` (review check) |

## 8. Decisions for the owner (the design gate)

- **D1 Box identity**: same OS user as the runner, isolated by an allow-list mount namespace (recommended), not a
  dedicated OS user (later hardening card).
- **D2 Platforms**: Linux with systemd only in v1. macOS, WSL without systemd and the background launcher: the service
  reports `unavailable` and the after-merge run stays the only check there. A macOS box needs its own card.
- **D3 Default limits**: service total 50% of the cores and 25% of RAM (at least 4 GB), one job at a time; per job
  2 CPUs, 4 GB, 4096 processes, 60 minutes, 1 GB `/dev/shm`. Changeable with `guildwise-admin` (totals) and the runner
  config (per job, clamped).
- **D4 Approved programs**: `claude`, `codex`, `gemini`, `opencode` (the installs the runner's adapters detect),
  `postgres`, `nginx`, `bwrap`. Missing ones are reported, not installed by the service.
- **D5 Shared cache**: writable during the dependency install (as today), read-only for the tests.
- **D6 Tested commit pinned** as `refs/merge-check/<jobId>` in the runner's clone, so the queue (GWP-592) can land
  exactly what was tested.

## 9. Test split (who runs what)

- Builder (unit, in the build sandbox): shared schemas, store/resume, limits/clamping with a fake cgroup fs, `mergeOnto`
  with temp repos, `runUnitSuite` (moved), `assertBoxSafe`, bwrap argument building, admin unit text, client/API with an
  in-process server on a temp socket path (skip cleanly if the sandbox refuses `listen` on a Unix socket, and say so).
- Tester / DevOps on the host, outside any sandbox: `AOM_BOX_REAL=1 pnpm --filter @aom/runner exec vitest run
  test/merge-check-box-real.test.ts`, plus an install/update check on devbox (`guildwise-admin service install`, runner
  update → service restarts on the new version, a running job re-runs).
- Existing: `apps/runner/test/post-merge-runs.test.ts` must stay green.
