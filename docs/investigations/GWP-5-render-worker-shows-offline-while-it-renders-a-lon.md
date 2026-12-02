# Render worker shows "offline" while it renders a long video

## Question

On 2026-12-01 the devbox GPU render worker (`devbox-gpu`, 1.10.1, nvenc) showed as **offline** on Platform > Video
while it rendered a 16-cue, 179.8 s video (claimed 19:07:44, `done in 369.8s` at 19:13:54). The worker was healthy.
Why does a busy worker look dead, and how do we keep it visibly alive (busy, "Rendering <post title>") without hiding a
worker that has really stopped, without changing the render job API, and without making renders more than 10% slower?

## Findings

### 1. Root cause: the render path blocks the Node event loop (synchronous child processes)

It is **not** CPU starvation. Almost every heavy step of `renderVideo` runs its child process with `execFileSync`.
That call freezes the worker's only event loop until the child exits, so the 60 s heartbeat `setInterval` in
`RemoteWorker.runJob` (`apps/server/src/video/remote-worker.ts:311`) cannot fire.

| Step (`packages/video/src/render.ts`) | Call | Blocks the loop? |
| --- | --- | --- |
| 1. speech: `speak(cues)` (line 254) | `voice.ts:99` `execFileSync(KOKORO_PYTHON, ...)` once per cue, inside a synchronous `cues.map` | **yes**, for the whole voice step (all cues in one block) |
| 2. timeline, `joinWavs` | sync file I/O, a few MB | ms only |
| 3. scene pictures + thumbnail: `renderPngs` | Playwright, async | no |
| 4. segments: `jobs.forEach(... encode(...))` (line 298) | `EncoderSession.encode` → `runFfmpeg` → `execFileSync` (`ffmpeg.ts:164`) | **yes**, for all segments |
| 6. final encode `encode(encodeArgs(...))` (line 380) | same | **yes** |
| `probeDuration(final)` (line 381) | `execFileSync` (`ffmpeg.ts:179`) | yes, short |
| `findFfmpeg` (line 235) | `execFileSync ffmpeg -encoders`, at most 3 tries | ~0.1–0.3 s, once |
| upload: `pushArtifacts`, `sha256File` | streams, async | no |

Matching the production log to this table explains every timestamp on the card:

- 19:07:44 claim. The claim route itself beats the render heartbeat (`render-jobs.ts:147`) and touches
  `last_seen_at`. The interval starts.
- ~19:07:45 → ~19:12:40 `speak()` runs 16 Kokoro processes back to back, all inside one synchronous call. **No timer
  fires for about 5 minutes.** The rule `heartbeatStaleSeconds: 180` (`packages/shared/src/video/post.ts:32`) marks the
  render worker offline from about 19:10:45.
- Scene pictures (async): the overdue tick fires once, so `last_seen_at` moves to about 19:12:4x.
- 19:12:44 → 19:13:54 segments and final encode run synchronously, so the loop is blocked again.
- 19:13:54 the loop is free and the overdue tick fires. That is why `last_seen_at` "read 19:13:54 right after the
  render".
- Upload (async): heartbeats run normally until 19:16:18.
- The next render had 5 cues: its voice step took well under 3 minutes, so it never went stale.

The ~400% CPU of Kokoro is a side effect, not the cause. Docker `--cpus 4` (in `render-worker.sh`) is a CFS quota.
When the container uses up its quota, every process in it waits at most until the next 100 ms period, which is
milliseconds, not minutes.

### 2. Evidence (probe on this workstation, 16 cores)

A 200 ms `setInterval` in the parent while child Node processes burn the CPU for 3 s:

| Mode | Ticks in 3.2 s | First tick | Largest gap |
| --- | --- | --- | --- |
| `execFileSync`, 1 busy child (what `voice.ts`/`ffmpeg.ts` do today) | 2 | 3022 ms | **3022 ms** |
| `spawn` (async), 1 busy child | 16 | 200 ms | 201 ms |
| `spawn` (async), **32** busy children (2× more than the cores) | 16 | 200 ms | 204 ms |

A synchronous child stops the timer for its whole run time. An async child does not, even when the CPUs are
oversubscribed. The fix is to stop blocking the loop. Throttling the children is not needed.

The real reproduction (16-cue render against UAT on the devbox GPU worker, `last_seen_at` sampled every 15 s) needs
that machine and is left to the tester; see "Real check" below for the sampling commands. From the log above, the
expected "before" timeline is a gap of about 5 minutes during the voice step and about 70 s during encode.

### 3. Other facts that shape the design

- The heartbeat route already stores `busy: 'render'` in the `video_worker_render` beat (`render-jobs.ts:246`), and
  the claim route overwrites it without `busy` (`render-jobs.ts:147`, every 15 s when idle). `workerHeartbeat`
  (`video-posts.ts:234`) ignores `busy`, and the shared `VideoWorkerBeatSchema` has no field for it. So the UI only
  knows online/offline.
- The in-process renderer (`sweep.ts:295`, beats every 30 s) calls the same `renderScript`, so it is also blocked
  today. The async fix repairs it too.
- `e2e/video/harness.ts` (which builders may not edit) and the package tests use the **synchronous** `speak`, `mux`,
  `toMp4`, `runFfmpeg` and `probeDuration`. These exports must stay synchronous with unchanged signatures.
- `EncoderSession` failure handling parses the thrown message with `nvencReason`, which expects the
  `ffmpeg failed: <stderr tail>` format.
- The voice step takes about 280 s of the 370 s render. Capping Kokoro to cores−1 threads (3 of 4) would make that
  step about 25–33% slower, roughly a 20% slower render. That fails AC 5.

## Options

| Option | Fixes the cause? | Render time | Effort / risk |
| --- | --- | --- | --- |
| A. Thread caps (Kokoro, ffmpeg ≤ cores−1) | **No**: the loop is still blocked by `execFileSync` for the whole voice step | voice ~+25–33% → fails AC 5 | low |
| B. `nice` the children | **No**, for the same reason | ~0 | low |
| C. Heartbeat in a `worker_threads` thread or a side process | Masks it: beats flow while the main thread is frozen | 0 | medium-high: the thread needs its own fetch, token and CA. Lease-lost state must cross threads. Tests can't inject `deps.fetch`, and the in-process test server runs on the frozen main thread. A "busy" status then hides a hung main loop. The in-process path stays broken. |
| **D. Run every render child process asynchronously (`spawn`), keep the heartbeat on the main loop, add a delay detector** | **Yes** | 0 (same processes, same arguments, still one after another) | medium: async siblings of the sync helpers, `renderVideo` awaits them |

**Recommendation: D**, plus the status and logging work below. A is rejected because of AC 5. B is not needed (see the
probe) and is the first fallback if the real check still shows late beats. C is rejected because it treats the
symptom and would make a frozen worker look alive, which the card forbids.

## Design

### 1. `packages/video`: an async process runner and async render primitives

New `packages/video/src/process.ts` (exported from `index.ts`):

```ts
export class ProcessError extends Error {
  constructor(readonly bin: string, readonly code: number | null, readonly signal: NodeJS.Signals | null,
              readonly stderr: string) { super(`${basename(bin)} exited ${code ?? signal}`); }
}
export interface RunProcessOptions {
  cwd?: string;
  /** Written to stdin, then stdin is closed (Kokoro reads the text there). */
  input?: string;
  /** 'pipe' keeps only the last `tailBytes` (default 64 KiB) so a chatty process never grows memory. */
  stdout?: 'ignore' | 'pipe';
  stderr?: 'ignore' | 'pipe' | 'inherit';
  tailBytes?: number;
}
/** Runs a process without blocking the event loop; resolves on exit 0, rejects with ProcessError otherwise. */
export function runProcess(bin: string, args: string[], o: RunProcessOptions = {}):
  Promise<{ stdout: string; stderr: string }>;
```

Implementation notes: use `spawn`, not `exec`, so there is no shell and no maxBuffer kill. Reject on `'error'`
(ENOENT). Attach an `'error'` handler on `child.stdin` (EPIPE when the child exits early). Resolve or reject on
`'close'`.

Async siblings. The sync functions stay exactly as they are for e2e and the tests:

- `ffmpeg.ts`: `runFfmpegAsync(args, { cwd?, bin? }): Promise<void>`, with the same arguments and the same
  `ffmpeg failed: <last 2000 chars of stderr>` error as `runFfmpeg`. `probeDurationAsync(file, bin)` uses the same
  `Duration:` parse. Factor the parse into a shared helper so the two cannot drift.
- `voice.ts`: `speakAsync(cues): Promise<Spoken[]>` has the same cache key, `.part` + rename and error text as `speak`.
  It runs the cues **one after another** (`for ... of` + `await runProcess(KOKORO_PYTHON, [...], { input: speech,
  stderr: 'inherit' })`; Piper the same). Do not run cues in parallel: Kokoro already uses every CPU, and doing so would
  change memory and timing. Optionally pass `onCue?(i, n)` so the worker can name the step.
- `gpu.ts` `EncoderSession`: `encode(...)` becomes `async encode(...): Promise<void>`. The `run` option type becomes
  `(args, opts) => void | Promise<void>` and defaults to `runFfmpegAsync`. Fallback logic is unchanged
  (`await run(gpu)` in the try; on a throw, `nvencReason(err.message)` and `await run(cpu)`). The existing
  `gpu.test.ts` fakes are synchronous and keep passing. Update them to `await` anyway.
- `render.ts` `renderVideo`:
  - `spoken = await speakAsync(cues)`.
  - **Replace `jobs.forEach(...)` with `for (const [i, job] of jobs.entries())` and `await encode(...)`.** This is the
    main trap. With `forEach` and an async `encode`, every segment would encode at the same time, memory would explode
    and `segFiles` order would no longer be guaranteed.
  - `await encode(encodeArgs(...), ...)` for the final encode, then `await probeDurationAsync(final, ff)`.
  - Leave the small sync work as it is (`joinWavs`, `writeFileSync` of captions/description/log, `findFfmpeg` once,
    `wavSeconds`). Each takes milliseconds and the delay detector would catch a regression. Memoizing `findFfmpeg` per
    encoder list is optional.
  - New option `onStep?: (step: RenderStep) => void`, with
    `type RenderStep = 'voice' | 'pictures' | 'thumbnail' | 'segments' | 'encode' | 'finish'`, called at the start of
    each step. It is purely additive; no current caller passes it.

No thread or priority change: `AOM_VIDEO_ENCODE_THREADS` and `resolveEncodeThreads` stay as they are (they apply to
libx264; NVENC ignores them). Kokoro keeps all CPUs.

### 2. `apps/server/src/video/remote-worker.ts`: heartbeat that tells on itself

Inside `runJob`:

```ts
const intervalMs = this.deps.heartbeatMs ?? RENDER_HEARTBEAT_MS;
const now = this.deps.now ?? Date.now;           // new optional dep, for tests
let step: WorkerStep = 'input';                  // 'input' | RenderStep | 'upload' | 'complete'
let lastBeat = now();
let inFlight = false;
const heartbeat = async () => {
  const t = now();
  const gap = t - lastBeat;
  lastBeat = t;
  if (gap > intervalMs * 1.5)
    this.log(`render worker: heartbeat delayed ${Math.round(gap / 1000)}s (render ${job.renderId}, step ${step})`);
  if (inFlight) return;                           // a slow request is not doubled
  inFlight = true;
  try { await this.call('POST', `/api/render/jobs/${job.renderId}/heartbeat`, { attempt: job.attempt, ...this.encoderBody() }); }
  catch (err) { /* unchanged: 409 → lost = true; log */ }
  finally { inFlight = false; }
};
```

- Send **one heartbeat right after the input fetch** (`await heartbeat()` before `rm`/`mkdir`). The status then turns
  "Rendering <title>" within seconds instead of after 60 s. This is the same route with the same body, so the contract
  is unchanged (rate limit 120/min: no issue).
- Pass `onStep: (s) => { step = s; }` to the renderer: add it to the `RemoteRenderFn` opts type and to
  `defaultRender` → `renderScript` (it spreads the options into `renderVideo`). Set `step = 'upload'` before
  `pushArtifacts` and `step = 'complete'` before the complete call.
- Keep `RENDER_HEARTBEAT_MS` (60 s) and `RENDER_IDLE_POLL_MS` (15 s). The probe shows the interval is fine once the
  loop is free: worst case is 60 s plus a request, well inside the 90 s target and the 180 s rule.
- Update the module header comment: renders never block the event loop, heartbeat every 60 s, a heartbeat more than
  90 s late is logged as `heartbeat delayed <N>s`.

### 3. Server status: busy with the post title, still offline when the beats stop

- `beatHeartbeat` info type (`video-posts.ts:223`) gains `renderId?: string`.
- The heartbeat route (`render-jobs.ts:246`) passes `{ busy: 'render', renderId: req.params.id, version: ... }`. The
  in-process sweep beat (`sweep.ts:296`) passes `renderId: r.id` as well. This is internal storage in
  `platform_settings`; the render job API is unchanged.
- `workerHeartbeat` (`video-posts.ts:234`) also returns
  `activity: { kind: 'render'; title: string | null } | null`:
  - `null` unless `running` (fresh, ≤ `heartbeatStaleSeconds`) **and** `value.busy === 'render'`;
  - when `value.renderId` is present, read
    `SELECT p.title FROM video_renders x JOIN video_posts p ON p.id = x.post_id WHERE x.id=$1 AND x.status='rendering'`.
    No row means the render already finished (the next claim clears `busy` within 15 s), so return `null`. Otherwise
    return `{ kind: 'render', title }`;
  - when there is no `renderId` (an older worker or server), return `{ kind: 'render', title: null }`.
- `packages/shared/src/video/post.ts` `VideoWorkerBeatSchema`: add
  `activity: z.object({ kind: z.enum(['render']), title: z.string().nullable() }).nullable().optional()`. This is
  additive and optional, so older clients and servers keep working.
- `sweep.ts:1305` and `:1326` read only `running`/`version` and need no change.
- The offline rule is untouched: `running` is still "last beat ≤ 180 s ago". A killed worker keeps `busy` in the row,
  but `running` turns false after 3 minutes, so `activity` is `null` and the UI shows offline. Nothing is marked busy
  without live heartbeats.

### 4. Web: `apps/web/src/components/video/StatusStrip.tsx`

- `WorkerState` gains `activity: string | null`. In `workerStates`:
  `x.running && x.activity?.kind === 'render' ? (x.activity.title ? `Rendering ${x.activity.title}` : 'Rendering') : null`.
- In the strip, when `w.activity` is set, show `<Badge tone="info">busy</Badge>` followed by
  `<span data-testid="strip-worker-activity" className="max-w-[28ch] truncate" title={w.activity}>{w.activity}</span>`
  instead of the online badge. Otherwise show the current online/offline badge. Running workers keep the `outdated`
  badge as now.
- `Problems` and the `workerRunning` prop already key off `running` and need no change. `RenderWorkersCard` needs no
  change: it shows `last seen`, which now stays fresh.

### 5. Docs (requirement 5)

In `docs/VIDEO-RENDERER.md`, under "Remote render worker", add a short "Limits and heartbeat" paragraph:

- the hosted worker container runs with `--cpus 4 --memory 4g` (`render-worker.sh`). These limits are documented here,
  not changed;
- during the voice step Kokoro uses every CPU the container has. The worker does not cap its threads or lower its
  priority, because the voice step is about three quarters of the render time and a cap would slow every render. It
  stays responsive because every render process runs outside the worker's event loop;
- `AOM_VIDEO_ENCODE_THREADS` bounds libx264 only (memory, see above); NVENC ignores it;
- the worker heartbeats every 60 s while it holds a render (and once right after the claim). The Video page shows
  "Rendering <post title>" while beats arrive and offline once the last beat is more than 3 minutes old. A heartbeat
  more than 90 s late is logged as `render worker: heartbeat delayed <N>s (render <id>, step <step>)`.

Also extend the status line in "Worker roles" (`{ running, lastSeen, version, outdated }`) with `activity`.

## Tests

The `RemoteWorker` tests below use fake `fetch` with no database, following the existing `backoff` block in
`remote-worker.test.ts`. The package tests use fake executables written into a temp directory.

1. **`packages/video/test/process.test.ts` (AC 3, the "fails today" test).** Write a fake executable (a `#!/bin/sh`
   or `#!/usr/bin/env node` script, `chmod 755`) that burns a CPU for about 1.5 s (`node -e` busy loop) and, for the
   Kokoro variant, writes a valid WAV to the path after `--out` (use `writeSilentWav` from `audio.ts` to make the
   fixture).
   - `runFfmpegAsync([...], { bin: fake })`, while a 100 ms `setInterval` counts ticks: expect ticks ≥ 8 and the
     largest gap < 400 ms.
   - `speakAsync` of 2 cues with `AOM_VIDEO_HOME` (temp dir with empty `kokoro/kokoro-v1.0.onnx` and
     `kokoro/voices-v1.0.bin`) and `AOM_KOKORO_PYTHON=<fake>`. Set these env vars, then `vi.resetModules()` and
     `await import('../src/voice.ts')`, because the paths are module constants. Same assertions, and the returned
     durations match the fixture.
   - `EncoderSession` with the default runner and `gpu: null`, `cpuBin: fake`: same assertions.
   - Run against today's sync functions (`speak`, `runFfmpeg`), the same assertions fail (0 ticks, a gap of about
     3 s). Optionally keep one `it` that documents this with `speak` and asserts the gap is large.
2. **`apps/server/test/remote-worker.test.ts`, new `describe('heartbeat during a busy render')` (AC 3).**
   `RemoteWorker` with `heartbeatMs: 100`, a fake `fetch` that answers the claim with a job (a valid
   `RenderClaimResponse` with `uploadUrls: {}`), the input with `{renderId, attempt, script: {}, options: {label}}`,
   heartbeat with `{leaseUntil}` (recording `Date.now()`), complete with `{status: 'rendered'}`. `render` is a fake
   that awaits `runProcess(process.execPath, ['-e', <busy 1500 ms>])` and returns empty artifacts. Expect: the first
   heartbeat comes before the render starts, there are ≥ 8 heartbeats, the largest gap between heartbeats is below
   300 ms (3× the interval, standing in for the 3-minute rule), and no `heartbeat delayed` line.
3. **Same file, delayed-heartbeat log (AC 4).** Use a fake clock, either `vi.useFakeTimers()` or the new `now` dep
   plus `heartbeatMs: 60_000`. The fake render awaits a deferred promise and calls `opts.onStep('voice')`. Move the
   clock 200 s and fire the interval (`vi.advanceTimersByTimeAsync(60_000)`). Expect a log line matching
   `/heartbeat delayed 260s \(render .+, step voice\)/`. An on-time beat logs nothing.
4. **`apps/server/test/render-jobs.test.ts` (AC 3 status, AC 6).** After a claim and a heartbeat for an approved post,
   `GET /api/platform/video/status` → `render.running === true` and
   `render.activity` equals `{ kind: 'render', title: <post title> }`. Then `t.clock.advance(181_000)` →
   `render.running === false` and `render.activity == null`, so a worker killed mid-render shows offline. Also cover a
   finished render (complete) → `activity` null.
5. **`apps/web/src/test/video-panel.test.tsx` (test plan 3).** Add to the strip test: a `render` beat
   `{ running: true, activity: { kind: 'render', title: 'Ship it' } }` shows `busy` and "Rendering Ship it"
   (`strip-worker-activity`), with no "offline"; a stale beat with an activity (`running: false`) shows `offline`
   and no activity. Also unit-test `workerStates` directly.
6. **Regression:** `packages/video/test/gpu.test.ts` (awaited), `remote-worker`, `render-jobs`, `render-fallback`,
   `video-encode-threads`, `config-key-files` and `packages/video/test/encode-threads.test.ts` stay green. The render
   smoke test (`AOM_VIDEO_RENDER_TEST=1`) is for the tester on a machine with the voice.

## Real check (tester, devbox GPU worker against UAT)

Sample every 15 s during a 16-cue render (psql against UAT):

```sql
SELECT now() AS at,
       w.last_seen_at, round(extract(epoch FROM now() - w.last_seen_at)) AS behind_s,
       s.value->>'at' AS beat_at, s.value->>'busy' AS busy, s.value->>'renderId' AS render_id
  FROM render_workers w, platform_settings s
 WHERE w.name = 'devbox-gpu' AND s.key = 'video_worker_render';
```

(`\watch 15` in psql). Pass: `behind_s` never above 90, the Video page shows "busy · Rendering <title>" throughout,
`render.log` reports `done in` ≤ 406.8 s (369.8 s + 10%), and the worker log has no `heartbeat delayed`. Then
`render-worker.sh stop` mid-render (or while idle) and confirm offline appears once the last beat is more than
3 minutes old.

## Acceptance criteria → design

| AC | How it is met |
| --- | --- |
| `last_seen_at` ≤ 90 s behind during a 16-cue render | Every render child process runs asynchronously (§1), so the 60 s interval fires on time; an extra beat after the claim (§2). Checked in the real check. |
| Platform > Video busy / "Rendering <title>", never offline | `activity` from the fresh beat + `renderId` → post title (§3); strip badge (§4) |
| Automated CPU-bound test, fails today | Tests 1 and 2: real CPU-burning child processes through `speakAsync`/`runFfmpegAsync`/`EncoderSession` and the worker; the same assertions fail with `execFileSync` |
| `heartbeat delayed <N>s` test | Test 3 (fake clock) |
| ≤ 10% slower than 369.8 s | Same processes, arguments, threads and order; only the way Node waits changes. Measured in the real check. |
| Stopped worker offline after 3 min | Offline rule unchanged; `activity` only when `running` (§3); test 4 |
| Job API unchanged, existing tests pass | No route or schema of the render job API changes (`renderId` goes only into the internal beat row; `activity` is an optional field of the platform video status); regression list in test 6 |

## Risks and traps

- **`forEach` with an async `encode`** in `renderVideo` would run every segment encode at once. It must become a
  sequential `for ... of` with `await`.
- Keep the sync exports (`speak`, `runFfmpeg`, `probeDuration`, `mux`, `toMp4`) unchanged: `e2e/video/harness.ts` and
  `e2e/video/voice.ts` use them and builders may not edit e2e.
- `nvencReason` parses the error message, so `runFfmpegAsync` must keep the `ffmpeg failed: <stderr tail>` format.
- Kokoro reads stdin: write the text, `end()` stdin, and handle `stdin` `'error'` (EPIPE) so a crashing child rejects
  cleanly instead of crashing the worker.
- Keep stdout/stderr capture bounded (a rolling tail), not an unbounded buffer.
- The `activity` lookup adds one indexed query per status call, and only while a beat is busy.
- If the real check still shows late beats (unexpected), the delay log names the step. The first fallback is
  lowering the priority of render children (`os.setPriority(child.pid, 10)` right after `spawn`). Thread caps are not
  a fallback because of AC 5.

## Follow-up (outside this card)

Kokoro starts a new Python process and loads the 82M model once **per cue** (`kokoro-say.py`). One process speaking all
cues of a render would likely cut the voice step, which is about three quarters of the render time, a lot. Suggested
for the backlog.
