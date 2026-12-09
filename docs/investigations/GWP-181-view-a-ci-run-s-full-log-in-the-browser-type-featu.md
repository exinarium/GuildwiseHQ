# GWP-181: View a CI run's full log in the browser

Backlog item: 0694a10d-9a53-4968-8055-85aeafe83ce5 (found on GWP-61).

## Question

A CI run (GWP-61) leaves one full, masked log file per job on the workstation that ran it
(`<data>/logs/ci/<runId>/<ix>-<slug(job)>.log`). The browser shows only a tail of at most 200 lines and the file path.
How should a user open the whole log from the browser, fetched live from that workstation, with nothing stored on the
server? Older runners must not hang, and the runner must never read a file it was not meant to read.

## Findings

### What exists

| Area | Where | What it means for this card |
| --- | --- | --- |
| Log writing | `apps/runner/src/ci/run-jobs.ts` `runJob` | Each job writes `join(logDir, `${ix}-${slug(job.name)}.log`)` (mode 600). Every chunk goes through `redactSecrets` **before** it is appended, so the file is already masked on disk. ANSI codes are **not** stripped on disk. `ix` is the job's index in the definition, and it is also the index in `CiRunResult.jobs` (skipped jobs are pushed too, with `logPath: null` and no file). |
| Log dir | `apps/runner/src/ci/executor.ts` | `logDir = join(deps.logsDir, 'ci', p.runId)` with `deps.logsDir = this.paths.logs`. `pruneLogs()` keeps only the last 50 run folders, so an older run's log can be gone. |
| Tail masking | `ciLogTail` in `run-jobs.ts` | `stripAnsi(redactSecrets(text))`, then it drops blank lines, cuts each line to 500 characters and keeps at most 200 lines and 16 000 bytes. |
| Size of a job log | `CHECK_OUTPUT_CAP = 2 MiB` per step in `apps/runner/src/checks/run.ts`, up to 50 steps | A job log can reach about 100 MiB in theory. The runner must read only a window at the end of the file, not the whole file. |
| Secret registry | `apps/runner/src/secrets/redact.ts` | The registry covers the whole process. Granted CI secrets stay registered (`ci/secrets.ts`). The job's Postgres password is unregistered when the job ends, but what was already written stays masked. Masking again on read is defence in depth: it catches secret shapes and the secrets registered now. |
| Live request pattern | `CommitProbeHub` (`apps/server/src/delivery/commit-probe.ts`), `CiSourceReadHub` (`apps/server/src/delivery/ci-import.ts`); runner handlers `probeCommit`, `readCiSources`; dispatch in `Runner.onMessage` (`apps/runner/src/runner.ts` ~3456) | Each has a pending map with a dedupe key, a timeout, `onResult` (ignored if it comes from another connection), and `onDisconnect` that answers offline. The runner answers with a best-effort (not acked) `*.result` frame. |
| Gateway | `apps/server/src/runner-gateway/gateway.ts` | Result frames have a fast path (`probeAnswer`, `ciReadAnswer`) so they do not wait behind slow frames, and a content-bearing frame logs only issue **paths** when invalid. `onDisconnect` of each hub is called on socket close. |
| Older runner | `apps/runner/src/connection/client.ts` `onFrame` | An unknown frame type fails `ServerToRunnerSchema` and is **dropped silently**. Without a capability gate, the server would wait for the full timeout. A capability is needed. |
| Frame size | `apps/server/src/app.ts` websocket `maxPayload: 8 MiB` | A 1 MiB text is fine. Worst case for JSON escaping (C0 control characters become `\u00XX`, 6 bytes each) is about 6 MiB, still under 8 MiB. |
| Run's workstation | `ci_runs.workstation_id` (set by `CiRunRequested`, never overwritten by `CiRunFinished`) | The server knows which computer to ask. `ciRunDto` exposes only `workstationName`. |
| Authorisation of CI run views | `GET /api/projects/:id/ci-runs` and `ciChecksDto` | `requireUser` (401), then `loadVisibleProject` (404 `project not found` for a non-member; that is how the app hides a project from people outside it). |
| Error style of live reads | `importCiProposal` | Offline, timeout, outdated and failed reads come back as **409** with a code (`workstation_offline`, `timeout`, `runner_outdated`, …) and a plain message naming the computer. `ApiError.code` on the web side. |
| Web | `apps/web/src/components/delivery/CiRunResult.tsx` (`LastRun`, `JobResult`), rendered by `CiChecksBlock` on the Environments page | `JobResult` shows the tail (`data-testid="ci-log-tail"`) and "Full log on <computer>: <path>". `Dialog` (`components/ui.tsx`, size `xl`), `CopyButton` (`components/delivery/connect/CopyButton.tsx`) and a Blob download (`ceo/ActivityTab.tsx`) are already in the codebase. The existing test `apps/web/src/test/ci-run-result.test.tsx` mocks `../api/queries/ci-checks.ts` with only `useRunCi`. |
| Protocol test | `packages/shared/test/protocol.test.ts` | It needs a round-trip sample for **every** union member, so the two new frames need samples there. |

## Options compared

### 1. How the runner finds the file

| Option | Verdict |
| --- | --- |
| a. Use `CiJobResult.logPath` sent by the server | **Rejected.** That is a path supplied from outside, which the card forbids. |
| b. Read `result.json` of the run, take the job's `logPath`, then check it is inside the run folder | Works only for finished runs, and it still trusts a path string. |
| c. **Rebuild the path from `runId` (uuid) + job index: list `<logs>/ci/<runId>/` and take the regular file whose name matches `^<ix>-[a-z0-9-]{1,40}\.log$`** | **Chosen.** No outside string ever becomes part of the path. A uuid regex check plus `readdir` + `Dirent.isFile()` (symlinks are not files) + `O_NOFOLLOW` on open leave no way to traverse. Logs are per job, so the request names the run and the **job index** (0..19). |

### 2. Head or tail when the log is larger than the cap

The end, as the card prefers (**confirmed**). Failures, the `## exit N` lines and the "timed out" notes are at the end.
The runner reads only the last `cap + 64 KiB` bytes. After masking it cuts the text to `cap` bytes, then drops
everything up to and including the first newline. This removes a partial line, a broken UTF-8 character, and any
fragment of a secret that was cut at the read boundary (a fragment cannot be matched by `redactSecrets`, so it must
not be shown).

### 3. Cap and timeout

- **Cap: 1 MiB (1 048 576 bytes, UTF-8, after masking).** A `<pre>` renders this comfortably. Worst-case JSON is about
  6 MiB, under the 8 MiB WS limit.
- **Timeout: 15 s** on the server (`CI_LOG_FETCH_TIMEOUT_MS`). This is a local file read with no git fetch, so it is
  shorter than the commit probe's 25 s. `deadlineMs` goes in the frame like the other probes.

### 4. Older runners

Use a new capability **`ci-log-fetch:1`** (`CI_LOG_FETCH_CAPABILITY`), announced together with `ci-run:1` (Linux only,
since only those runners have CI logs). The hub refuses up front when the workstation's capabilities lack it:
409 `runner_outdated`, "<computer> needs an update to show full CI logs". This check is **strict**: a missing
`workstation_capabilities` row also counts as outdated, unlike `CommitProbeHub`. Nothing is sent, so nothing hangs.

### 5. Response shape

Follow `importCiProposal`: **200 with the log**, and **409 + code** for every "the computer could not give it" case.
The web side switches on `ApiError.code`. 404 is for "no such run/job in this project".

## Recommendation / design

### Shared (`packages/shared`)

`packages/shared/src/delivery/ci-run.ts`:

```ts
/** Announced with `ci-run:1` by a runner that answers `ci.log.fetch` (the full masked log of one job of a CI run). */
export const CI_LOG_FETCH_CAPABILITY = 'ci-log-fetch:1';
/** The most of a job log sent to the browser: its end, after masking (UTF-8 bytes). */
export const CI_LOG_FETCH_MAX_BYTES = 1_048_576;
```

`packages/shared/src/protocol/runner.ts`, next to the commit probe and CI read frames:

```ts
// ---------------------------------------------------------------- CI log fetch (full log of one CI job)
/** Server to runner: the full masked log of job `job` of CI run `runId`, read from this workstation's own CI log folder. Live, never queued. */
export const CiLogFetchSchema = msg('ci.log.fetch', {
  requestId: z.uuid(),
  runId: z.uuid(),
  /** The job's index in the run (CiRunResult.jobs order). Never a path. */
  job: z.number().int().min(0).max(19),
  deadlineMs: z.number().int().positive(),
});
export const CiLogFetchResultSchema = msg('ci.log.fetch.result', {
  requestId: z.uuid(),
  ok: z.boolean(),
  /** Masked (secrets redacted, ANSI stripped); the END of the log when truncated. */
  text: z.string().max(CI_LOG_FETCH_MAX_BYTES).optional(),
  /** Size of the log file on the workstation, in bytes. */
  totalBytes: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
  error: z.enum(['not_found', 'unreadable']).optional(),
  message: z.string().max(500).optional(),
});
```

Add `CiLogFetchResultSchema` to `RunnerToServerSchema` and `CiLogFetchSchema` to `ServerToRunnerSchema`. Do **not**
add either to the acked sets: they are best-effort like the probe frames, and a 1 MiB frame must never go to the
outbox. Add round-trip samples to `packages/shared/test/protocol.test.ts`.

`packages/shared/src/api/delivery.ts`:

```ts
/** The full masked log of one job of a CI run, read live from the workstation that ran it. Nothing is stored. */
export interface CiRunLogDto {
  runId: string;
  job: number;
  jobName: string;
  /** Masked; the end of the log when `truncated`. */
  text: string;
  /** Size of the log on the workstation (bytes). */
  totalBytes: number;
  /** Bytes in `text` (UTF-8). */
  shownBytes: number;
  truncated: boolean;
  computer: string | null;
}
```

### Runner (`apps/runner`)

1. `apps/runner/src/ci/run-jobs.ts`: export `maskCiLog(text) = stripAnsi(redactSecrets(text))` and have `ciLogTail`
   call it. The behaviour stays the same; this makes "masked exactly like the tail" true by construction.
2. New `apps/runner/src/ci/log-fetch.ts`:

```ts
export interface CiLogFetchDeps { logsDir: string } // `<data>/logs`
export interface CiLogFetchResult {
  requestId: string; ok: boolean; text?: string; totalBytes?: number; truncated?: boolean;
  error?: 'not_found' | 'unreadable'; message?: string;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MARGIN = 64 * 1024;

export async function fetchCiLog(deps: CiLogFetchDeps, msg: { requestId: string; runId: string; job: number }): Promise<CiLogFetchResult> {
  // 1. re-check inputs (the handler may be called directly): runId a uuid, job an int 0..19, else not_found
  // 2. dir = join(deps.logsDir, 'ci', runId); readdir(dir, { withFileTypes: true }); ENOENT -> not_found
  //    "this computer has no log of that CI run any more (it keeps the logs of the last 50 CI runs)"
  // 3. entry = entries.find(e => e.isFile() && new RegExp(`^${job}-[a-z0-9-]{1,40}\\.log$`).test(e.name))
  //    none -> not_found "the log of this job is no longer on this computer"
  // 4. fh = await open(join(dir, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW); st = await fh.stat(); !st.isFile() -> not_found
  // 5. window = Math.min(st.size, CI_LOG_FETCH_MAX_BYTES + MARGIN); read `window` bytes at st.size - window; close in finally
  // 6. let text = maskCiLog(buf.toString('utf8')); let truncated = st.size > window;
  //    if (truncated) text = dropFirstLine(text)            // partial line / secret fragment at the read boundary
  // 7. if (Buffer.byteLength(text) > CI_LOG_FETCH_MAX_BYTES) { text = lastBytes(text, CI_LOG_FETCH_MAX_BYTES); text = dropFirstLine(text); truncated = true }
  //    dropFirstLine: cut through the first '\n'; if there is none in the first 4 KiB, strip leading U+FFFD only
  // 8. return { requestId, ok: true, text, totalBytes: st.size, truncated }
  // any other fs error -> unreadable, message with errText (masked, <= 500 chars), never the content
}
```

   The function takes **only** `runId` and `job`. Any other field on the message (for example a `path`) is never read.
3. `apps/runner/src/runner.ts`:
   - capabilities (~2698): `...(platform() === 'linux' ? [CI_RUN_CAPABILITY, CI_RUN_STARTED_CAPABILITY, CI_LOG_FETCH_CAPABILITY] : [])`
     with a one-line comment.
   - `onMessage`: `case 'ci.log.fetch': void fetchCiLog({ logsDir: this.paths.logs }, msg).then((r) => this.client.send('ci.log.fetch.result', { ...r })).catch(() => this.log.warn(`CI log fetch ${msg.requestId} could not be answered`)); break;`
   - Never log the text.

### Server (`apps/server`)

1. New `apps/server/src/delivery/ci-log.ts`:
   - `CiLogHub`, a copy of the `CiSourceReadHub` shape: `fetch(workstationId, runId, job, timeoutMs = CI_LOG_FETCH_TIMEOUT_MS): Promise<CiLogAnswer>`,
     `onResult(conn, msg)`, `onDisconnect(workstationId)`. It checks the capability first (strict, see option 4), then
     `runners.get` (if missing: offline), then dedupes on `[ws, runId, job]`, sets a timer, and calls `runners.send('ci.log.fetch', {...})`.
     If `send` returns false, the answer is offline.
     ```ts
     export type CiLogAnswer =
       | { kind: 'log'; text: string; totalBytes: number; truncated: boolean }
       | { kind: 'failed'; error: 'not_found' | 'unreadable'; message: string }
       | { kind: 'offline' } | { kind: 'outdated' } | { kind: 'timeout' };
     ```
     `onResult` ignores answers that are unknown, late, or from another connection (log `requestId` only).
     It never logs the text.
   - `ciRunLog(ctx, user, projectId, runId, job): Promise<CiRunLogDto>`:
     1. `loadVisibleProject(ctx.pool, user.id, projectId)`
     2. `SELECT r.id, r.status, r.jobs, r.workstation_id, w.name AS workstation_name FROM ci_runs r LEFT JOIN workstations w ON w.id=r.workstation_id WHERE r.id=$1 AND r.project_id=$2`.
        If no row: `notFound('CI run not found', 'ci_run_not_found')`.
     3. `j = jobs[job]`. If missing: `notFound('job not found', 'ci_job_not_found')`. If `j.logPath === null`:
        `conflict('ci_log_none', 'this job has no log: it did not run')`. `logPath` is only checked for null. It is
        never sent anywhere.
     4. If `workstation_id` is null: `conflict('workstation_offline', 'the computer that ran this CI run is no longer connected')`.
     5. `a = await ctx.services.ciLog.fetch(ws, runId, job)`. Map the answer (`computer` = workstation name or `'the computer'`):
        - `outdated`: 409 `runner_outdated` "<computer> needs an update to show full CI logs"
        - `offline`: 409 `workstation_offline` "<computer> is offline: the full log is on it"
        - `timeout`: 409 `timeout` "<computer> did not answer in time"
        - `failed/not_found`: 409 `ci_log_missing` + the runner's message
        - `failed/unreadable`: 409 `ci_log_unreadable` + the runner's message
        - `log`: `{ runId, job, jobName: j.name, text, totalBytes, shownBytes: Buffer.byteLength(text), truncated, computer }`
2. `apps/server/src/context.ts`: `ciLog: CiLogHub` in services. `apps/server/src/app.ts`: `ctx.services.ciLog = new CiLogHub(ctx)` next to `ciSourceRead`.
3. `apps/server/src/runner-gateway/gateway.ts`: add a `ciLogAnswer(conn, text)` fast path (same shape as `ciReadAnswer`,
   head check for `"ci.log.fetch.result"`, invalid frame: log issue **paths** only, never content) to the
   `socket.on('message')` chain, and `ctx.services.ciLog.onDisconnect(gone.workstationId)` in `close`.
4. `apps/server/src/routes/delivery.ts`, next to `GET /api/projects/:id/ci-runs`:
   ```ts
   /** The full masked log of one job of a CI run, read live from the workstation that ran it. Nothing is stored. */
   app.get('/api/projects/:id/ci-runs/:runId/jobs/:job/log',
     { schema: { params: z.object({ id: z.uuid(), runId: z.uuid(), job: z.coerce.number().int().min(0).max(19) }) } },
     async (req) => { const s = await requireUser(ctx, req); return ciRunLog(ctx, s.user, req.params.id, req.params.runId, req.params.job); });
   ```
   No event, no table, no cache: nothing is stored server-side.

### Web (`apps/web`)

1. New `apps/web/src/api/queries/ci-log.ts`. It must be a separate file, so that the existing test's mock of
   `ci-checks.ts` stays valid:
   ```ts
   export function useCiRunLog(projectId: string, runId: string, job: number, enabled: boolean) {
     return useQuery({
       queryKey: ['ci-run-log', projectId, runId, job],
       queryFn: () => get<CiRunLogDto>(`/projects/${projectId}/ci-runs/${runId}/jobs/${job}/log`),
       enabled, retry: false, gcTime: 0, staleTime: 0, refetchOnWindowFocus: false,
     });
   }
   ```
2. New `apps/web/src/components/delivery/CiLogDialog.tsx`: `Dialog` with `size="xl"`, title `Full log: <job>`,
   description `<repo> · <shortCommit> · on <computer>`. The query runs only while the dialog is open.
   - Loading: a skeleton or "Reading the log on <computer>…" (`data-testid="ci-full-log-loading"`). The 15 s server
     timeout bounds it, so it can never spin forever.
   - Success: `<pre data-testid="ci-full-log" className="max-h-[70vh] overflow-auto whitespace-pre rounded bg-sunken p-2 font-mono text-xs">`.
     If truncated: `Callout` (`data-testid="ci-full-log-truncated"`) "The log is <size(totalBytes)>: this shows its
     last <size(shownBytes)>." Footer: `CopyButton` (`testId="ci-full-log-copy"`) and a Download button
     (`data-testid="ci-full-log-download"`, Blob `text/plain`, file `ci-<repo-slug>-<shortCommit>-<job-slug>.log`).
     Use `formatBytes` from `@aom/shared` (`packages/shared/src/attachments/index.ts`, gives `1.4 MB`) for the sizes.
   - Error (`ApiError`): `Callout tone="danger"` (`data-testid="ci-full-log-error"`, `data-code={code}`) with a
     specific heading per code, plus the server message:
     `workstation_offline` "The computer is offline", `timeout` "No answer in time", `ci_log_missing`
     "The log is no longer on the computer", `runner_outdated` "The computer needs an update",
     `ci_log_unreadable` / other "The log could not be read". Add a "Try again" button (`refetch`) for offline and timeout.
3. `CiRunResult.tsx`:
   - `CiRunResult` passes `projectId` to `LastRun`. `LastRun` passes `projectId`, `run`, and the job's index to `JobResult`.
   - In `JobResult`, next to the existing "Full log on <computer>: <path>" line, which **stays unchanged**, add a
     `Button size="sm" variant="ghost" data-testid="ci-view-full-log"` labelled **View full log**. It shows only when
     `job.logPath !== null && run.status !== 'running'`. It opens `CiLogDialog`.
   - The tail `<details>` and `data-testid="ci-log-tail"` stay exactly as they are.

### Docs

- `docs/RUNNER.md`, CI run section (~2752): `ci.log.fetch` / `ci.log.fetch.result`, capability `ci-log-fetch:1`. The
  runner resolves the file from run id and job index only, masks it like the tail, sends at most the last 1 MiB, and
  answers `not_found` once the run's logs are pruned.
- `apps/web/src/help/page-help-content.ts` (CI run entry ~202): add "View full log opens the whole masked log, read
  live from the computer that ran it."

## Acceptance criteria → design

| Acceptance criterion | Where it is met |
| --- | --- |
| "View full log" on a run whose workstation is online shows the full log | `JobResult` button → `CiLogDialog` → `GET …/ci-runs/:runId/jobs/:job/log` → `CiLogHub` → `ci.log.fetch` → `fetchCiLog` → `ci.log.fetch.result` |
| Masked exactly like the tail (secrets, ANSI) | The file is redacted on write. On read, the runner applies `maskCiLog` = the same `stripAnsi(redactSecrets())` that `ciLogTail` now calls. The boundary fragment is dropped. Unmasked text never leaves the runner. |
| Over the cap: cut, UI says truncated and shows the total size | Runner tail window + 1 MiB cut, `truncated`, `totalBytes`. DTO `shownBytes`. Truncated `Callout` |
| Only the requested run's file; unknown run or a path is refused | No path in the frame schema. uuid + int re-check. `readdir` of `<logs>/ci/<runId>` and match on name, `isFile()`, `O_NOFOLLOW`. Unknown run gives `not_found`. Server: run must belong to the project (404) |
| Offline / timeout / gone gives a specific message | Hub answers offline (no connection, send failed, disconnect), timeout (15 s) or outdated (capability). 409 codes map to specific UI texts. No endless spinner |
| Only users who may see the project's CI runs | Same guard as `GET /ci-runs`: `requireUser` (401) + `loadVisibleProject` (404 for a non-member, which is how the existing CI run views answer) |
| Tail and path display unchanged | `JobResult` keeps both. `ciLogTail` behaviour is unchanged (only factored through `maskCiLog`). The existing `ci-run-result.test.tsx` and `ci-run-jobs.test.ts` must pass untouched |
| Backlog id stays on the card | It is kept in the card and at the top of this report |
| Older runner gives a clear message, no hang | `ci-log-fetch:1` capability gate before sending: 409 `runner_outdated` |

## Tests (for the builder)

- **Runner** `apps/runner/test/ci-log-fetch.test.ts`, using a temp logs dir (follow the existing temp-root helper the
  runner tests use):
  - returns the masked text of `<ix>-<slug>.log`
  - a registered secret (`registerSecret`) and a shape secret (`ghp_…`) are redacted
  - ANSI codes are stripped
  - a file over 1 MiB gives `truncated: true`, `totalBytes` = file size, text ≤ 1 MiB, ends with the file's last line,
    starts on a line boundary
  - unknown run id gives `not_found`
  - non-uuid run id gives `not_found`, and no fs access outside the logs dir (use a spy, or put a sibling file in place
    and assert it is not returned)
  - a message with an extra `path: '/etc/passwd'` still reads only the run's own file
  - a symlink `0-x.log` → outside file is not followed (`not_found`)
  - a missing job file gives `not_found`
  - `ciLogTail` output is unchanged for the existing fixtures
- **Shared**: protocol samples for both frames, and a schema test that `ci.log.fetch` has no path field.
- **Server** `apps/server/test/ci-log.test.ts`, using the existing world/fake-runner helpers:
  - the hub sends `ci.log.fetch` to the run's workstation and resolves on the result
  - an answer from another connection is ignored
  - timeout (short `timeoutMs`) gives `timeout`
  - offline when not connected and on `onDisconnect`
  - no capability gives `outdated` and **no frame is sent**
  - route: 200 DTO, 409 codes for each answer, 404 for a run of another project and a bad job index, 401 without a
    session, 404 for a non-member
- **Web** `apps/web/src/test/ci-full-log.test.tsx`:
  - the button shows only for jobs with a `logPath` and a finished run
  - the dialog renders the text
  - the truncated notice shows both sizes
  - each error code gives its message
  - Copy and Download exist
  - the existing `ci-run-result.test.tsx` passes unchanged
- **E2E** (tester, new spec): run CI on a workstation, open View full log, check it matches the masked log and that the
  secret is absent; then stop the runner and check the offline message. No existing E2E spec references these test ids,
  so no spec change is needed.

## Risks

- **Large frames on the in-order chain.** These are handled on the fast path, so a 1 MiB answer does not delay other
  frames. It is parsed once.
- **Secret fragment at the read boundary.** It is removed by dropping the first line of a truncated window. The
  window margin (64 KiB) is far larger than any secret.
- **Pruned logs.** Only the last 50 runs are kept. That case gives `ci_log_missing` with a message that says so.
- **Running runs.** `jobs` is empty until the run finishes, so the button only appears on finished runs (as designed).
  The runner would read a partial file without trouble if asked.
- **Size.** About 300 to 400 lines of product code across shared, runner, server and web, plus tests. That is more
  than the card's "S".
