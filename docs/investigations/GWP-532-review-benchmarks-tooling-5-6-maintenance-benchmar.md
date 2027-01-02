# GWP-532: maintenance benchmark: secret scan, async output copy, missing-folder log, working branch

Part 5 of GWP-507. Repository GuildwiseHQ, target branch `development`. Design for the build.

## 1. The question

The review benchmark that the runner runs under the maintenance permission (`apps/runner/src/maintenance/benchmark.ts`,
`BenchmarkService`) has four defects:

1. The output scan (`maintenance/secret-scan.ts`) deletes a sample when a secret *shape* matches, even when no real
   credential is in it.
2. The copy of the output after a run is synchronous on the runner's event loop.
3. A missing folder is skipped silently.
4. It runs on `origin/HEAD` (or the literal `origin/main`), not on the project's working branch.

## 2. Findings (code read at `fa0430146`)

### 2.1 Secret scan

`holdsSecret(text, values)` is true when either:

- a needle (a sign-in value from `secretValues()`, or its base64/base64url form, at least 8 characters) is in the text,
  or
- `redactSecrets(text) !== text`.

`redactSecrets` = `redact` (the process registry: the sudo password) **plus** the shape rules: private-key blocks,
`Bearer|Basic <8+>`, token prefixes (`sk-`, `ghp_`, `AKIA`, `eyJ…` and others), URL credentials, and `KEYED_SECRET`
(`password|secret|token|api_key|authorization|credentials… = / : value`).

The benchmark fixture trips the shape rules all the time. `fixture/src/payments/client.ts:39` has
`authorization: \`Bearer ${this.apiKey}\``, which matches both `KEYED_SECRET` and the Bearer rule. `fixture/src/util/log.ts`
names `token|secret|password`. Every sample whose transcript or diff quotes those lines is deleted, so the run loses
exactly the review evidence it exists to produce. That is the "pattern-only" bug.

A second, older defect sits in the same function. `lstatSync` / `readFileSync` errors are not caught per file. One
unreadable file throws out of `scanOutput`, `finish()` catches it as `withheld = []`, and `copyForShift` then copies the
whole **unscanned** tree into the shift's request folder. That fails open. Since this card touches the scan, the builder
fixes it here (§4.1): it is the same function, and the card's constraint "never weaken the scan for real credentials"
covers it.

`scanOutput` has one caller, `BenchmarkService.finish`. `redactSecrets` has many callers. It is not changed.

### 2.2 The copy ("restore-point copying")

The benchmark has no restore-point code. `box/restore-points.ts` (`RestorePoints`) is used only by `MaintenanceService`
(restore, record before an outside run), which the card's constraints keep unchanged. The copy the card means is the
benchmark's end step in `finish()`:

- `copyStaged(out)`: `cpSync` of one `staged.json`.
- `copyForShift(job)`: `rmSync` + `cpSync(out → <run>/share, recursive)` + `renameSync(share → <requestDir>/benchmark-<runId>)`.

Both are synchronous, on the main thread, over the full output tree (console log up to 20 MB plus samples). Card point 2
is read as "the benchmark output copy". This is recorded here so nobody looks for a restore-point change.

(`RestorePoints.record` also copies up to 2 GiB synchronously, via `copyFileSync` in a loop. That is out of scope by the
constraint, so it goes to the backlog as a suggestion.)

### 2.3 Missing folders

All of these fail silently:

- `copyForShift`: `requestDir` set but gone, or not a directory, returns `null` with no line. The end note only says "no
  copy was made".
- `scanOutput`: `readdirSync` failure on the root output folder returns silently. The later `writeFileSync` of
  `secret-scan.txt` then throws, and `finish` swallows it.
- `copyStaged`: `result.json` names a set checksum but `<data>/benchmarks/review/<id>/staged.json` is missing. It returns
  silently.

`MaintenanceLogEvent.decision` is `'allowed' | 'refused'`. It is mirrored by `DevopsAuditEntrySchema.decision` in
`packages/shared` and sent to the server, so a new value would be a protocol change.

### 2.4 Working branch: the brief does not carry it

`start()` uses `git symbolic-ref refs/remotes/origin/HEAD` and falls back to `'origin/main'`. The GWP-426 design (D1)
asked for `origin/<workingBranch>`. The build swapped in `origin/HEAD` because the runner had no working branch at hand.

The card and the planning note say the working branch "comes from the project settings already sent to the runner"
(`msg.brief.project.workingBranch`). **For a DevOps shift that value is a placeholder.**
`apps/server/src/runner-gateway/brief.ts` (DevOps shift payload, around line 1671) builds
`project: { id: requestId, key: 'DEVOPS', name: 'DevOps', workingBranch: 'main', … }`. So `brief.project.workingBranch`
is always `'main'` for the maintenance verbs. Using it would only hard-code `main` in a new place.

Other sources:

| Source | Has the request card's working branch? |
|---|---|
| `msg.brief.project.workingBranch` | No: placeholder `'main'` for DevOps shifts |
| `RepoReport` (runner catalog, `findRepo`) | No field |
| `msg.devops.hygiene` / `scan.repos[].workingBranch` | Only for hygiene / scan requests |
| `msg.devops.card` (`devopsCardBrief`) | Not today. The card's repository row is already read there (`project_repos.name, remote_url_normalized`), and `project_repos.working_branch` / `projects.working_branch` are one column away |

The supervisor already builds `MaintenanceShift.remoteNormalized` from `msg.devops.card.remoteUrlNormalized`, so the
working branch belongs right next to it.

## 3. Options

### 3.1 Secret scan

| Option | Effect | Verdict |
|---|---|---|
| A. Classify the hit: `secret` = needle hit **or** `redact()` (registry) changes the text; `pattern` = only the shape rules in `redactSecrets` change it. Delete on `secret`, keep and flag on `pattern`. | Matches the card exactly. `redact.ts` is untouched. | **Chosen** |
| B. Keep deleting "strong" shapes (private-key block, `sk-…` tokens), flag only "weak" ones (keyed password, Bearer) | Needs a new split of the shared rules, or a copy of them. The card names "an example key format" as pattern-only. | Rejected |
| C. Redact pattern hits in place instead of keeping the file | Changes the evidence the benchmark scores. The card says "kept". | Rejected |

Option A is safe because the harness gets an environment built from nothing (`benchEnv`). The only credentials it can
hold are the main sign-in, which is a needle, and the registry secrets, which count via `redact()`.

### 3.2 Async copy

| Option | Verdict |
|---|---|
| `fs/promises.cp` (libuv thread pool; Node ≥ 22.23 per `package.json` engines, so `cp` with `verbatimSymlinks` is stable) plus `rm`/`rename`/`copyFile` from `fs/promises` | **Chosen** |
| A worker thread or child process | More moving parts for a plain copy |

### 3.3 Missing-folder log decision value

| Option | Verdict |
|---|---|
| `decision: 'allowed'` with explicit text (the same as the start and end lines, which are also notes of an allowed action) | **Chosen**: no protocol change |
| A new `'note'` decision | Changes `DevopsAuditEntrySchema` and the server. Out of scope. |

### 3.4 Working branch source

| Option | Verdict |
|---|---|
| A. Server adds an optional `workingBranch` to `DevopsShiftSchema.card` (`project_repos.working_branch ?? projects.working_branch`). Supervisor → `MaintenanceShift.workingBranch` → `StartInput.workingBranch`. Fail closed when it is absent. | **Chosen**: the field is additive, other runtimes ignore it, and it is the branch of the request card's own repository |
| B. Put the real project into the DevOps brief's `project` | Also changes `protectedBranches` in `devops/requests.ts` and every DevOps prompt. Too wide. |
| C. Runner remembers working branches from earlier card shifts or `repo.sync` | Not durable, and wrong after a settings change |

On fail-closed: an older server sends no `workingBranch`. The benchmark is then refused with a plain reason. It never
falls back to `origin/HEAD` or `main`. This keeps D1 (ledger 4fbb3dc6: only merged working-branch code runs next to the
main sign-in) strictly true.

## 4. Design

### 4.1 `apps/runner/src/maintenance/secret-scan.ts`

```ts
import { redact, redactSecrets } from '../secrets/redact.ts';

export interface ScanResult {
  files: number;
  /** Deleted: a real credential (a sign-in value or a registered secret), too large, or unreadable. */
  withheld: string[];
  /** Kept: only a secret *shape* matched (placeholder, example key, `password=`); names only. */
  flagged: string[];
}

type Hit = 'secret' | 'pattern' | null;
function secretHit(text: string, values: readonly string[]): Hit {
  if (values.some((v) => text.includes(v))) return 'secret';
  if (redact(text) !== text) return 'secret';          // a secret registered in this process
  return redactSecrets(text) !== text ? 'pattern' : null;
}
```

- `holdsSecret` is replaced by `secretHit` (it is module-private, with no other caller).
- Each entry in `walk` is handled in `try/catch`. On any error (lstat, read) the entry is **withheld**: `rmSync(p,
  { recursive: true, force: true })`, then the `.withheld.txt` marker, then its name goes to `withheld`. This fails
  closed and replaces today's throw-and-copy-unscanned.
- A sub-folder whose `readdirSync` fails is withheld the same way: removed, with a marker.
- The **root** folder missing (`readdirSync(dir)` fails): no throw. Return `{ files: 0, withheld: [], flagged: [],
  missing: true }` (add `missing?: boolean`) and write no `secret-scan.txt`. `finish` logs it (4.3).
- Files over 200 MB stay withheld, as today.
- `secret-scan.txt` gets a third block: `Files flagged (secret shape only, kept): N` plus the names. Names only, never
  matched text.
- Update the module doc comment: deleted only on a real credential; a shape-only match is kept and listed.

### 4.2 `apps/runner/src/maintenance/benchmark.ts`

**Job and result**

- `BenchmarkJob.flagged?: string[]`: relative names, at most 50 (keep the count separately if more:
  `flaggedCount?: number`, or store the names capped and the count in `endText`).
- `status()` returns `flagged: job.flagged ?? []`.
- `endText` appends `; N files flagged (secret shape only, kept)` when N > 0.
- `W.endNote` gets a `flagged: number` input and adds this sentence when it is greater than 0: "N files hold text shaped
  like a secret but no sign-in; they were kept and are listed in secret-scan.txt." (words.ts)
- The withheld wording stays.

**Async copy (point 2)**

- New `BenchmarkDeps.copyTree?: (from: string, to: string) => Promise<void>`. Default is an exported
  `copyTree = (from, to) => cp(from, to, { recursive: true, verbatimSymlinks: true })` from `node:fs/promises`. The dep
  exists for the event-loop test only, like `setTimer`.
- `copyStaged` becomes `async`: `await mkdir(...)` and `await copyFile(staged, …)` (from `fs/promises`).
- `copyForShift` becomes `async`: `lstatSync(reqDir)` may stay (one syscall); then `await rm(stage, …)`, `await
  this.copy(job.out, stage)`, and `await rename(stage, to)`. On error: `await rm(stage, …).catch(() => {})` and return
  `null`.
- `finish()`: `await this.copyStaged(...)`, then the scan (sync, see the note below), then `await this.copyForShift(job)`.

**Order and state during the async gap (important trap)**

- `this.live` stays set until the copy and `save(job)` are done, as today. A new `start()` is refused as busy, and
  `status()` shows the final state (set at the top of `finish`).
- Add `exited: boolean` to `Live`. Set `live.exited = true` as the first line of `finish()`, and let `stop()` return
  early when it is set. Without this, `enforceGrant()` (every 2 s) or the timeout timer can fire during the async copy.
  It would `kill(-pid)` an exited process group (whose pid may already be reused) and overwrite `job.state`
  (`completed`) with `stopped`.
- A runner restart during the copy: the registry still says `running`. `markStale` marks the job stopped (unchanged).
  The half-made `share` folder stays inside the run folder, and nothing reaches the request folder, because the rename
  is the last step.

Note: `scanOutput` stays synchronous. Its cost is mostly regex over text, which async reads would not move off the main
thread. Card point 2 is about the copy. Do not widen it.

**Missing folders (point 3)**

One `d.log` line each, `decision: 'allowed'`, kind `KIND`, naming the folder path (paths only, never content). Then the
run goes on to the end log and the end note:

| Folder | When | Text (inline in benchmark.ts, the same style as `refuse` / `endText`) |
|---|---|---|
| Output folder `job.out` | `scan.missing` | `Review benchmark under the maintenance permission: the output folder ${out} is missing; nothing was scanned or copied` (skip `copyForShift`) |
| Request folder | `job.requestDir` set but `lstat` fails or it is not a directory | `…: the request folder ${reqDir} is missing; the output stays in ${out}` |
| Staged index folder | a valid set checksum in `result.json` but `staged.json` absent | `…: the staged folder ${dirname(staged)} is missing; no staged index was copied` |

`requestDir === null` (the shift had no request folder) is not a missing folder. It gets no line, as today.

**Working branch (point 4)**

- `StartInput.workingBranch?: string | null`.
- In `start()`, after the `remoteNormalized` check and **before** `repoOf`/fetch: if `!i.workingBranch ||
  !isSafeGitRef(i.workingBranch)` (from `@aom/shared`), refuse with `W.noWorkingBranch`.
- Replace the symbolic-ref lines (278–279) with `const branch = \`refs/remotes/origin/${i.workingBranch}\``. The full
  ref, so a local branch or a tag of the same name cannot be picked. The `rev-parse --verify ${branch}^{commit}` and
  `merge-base --is-ancestor` lines stay as they are. The "not found" refusal names the branch: `the working branch
  ${wb} was not found in the repository`.
- Drop the `'origin/main'` literal.

### 4.3 `apps/runner/src/maintenance/words.ts`

- `noWorkingBranch: 'The working branch of this repository did not come with the request, so the runner cannot tell
  merged code from a card branch. Ask again from the card after the server is updated, or ask the owner to run it in
  their own session.'`
- `endNote` gets the `flagged` sentence (4.2).

### 4.4 `apps/runner/src/maintenance/handler.ts` and `apps/runner/src/shifts/supervisor.ts`

- `MaintenanceShift.workingBranch?: string | null`. `handle()` passes `workingBranch: s.workingBranch ?? null` into
  `benchmark.start`.
- `supervisor.ts` (around line 4014, `handlerFor`): `workingBranch: s.msg.devops?.card?.workingBranch ?? null`, next to
  `remoteNormalized`.

### 4.5 `packages/shared/src/devops/index.ts` and `apps/server/src/runner-gateway/brief.ts`

- `DevopsShiftSchema.card`: add `workingBranch: z.string().max(200).optional()` with a doc line ("the working branch of
  the card's repository; the runner runs the maintenance benchmark only on it"). This is additive: an older runner
  ignores it.
- `devopsCardBrief`: read `working_branch` from `project_repos` (already queried when `card.repo_id` is set) and from
  `projects` (already queried for key and name). Emit `...(wb ? { workingBranch: wb } : {})` with
  `wb = repo?.working_branch ?? project?.working_branch`. This is the same precedence as `commands/shifts.ts:1657`.

### 4.6 Docs

`docs/RUNNER.md` around line 1026, the "Review benchmark with the main sign-in" paragraph. Say that:

- it runs on `origin/<working branch of the card's repository>` and is refused when the request carries none;
- only a file holding the sign-in (or a registered secret) is withheld, and a file that only looks like a secret is kept
  and listed in `secret-scan.txt` and the end note;
- a missing request or output folder is named in the DevOps log.

## 5. Tests (all unit; real git in a temp folder, fake child, as today)

In `apps/runner/test/maintenance-benchmark.test.ts`:

- `setup()` takes `workingBranch` (default `'main'`), and `start()` passes it through. `repos()` also creates a
  `development` branch on origin, one commit ahead of `main` (it holds the benchmark files), and origin HEAD stays
  `main`.
- **Existing tests stay green.** The first test still runs on `t.r.main` with `workingBranch: 'main'`. "Refuses a
  card-branch commit" still refuses `t.r.card` with `workingBranch: 'main'`. Assert that the refusal is the same
  `notOnBranch` text.

| AC | Test |
|---|---|
| (a) Real credential deleted and logged | Existing first test (needle in `console.log` and `events.jsonl`; `withheld: 2`; the end log says `2 files withheld`; the secret appears nowhere). Add a `secret scan` unit test: a registered secret (`registerSecret('…')` in the test, then `unregisterSecret` in `finally`) in a file → withheld. |
| (b) Pattern-only kept and flagged | `scanOutput` unit test: `a.txt` = `authorization: \`Bearer ${this.apiKey}\``, `b.txt` = `password = "changeme"`, `c.txt` = an AWS-shaped example key id built in the test from parts (`'AK' + 'IA' + 'X'.repeat(16)`, so no key literal sits in the source). All kept byte for byte, `flagged` lists all three, `withheld` is empty, and `secret-scan.txt` lists them under the flagged block. Service test: a sample with `Bearer placeholder-token-value` → still in the request-folder copy; `status().result.flagged` names it; the end log says `1 files flagged`; the end note has the flagged sentence. |
| (c) Async copy, the event loop keeps running | Unit test of the exported `copyTree`: a tree of about 50 files; a `setImmediate` loop counts ticks; `await copyTree(src, dst)`; expect ticks > 0 and the files equal. Service test: inject `copyTree` that wraps the real one and records the ticks before and after. Expect after > before, and `existsSync(copy)` is false right after `child.emit('exit')`, true after `idle()`. With `cpSync` the count would be 0. Also: `enforceGrant()` with the permission switched off during the copy → no `kill`, and the job ends `completed`. |
| (d) Missing folder logged, no crash | Update "without a request folder…": also expect a log line containing `the request folder ${join(root,'gone')} is missing`, and the end log and end note still come. New: remove `out` before the exit → a log line naming the output folder; the run ends with an end log, `withheld 0`, and no copy. New: `result.json` with a 16-hex checksum and no staged file → a line naming the staged folder. |
| (e) Non-default working branch | `workingBranch: 'development'` → the worktree cwd is `by-commit/<development tip>` (not `t.r.main`); `commit: <development tip>` is accepted. The same commit with `workingBranch: 'main'` → `notOnBranch` (this proves origin HEAD is not used). Without `workingBranch` → `W.noWorkingBranch`, nothing fetched or spawned, and a refusal logged. `workingBranch: '-x'` → refused. |
| Scan fails closed | `scanOutput` on a tree with an unreadable file (`chmod 000`; skip when running as root) → the file is withheld, not thrown. |

Elsewhere:

- `apps/runner/test/maintenance-dispatch.test.ts`: assert that the supervisor passes `workingBranch` from
  `devops.card.workingBranch` (next to the existing `requestDirs` assertion), and passes `null` when it is absent.
- `apps/server/test/ada-devops.test.ts` (or `outbox-work-ref.test.ts`): `devopsCardBrief` returns `workingBranch`. That
  is the repository row's branch when it is set, otherwise the project's. These need the test Postgres. If they cannot
  run in the builder shell, name them in the handoff for the tester.
- Run the runner unit suite, `maintenance*.test.ts`, `redact`-related tests (unchanged module), and the typecheck for
  runner, shared and server.

## 6. Acceptance criteria → design

| AC | Where |
|---|---|
| A real credential is deleted and logged, as today | 4.1 `secretHit` → `'secret'` (needles + registry); `endText` is unchanged for withheld |
| A pattern-only sample is kept and flagged in the result | 4.1 `flagged`, 4.2 `job.flagged`, `status`, `endText`, end note, `secret-scan.txt` |
| The copy is asynchronous; a timer fires during a copy | 4.2 `copyTree` (`fs/promises.cp`), async `copyStaged`/`copyForShift`, `live.exited` guard; test (c) |
| A missing folder logs a line naming it; no crash | 4.1 `missing`, 4.2 the missing-folder table; test (d) |
| Runs on the project's working branch; a non-default branch test | 4.2 working branch, 4.4, 4.5; test (e) |
| Unit test for each point | §5 |

## 7. Risks

1. **Older server**: no `workingBranch` means the benchmark is refused. This is intended (fail closed), and the refusal
   says why. The runner and the server ship from the same repository, so the window is short.
2. **Overlap**: GWP-512 edits `maintenance/handler.ts` `handle()`. This card adds one field to `MaintenanceShift` and
   one argument, so a conflict is trivial. GWP-528 (shift-start message) is not touched: the field travels in
   `devops.card`, not in the shift start schema.
3. **Registry `redact()` with a short sudo password** (3 characters or more) can match ordinary text and delete a
   sample. This is accepted: it is a real secret value by definition, and today's behaviour is already stricter.
4. **Never log values**: the new log lines carry folder paths and file names only. `maintenanceEntry` already runs
   `redactSecrets` over the text.
5. Out of scope, as a backlog suggestion: `RestorePoints.record` copies up to 2 GiB synchronously on the main thread
   before an outside DevOps run.
