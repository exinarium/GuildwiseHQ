# GWP-221: Branded blog covers, composition jobs for the remote render worker

## Question

In production, branded blog covers are never made. The video worker runs `AOM_VIDEO_ROLE=publish` in the slim image, which has no browser, so `composeNext` never runs. The remote render worker on the DevBox has a browser, but it has no database access and no composition step. How do we let the remote render worker compose covers through the render job API, using the image-job protocol, while keeping:

- one candidate rule,
- one recording function (`recordComposedCover` with its `stale_cover` guard),
- the current backoff (3 tries, then an hour),
- the in-process `composeNext` path for a render role that has a database?

## Upload path prefix (for the edge card GWP-223)

```
PUT /api/render/composition-uploads/<jobId>/<file>?attempt=<n>&exp=<ms>&sig=<sig>
    <file> = composed-1200x630.png | composed-1080x1080.png | composed-1280x720.png
```

The edge prefix is **`/api/render/composition-uploads/`**. Only these uploads live under it. Every other composition route uses `/api/render/composition-jobs/…`, and those requests stay small (JSON bodies, and one GET with no body). The edge needs one plain prefix location, which nginx's longest-prefix rule prefers over `^~ /api/render/`, and no regex:

```nginx
location ^~ /api/render/composition-uploads/ {   # composition PNG uploads only: 6 MB
    client_max_body_size 6m;   # each PNG is at most 5 MB (BLOG_COVER_ASSET.maxBytes); the app refuses more
    ...same proxy settings, error_log crit and redacted access log as /api/render/...
}
```

## Findings

1. **Where composition runs today.** `composeNext` (`apps/server/src/video/compose.ts`) is called from `videoTick` (`sweep.ts:1944`) only when `role !== 'publish'`. It needs the DB (to read candidates, the background asset and the stream version) and a browser (`renderComposition`). Production has no process with both.
2. **The candidate rule.** `needsComposition(r)` (`commands/blog.ts:260`) is the source of truth in code. `COMPOSE_CANDIDATES_SQL` (`compose.ts`) is its SQL twin, and a test checks they agree (`blog-composed-cover.test.ts:391`). `composeNext` reads `COMPOSE_CANDIDATES_SQL LIMIT 50` and then filters in code with `needsComposition` plus the backoff map.
3. **The backoff lives in memory** (`failures` Map, `failureKey = id|title|bg`, `rememberFailure`). Tries 1 and 2 may run again right away. The 3rd try sets `nextAt = now + 1h` and resets tries to 0. This state is private to one process. The API process (which will serve claims) and a video worker process cannot share it, and the post API cannot show it. **The backoff must move to the database** so that both paths and the read model see the same state.
4. **Recording.** `recordComposedCover(ctx, postId, images, {backgroundKey, title}, by, expectedVersion)` (`commands/blog-cover.ts:249`) returns `stale_cover` (409) when the stream version, the title or the background changed. It does this *before* storing anything, and `ConcurrencyError` on append is also turned into `stale_cover`. Because of that guard, at most one composed image is recorded per stream version, whichever path makes it. That covers double recording. The claim lease only has to stop double *work*.
5. **The image-job pattern** (`video/image-jobs.ts`, `routes/image-jobs.ts`, migration `3041_image_jobs.sql`) is made of:
   - an operational table with no FK and no projection;
   - an advisory-locked claim (`pg_advisory_xact_lock(hashtext('image-job-claim'))`, `FOR UPDATE SKIP LOCKED`);
   - `attempts` as the claim counter, with `lease_until`, `claimed_at` and `claim_exp`, where `claim_exp` is the shared expiry of all upload links of one claim and identifies that claim;
   - heartbeat extending the lease up to a hard cap (`IMAGE_JOB_ATTEMPT_MAX_MS`);
   - `expireImageLeases` (a timeout counts as a failed attempt);
   - uploads staged in `image_job_files` (bytea), with bearer + signed link + `x-content-sha256` + content-length, so `pushFile` works unchanged;
   - `held()` returns 409 `lease_lost`;
   - the claim checks `workerOutdated` against `serverVersion` (409 `worker_outdated`) and calls `beatHeartbeat(ctx,'render',…)`;
   - routes registered inside `renderJobRoutes`, so they share `worker()` auth and the 120/min limit.
6. **The remote worker** (`remote-worker.ts`) runs `runWorkerLoops(video, image, stopping)`, which is `Promise.all` of the video loop and the optional `ImageWorker.run`. `ImageWorker` (`image-worker.ts`) has a clean template: claim, heartbeat interval with `lost` on 409, work, `pushArtifacts`, complete, and `fail` on error. The worker never imports DB code at runtime. `WorkerApi` is shared.
7. **`renderComposition`** (`packages/video/src/jobs.ts`) writes `<outDir>/composed-<w>x<h>.png` for hero, square and video in one `renderPngs` call (one browser launch). It returns `background: 'image' | 'plain'`. **If the background file cannot be read, it quietly falls back to the plain brand background.** `composeNext` does not check this today. A plain image recorded with a `backgroundKey` would be wrong, so both paths must refuse `background !== 'image'`. No change to `@aom/video` is needed: the worker reads the files back.
8. **The read model.** `postDto` (`commands/blog.ts:298`) already exposes `composedCover` and `composedPending: needsComposition(r)`. `SELECT_POST` (`blog.ts:203`) feeds `getPostRow`, `getPost` and the lists, so one column added there reaches every view. `apps/web` reads `composedPending` in `NetworkImages.tsx`. Leave it as it is; GWP-222 will move the UI to the new field.
9. **Consumers of `cover_composed`** (blog hero, og:image, link cards, the Instagram square in `instagram-cover.ts`, the 1280x720 asset) read the column through `coverRefOf` and `currentComposed`. They need no change. Once `recordComposedCover` runs, they all pick it up. The YouTube thumbnail of video posts is owned by GWP-139 (ledger fa2fd9a1). This card does not touch thumbnail logic.
10. **Signed links.** `render-io.ts` `signedQuery` and `verifySignedLink` are generic: method, id, attempt, name, exp. Image uploads add the name prefix `image:` to keep them apart. Composition uses the prefixes `compose:` for uploads and `compose-bg` for the background GET.
11. **Edge.** The read-only Guildwise-Cloud checkout has `location ^~ /api/render/ { client_max_body_size 1m; }`. A composed 1200x630 PNG over a photo-like background is often more than 1 MB. Until GWP-223 is deployed, such uploads get 413. The worker then reports `fail`, and after 3 tries the post shows *failed* with the 413 reason. That is visible, not a silent spin.

## Options compared

| | A. Claim-time discovery with a per-post state row (recommended) | B. Eager queue (enqueue sweep plus image-style job rows) | C. Give the publish image a browser |
|---|---|---|---|
| Finding work | The claim runs `COMPOSE_CANDIDATES_SQL` and `needsComposition`, which is the same as `composeNext` today | A scheduler sweep would have to insert `queued` rows, plus re-enqueue on every title or background change | Unchanged |
| Rule copies | One (the existing SQL and function) | Risk of drift: enqueue triggers, cancelling stale queued rows | One |
| Backoff | Stored on the row (`tries`, `not_before`), shared by both paths and visible to the API | Same, but spread over many job rows per post | Still in memory, invisible |
| "queued" state | Derived: needs composition, not running, not failed | Stored | n/a |
| Double work | Advisory lock plus PK `post_id` plus status `running` | Partial unique index | n/a |
| Fits constraints | Yes | Yes, with more moving parts | **No**: the publisher must stay slim (constraint) |

**Choice: A.** It follows the image-job protocol exactly where the card asks for it (auth, version header, lease, heartbeat, fail, signed links, staged uploads). It does not add a second way of finding work. There is one row per post, holding the post's current composition attempt and its backoff. `job_id` is renewed on every claim and is the id used in the worker's URLs.

## Design

### 1. Migration `apps/server/migrations/3047_composition_jobs.sql`

Use the next free number at build time; 3046 is the newest today.

```sql
-- Composition jobs (branded blog covers): OPERATIONAL, like image_jobs. No foreign key, not a projection, untouched
-- by a projection rebuild. One row per post: its current composition attempt and its backoff. Results end in
-- blog_cover_assets and in the post through BlogPostCoverComposed (recordComposedCover).
CREATE TABLE IF NOT EXISTS composition_jobs (
  post_id        uuid PRIMARY KEY,
  -- new on every claim: the id in the worker's URLs and signed links
  job_id         uuid NOT NULL UNIQUE,
  -- what this row composes (the backoff key, with post_id): the title and generated background at claim time
  title          text NOT NULL,
  background_key text NOT NULL,
  -- the post's blog event stream version at claim time (recordComposedCover's expectedVersion)
  stream_version integer NOT NULL,
  status         text NOT NULL CHECK (status IN ('running', 'done', 'stale', 'retry', 'failed')),
  -- claims of this title and background (the attempt of signed links and guards)
  attempt        integer NOT NULL DEFAULT 0,
  -- failures in the current streak (0..2); the 3rd sets not_before = now + 1 h and starts again at 0
  tries          integer NOT NULL DEFAULT 0,
  not_before     timestamptz,
  lease_until    timestamptz,
  claimed_at     timestamptz,
  claim_exp      bigint,
  -- null: the in-process compose step (render role with a database)
  worker_id      uuid,
  error          text,
  updated_at     timestamptz NOT NULL,
  finished_at    timestamptz
);
CREATE INDEX IF NOT EXISTS composition_jobs_running ON composition_jobs (lease_until) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS composition_job_files (
  job_id     uuid NOT NULL,
  name       text NOT NULL CHECK (name ~ '^composed-(1200x630|1080x1080|1280x720)\.png$'),
  attempt    integer NOT NULL,
  claim_exp  bigint NOT NULL,
  sha256     text NOT NULL,
  bytes      integer NOT NULL,
  data       bytea NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (job_id, name)
);
```

Status meaning:

- `running`: claimed, with a live lease.
- `done`: recorded.
- `stale`: `recordComposedCover` answered `stale_cover`. No try is counted, and the post can be claimed again at once.
- `retry`: failed with fewer than 3 tries, or reset by "Try again". It can be claimed when `not_before` has passed (null means now).
- `failed`: the 3rd failure in a row. `not_before = now + 1h`.

### 2. Shared types: `packages/shared/src/video/render-jobs.ts`

Add a section beside the image jobs:

```ts
// ---- Composition jobs (branded blog covers): routes apps/server/src/routes/composition-jobs.ts,
// the database side apps/server/src/video/composition-jobs.ts.
export const COMPOSITION_JOB_LEASE_MS = 2 * 60_000;
export const COMPOSITION_HEARTBEAT_MS = 30_000;
export const COMPOSITION_JOB_ATTEMPT_MAX_MS = 6 * 60_000;      // hard cap from the claim
export const COMPOSITION_URL_TTL_MS = 10 * 60_000;             // background GET and upload links of one claim
export const COMPOSITION_MAX_TRIES = 3;                        // = compose.ts MAX_TRIES today
export const COMPOSITION_BACKOFF_MS = 3_600_000;               // = compose.ts BACKOFF_MS today
export const COMPOSITION_UPLOAD_PREFIX = '/api/render/composition-uploads/';
export const COMPOSITION_FILE_RE = /^composed-(1200x630|1080x1080|1280x720)\.png$/;

export const CompositionClaimRequestSchema = z.object({ version: z.string().max(60).nullable() });
export const CompositionClaimResponseSchema = z.object({
  jobId: z.uuid(),
  attempt: z.number().int().min(1),
  leaseUntil: z.iso.datetime(),
  heartbeatMs: z.number().int(),
  input: z.object({
    headline: z.string().min(1).max(BLOG_LIMITS.titleMax),
    kicker: z.string().min(1).max(60),
    streamVersion: z.number().int().min(0),
    background: z.object({
      url: z.string().startsWith('/'),             // signed, short-lived, bound to job and attempt
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      bytes: z.number().int().min(1),
    }),
    sizes: z.array(z.string()),                     // BLOG_COVER_SIZES
  }),
  uploadUrls: z.record(z.string(), z.string().startsWith('/')), // composed-<size>.png -> signed PUT link
});
export const CompositionHeartbeatRequestSchema = z.object({ attempt: z.number().int().min(1) });
export const CompositionCompleteRequestSchema = z.object({
  attempt: z.number().int().min(1),
  files: z.record(z.string(), z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().min(1) })),
});
export const CompositionFailRequestSchema = z.object({ attempt: z.number().int().min(1), message: z.string().max(480) });
```

`input.streamVersion` is informational: it shows which version the job was made from. The server never trusts a version sent back by the worker. On complete it uses the version stored on the row.

`packages/shared/src/blog/schema.ts`, beside `BlogComposedCoverSchema`:

```ts
export const BLOG_COMPOSITION_STATES = ['none', 'queued', 'running', 'failed', 'composed'] as const;
export const BlogCompositionStatusSchema = z.object({
  state: z.enum(BLOG_COMPOSITION_STATES),
  /** failed: why the last try failed; queued after a failed try: the last error (one line, at most 480). */
  error: z.string().nullable(),
  /** failed: when it is tried again by itself. */
  retryAt: IsoTime.nullable(),
});
export type BlogCompositionStatus = z.infer<typeof BlogCompositionStatusSchema>;
```

`packages/shared/src/api/blog.ts` `BlogPostSchema`: add `composition: BlogCompositionStatusSchema.optional()`. Keep `composedPending` unchanged.

### 3. DB side: new `apps/server/src/video/composition-jobs.ts`

This file is modelled on `image-jobs.ts`. Every function guards with `job_id`, `attempt` and `worker_id IS NOT DISTINCT FROM` (null for the in-process path), as image jobs do.

- `type HeldComposition = { jobId: string; attempt: number }`.
- `failureUpdate(tries, now)` is a pure function: `tries + 1 >= COMPOSITION_MAX_TRIES ? {status:'failed', tries:0, not_before: now+1h} : {status:'retry', tries: tries+1, not_before: now}`. This is exactly `rememberFailure`.
- **`claimCompositionJob(ctx, {workerId: string|null, urlExp: number|null})`** returns `{ row, post } | undefined`:
  1. `expireCompositionLeases(ctx)`.
  2. `connectHeld`, `BEGIN`, `pg_advisory_xact_lock(hashtext('composition-job-claim'))`.
  3. `cands = rows(db, `${COMPOSE_CANDIDATES_SQL} LIMIT 50`)`, then `states = rows(db, 'SELECT * FROM composition_jobs WHERE post_id = ANY($1)')`.
  4. Pick the first `c` with `needsComposition(c)` that is **eligible**:
     - no state row; or
     - the state row's (title, background_key) differs from the current one (a new key: fresh, tries 0); or
     - same key, `status <> 'running'`, and (`not_before IS NULL OR not_before <= now`).

     A `running` row is always skipped, whatever its key. A running attempt for an old key ends as stale or expires within one lease. This rule is what stops the two paths from composing one post at once.
  5. Check the background: `SELECT bytes, sha256 FROM blog_cover_assets WHERE asset_key=$1 AND size='1280x720'`. If it is missing, write a failure for that key: upsert with `failureUpdate`, error `'the background picture is not stored'`. Then continue with the next candidate.
  6. Upsert:

     ```sql
     INSERT INTO composition_jobs (...) VALUES (... status 'running', attempt 1, tries 0 ...)
     ON CONFLICT (post_id) DO UPDATE SET job_id=$new, status='running',
       attempt = CASE WHEN same key THEN composition_jobs.attempt + 1 ELSE 1 END,
       tries   = CASE WHEN same key THEN composition_jobs.tries ELSE 0 END,
       title, background_key, stream_version = c.stream_version,
       lease_until = now + LEASE, claimed_at = now, claim_exp = $urlExp, worker_id, error = NULL, updated_at = now,
       finished_at = NULL
     RETURNING *
     ```

     Then `DELETE FROM composition_job_files WHERE job_id = <previous job_id>`. `COMMIT`.
- **`extendCompositionLease(ctx, held, workerId)`**: a copy of `extendImageLease` with the cap `COMPOSITION_JOB_ATTEMPT_MAX_MS`.
- **`expireCompositionLeases(ctx)`**: running rows with `lease_until < now` go to `endCompositionAttempt(…, 'timed out', {checkWorker:false})`.
- **`endCompositionAttempt(ctx, held, workerId, message, opts)`**: `UPDATE … SET <failureUpdate>, error=$msg, lease_until=NULL, claim_exp=NULL, worker_id=NULL, finished_at=now WHERE job_id AND status='running' AND attempt [AND worker]`. It logs a warning and returns `'retry' | 'failed' | null`.
- **`failCompositionJob(ctx, held, workerId, message)`** calls `endCompositionAttempt(..., {checkWorker:true})`.
- **`completeCompositionJob(ctx, held, workerId, images: CoverImages)`** returns `'done' | 'stale' | null`:
  1. Read the row. If it is not running, or the attempt or worker does not match, return null (the route answers 409 `lease_lost`).
  2. `try { await recordComposedCover(ctx, row.post_id, images, { backgroundKey: row.background_key, title: row.title }, {}, row.stream_version) }`
     - On `HttpError` with code `stale_cover`: `UPDATE status='stale', lease_until=NULL, claim_exp=NULL, finished_at=now, error=NULL WHERE job_id AND attempt` (tries **unchanged**), delete the files, log at info, and return `'stale'`.
     - Any other error (for example `invalid_cover_image`): `endCompositionAttempt(…)` (this counts as a try), then rethrow.
  3. `UPDATE status='done', tries=0, error=NULL, lease_until=NULL, claim_exp=NULL, finished_at=now WHERE job_id AND attempt`, delete the files, and return `'done'`.

  If the lease ran out between the route's live check and the record, the record still stands. The append's `expectedVersion` makes any other attempt stale, and after the record `needsComposition` is false, so no new claim happens.
- **`retryComposition(ctx, postId)`** is the "Try again" action:
  - `getPostRow`; return 404 if there is no post.
  - If `!needsComposition(r)`, return 409 `nothing_to_compose` ("This post has no generated background, or its branded picture is already made.").
  - Otherwise `UPDATE composition_jobs SET status='retry', tries=0, not_before=NULL, error=NULL, updated_at=now WHERE post_id=$1 AND status <> 'running'`. No row means it is already queued.
  - Log at info. No event: the table is operational, like `image_jobs`.
- **`compositionJobWatch(ctx)`**: `expireCompositionLeases`, plus a prune of `composition_job_files` older than one hour, or files whose `job_id` is not a running row. Call it from `scheduler.ts` `blog()` next to `imageJobWatch`.

### 4. One code path: `compose.ts`

Keep these exports: `composeNext`, `ComposeFn`, `COMPOSED_KICKER`, `COMPOSE_CANDIDATES_SQL`, `resetComposeBackoff`.

- Delete the `failures` Map, `failureKey` and `rememberFailure`. The backoff is now the row's `tries` and `not_before`, written by `failureUpdate` in `composition-jobs.ts`.
- Add a pure, DB-free helper in a new file **`apps/server/src/video/composition-render.ts`**. The remote worker imports this file, and it must not import DB modules:

  ```ts
  /** Renders the three branded PNGs (one browser launch) and checks them: the background must have been used, every
   *  file a PNG of its exact size and at most BLOG_COVER_ASSET.maxBytes. Returns file paths keyed by cover size. */
  export async function renderComposedFiles(
    compose: ComposeFn, input: { headline: string; kicker: string; background: string }, outDir: string,
  ): Promise<{ files: Record<BlogCoverSize, string>; blockedRequests: number }>
  ```

  It maps `hero` to 1200x630, `square` to 1080x1080 and `video` to 1280x720. It throws when `out.background !== 'image'` ("the background picture could not be read"). It reuses `checkPng` from `image-worker.ts`; moving `checkPng` into this file is fine. `ComposeFn` and `defaultCompose` move here as well, and `compose.ts` re-exports `ComposeFn`.
- `composeNext(ctx, deps)` becomes:

  ```ts
  const c = await claimCompositionJob(ctx, { workerId: null, urlExp: null });
  if (!c) return false;
  const held = { jobId: c.row.job_id, attempt: c.row.attempt };
  const beat = setInterval(() => void extendCompositionLease(ctx, held, null).catch(() => {}), COMPOSITION_HEARTBEAT_MS);
  const dir = await mkdtemp(join(tmpdir(), 'compose-'));
  try {
    const bg = await readCoverAsset(ctx, c.row.background_key, '1280x720');
    if (!bg) { await failCompositionJob(ctx, held, null, 'the background picture is not stored'); return true; }
    const bgFile = join(dir, 'background.png'); await writeFile(bgFile, bg);
    const out = await renderComposedFiles(deps.compose ?? defaultCompose,
      { headline: c.row.title, kicker: COMPOSED_KICKER, background: bgFile }, dir);
    if (out.blockedRequests) ctx.log.warn(...);
    await completeCompositionJob(ctx, held, null, await readImages(out.files)); // 'stale' is fine
  } catch (err) {
    if (!(err instanceof HttpError && err.code === 'stale_cover'))   // defensive; complete already handles it
      { await failCompositionJob(ctx, held, null, oneLine(err)).catch(() => {}); ctx.log.warn(...) }
  } finally { clearInterval(beat); await rm(dir, ...) }
  return true;
  ```

  Note: `completeCompositionJob` already counted the failure when `recordComposedCover` throws something other than stale. A second `failCompositionJob` then finds the row no longer `running` and does nothing (it returns null). That is harmless, but the builder may prefer to skip the call when complete threw.
- `resetComposeBackoff()`: the existing tests call it synchronously in `beforeEach` with no ctx. Keep it as a no-op export, or change it to `resetComposeBackoff(ctx?)`, which runs `DELETE FROM composition_jobs` when given one. Then update the `beforeEach` in `blog-composed-cover.test.ts` to clear the table. This is the only setup change the existing composition tests need. Their assertions stay as they are: "3 calls, then waits; +1 h makes the 4th" and the racing or stale test both hold with the DB backoff and `t.clock`.

`videoTick` (`sweep.ts`) stays the same: `if (doRender) composeNext(…)`.

### 5. Routes: new `apps/server/src/routes/composition-jobs.ts`

Register it in `render-jobs.ts` beside the image routes:

```ts
await fastify.register(compositionJobRoutes(ctx, { worker }));
```

```
POST /api/render/composition-jobs/claim {version}                       -> 204 | CompositionClaimResponse
GET  /api/render/composition-jobs/:id/background?attempt&exp&sig        -> image/png (the 1280x720 background)
POST /api/render/composition-jobs/:id/heartbeat {attempt}               -> {leaseUntil} | 409 lease_lost
PUT  /api/render/composition-uploads/:id/:name?attempt&exp&sig          -> {ok, name, bytes[, repeated]}
POST /api/render/composition-jobs/:id/complete {attempt, files}         -> {status: 'done' | 'stale'}
POST /api/render/composition-jobs/:id/fail {attempt, message}           -> {status: 'retry' | 'failed'}
```

`:id` is `job_id`. Each route copies its image-job counterpart:

- **Claim**:
  - `worker(req,'compose-claim', version)`;
  - `beatHeartbeat(ctx,'render',{version})`;
  - `workerOutdated`, which returns 409 `worker_outdated` and logs it with `logDenied`;
  - `urlExp = now + COMPOSITION_URL_TTL_MS`;
  - `claimCompositionJob(ctx, {workerId: w.id, urlExp})`, which gives 204 when nothing is found;
  - the background link `/api/render/composition-jobs/<id>/background?${signedQuery(ctx,{method:'GET', renderId: jobId, attempt, name:'compose-bg'}, TTL, urlExp)}`;
  - one upload link per size: `/api/render/composition-uploads/<id>/composed-<size>.png?${signedQuery(ctx,{method:'PUT', renderId: jobId, attempt, name:`compose:${file}`}, TTL, urlExp)}`;
  - `logWorker(... 'compose-claim', 'attempt n')`;
  - the response carries `headline = row.title`, `kicker = COMPOSED_KICKER`, `streamVersion = row.stream_version`, and the background `sha256` and `bytes` from `blog_cover_assets`.
- **Background GET**: worker auth, `verifySignedLink(GET, jobId, 'compose-bg')`, and `held(live)`. It sends the stored 1280x720 bytes (`readCoverAsset`) with `content-type: image/png` and `cache-control: no-store`. The bearer token and the signature are both required, as for the video input.
- **Heartbeat**: `held(…, false)` and `extendCompositionLease`, or `LOST()`.
- **Upload PUT**: a child plugin with a raw-buffer content type parser, `bodyLimit = BLOG_COVER_ASSET.maxBytes + 1024`.
  - Check the name with `COMPOSITION_FILE_RE` and verify the signed link `compose:<name>`. Then `held(live)` and `claim_exp === link.exp`, otherwise `lost`.
  - Require `x-content-sha256` and a matching content-length. Refuse more than `BLOG_COVER_ASSET.maxBytes` with 413 `too_large`.
  - Upsert into `composition_job_files`, with the same idempotent-repeat logic as images.
- **Complete**:
  - `held(live)`. The files must be exactly the three names; otherwise 400 `incomplete`.
  - Each staged file must match `attempt`, `claim_exp`, `sha256` and size; otherwise 400 `missing_artifact` or `hash_mismatch`.
  - Build `CoverImages` and call `completeCompositionJob`. `null` gives `LOST()`; `'stale'` gives 200 `{status:'stale'}`, **not** 409.
  - Log with `logWorker`.
- **Fail**: `held(false)`, then `failCompositionJob`. `null` gives `LOST()`.

Keep the `logDenied` and `logWorker` actions distinct (`compose-*`) so the worker audit shows them apart.

### 6. Worker: new `apps/server/src/video/composition-worker.ts` and `remote-worker.ts`

`CompositionWorker(api: WorkerApi, cfg: {outRoot}, deps: {compose?: ComposeFn, push?: PushDeps, fetch?, sleep?, log?, now?})` follows the `ImageWorker` loop with no GPU or weights parts:

- `tick()`:
  - claim; on `worker_outdated`, wait ×4; on 401, wait `MAX_BACKOFF_MS`; on other errors, back off with `api.nextBackoff()`; on 204, idle 15 s;
  - `runJob(job)`:
    1. `outDir = join(outRoot, 'compose-' + jobId)`. Heartbeat every `job.heartbeatMs`; a 409 sets `lost`.
    2. Check that `input.sizes` equals `BLOG_COVER_SIZES`.
    3. Fetch the background with `api.headers(false)`, the bearer token and the version header, from `api.resolve(input.background.url)` with `redirect: 'error'`. Cap the download at `min(bytes, 5 MB)`, then check the size and sha256 and write `background.png`. Any mismatch is an error that leads to `fail`.
    4. Call `renderComposedFiles(compose, {headline, kicker, background}, outDir)`: **one** `renderComposition` call, so one browser launch for all three sizes.
    5. If `lost`, return `'lost'` and upload nothing.
    6. `pushArtifacts({token, version, urlOf: name => api.resolve(job.uploadUrls[name])}, three files)`.
    7. Complete with `{attempt, files: {name: {sha256, size}}}`. Log `done` or `stale`.
  - On error: a 409 (from complete, or `push of … refused: HTTP 409`) means the lease is lost, so return `'lost'` without calling fail. Anything else calls `POST …/fail {attempt, message}` with a one-line message of at most 480 characters, for example `runtime: <message>` or `invalid_output: <message>`. A 413 from the edge shows up here as `push of composed-1200x630.png refused: HTTP 413`.
  - `finally`: clear the interval and `rm(outDir)`.
- `loop(stopping)` works like `ImageWorker.loop`: an unexpected error waits 60 s and never ends the worker.

`remote-worker.ts`:

- `runRemoteWorker` builds `new CompositionWorker(new WorkerApi(cfg.serverUrl, cfg.token, appVersion()), { outRoot: cfg.videoDir })`. It is always on: the remote image has Chromium.
- `runWorkerLoops(video, image, stopping, composition?: Pick<CompositionWorker,'loop'> | null)` runs `Promise.all([video.loop(s), image?.run(s), composition?.loop(s)])`. Adding the 4th parameter at the end keeps `remote-worker-gpu.test.ts` as it is.
- Composition does **not** take the host GPU mutex. Headless Chromium renders three PNGs on the CPU in a few seconds and loads no model. It may run at the same time as a video render's browser.
- The worker never gets DB access: `remoteWorkerConfig` still refuses `DATABASE_URL`. `composition-worker.ts` and `composition-render.ts` must not import `db/*`, `commands/*` or `compose.ts`, because `compose.ts` imports `commands/blog.ts`. Put `COMPOSED_KICKER` where it is today; the worker gets the kicker from the claim.

### 7. Read model: `commands/blog.ts`

- In `SELECT_POST`, add `(SELECT to_jsonb(c) - 'claim_exp' - 'worker_id' FROM composition_jobs c WHERE c.post_id = p.id) AS composition_job`. This is one PK lookup per row.
- Add the pure function `compositionStatus(r): BlogCompositionStatus` next to `needsComposition`:

  ```ts
  if (currentComposed(r)) return { state: 'composed', error: null, retryAt: null };
  if (!needsComposition(r)) return { state: 'none', error: null, retryAt: null };
  const j = r.composition_job; const bg = r.content.coverImage.generated.assetKey;
  if (!j || j.title !== r.title || j.background_key !== bg) return { state: 'queued', error: null, retryAt: null };
  if (j.status === 'running') return { state: 'running', error: null, retryAt: null };
  if (j.status === 'failed') return { state: 'failed', error: j.error, retryAt: iso(j.not_before) };
  return { state: 'queued', error: j.status === 'retry' ? j.error : null, retryAt: null };
  ```

  It needs no clock. A `failed` row whose hour has passed is claimed again within one poll when a worker is online. With no worker online, it still reads *failed*, which correctly offers "Try again".
- `postDto` adds `composition: compositionStatus(r)`.
- The blog API with keys (`blog-api.ts` `full(...)`) uses the same DTO. That is acceptable, because the field is optional and does not break anything. If `full` strips platform-only fields, strip `composition.error` there as well.

### 8. "Try again" route: `routes/blog-platform.ts`

```ts
app.post('/api/platform/blog/posts/:id/cover/compose/retry', { schema: { params: IdParamsSchema } }, async (req) => {
  await requireSuperAdmin(ctx, req);
  await retryComposition(ctx, req.params.id);
  return getPost(ctx, 'id', req.params.id);
});
```

This is the same auth as the other cover actions. It needs no step-up: the action does not destroy anything. GWP-222 builds the UI on `post.composition` and this route.

### 9. Docs

- `docs/VIDEO-RENDERER.md`:
  - "Composed images": composition runs as a **composition job**. It is claimed by the remote render worker, or by the in-process render role when that role has a browser and the database. One rule, one recording, a DB backoff (3 tries, then an hour), `stale` without a failure, and the states plus "Try again".
  - "Remote render worker": a third loop, the routes table above, the `/api/render/composition-uploads/` prefix and its 6 MB edge allowance. Production layout: a publish-only worker on the VPS plus the DevBox render worker.
  - An operator note: the VPS nginx file must be updated (GWP-223), and composition uploads larger than 1 MB fail with HTTP 413 until it is.
- `docs/SELF-HOSTING.md`: one line, the default `AOM_VIDEO_ROLE=all` composes in-process as before.
- Release notes (BA): "Branded covers are made by the render worker. Update the DevBox render worker. Large covers need the edge update (GWP-223) on the VPS."

## Risks and traps

- **The plain fallback.** `renderComposition` quietly uses the plain background when it cannot read the file. Both paths must check `background === 'image'`, which `renderComposedFiles` does.
- **No worker and no in-process browser.** The post stays *queued*. That is honest, but it can last. The Video page already shows the render worker as offline. GWP-222 may show a hint; this card does not add a timeout for *queued*.
- **Stream version churn.** Any blog event between claim and complete makes the result stale, for example an auto-publish or a share. That is by design (GWP-197). The row goes to `stale` with no try counted, and it is claimed again at once with the new version.
- **Two claimants (`all` role plus a remote worker).** The advisory lock and the skip on `running` prevent this; the `expectedVersion` append guard is the backstop.
- **Edge before GWP-223.** 413 leads to `fail`. After 3 tries the post shows *failed* with an hour's wait, and "Try again" after the edge deploy recovers it.
- **Do not weaken `recordComposedCover`.** It needs no change. Never pass a version taken from the worker request; always use `row.stream_version`.
- **Rate limit.** One more 15 s poll per worker means about 4 requests a minute, well under 120 a minute.
- **The existing composition tests share the DB.** Clear `composition_jobs` in `beforeEach`; it replaces the Map reset.

## Acceptance criteria mapped to the design

| AC | Where |
|---|---|
| Publish-only worker plus remote worker produce `cover_composed` in 3 sizes | §5 claim/upload/complete, §6 `CompositionWorker` in `runWorkerLoops`, §3 `completeCompositionJob` → `recordComposedCover` |
| Claim returns headline, kicker, signed background URL, stream version and 3 PUT targets; refused without auth or with an outdated version | §5 claim (`worker()`, `workerOutdated`, `signedQuery`), §2 `CompositionClaimResponseSchema` |
| Lease expiry releases; fail counts toward 3 tries, then 1 h | §3 `expireCompositionLeases`, `endCompositionAttempt`, `failureUpdate`; §3 `compositionJobWatch` in the scheduler |
| Title or background change gives `stale_cover`, closes without a failure, re-composed later | §3 complete: catch `stale_cover` → `status='stale'`, tries unchanged; eligible at the next claim with the new key and version |
| Stock-only and rejected posts are never offered | §3 claim reuses `COMPOSE_CANDIDATES_SQL` and `needsComposition` (generated `assetKey`, `status <> 'rejected'`) |
| In-process `composeNext` still works; same rule and recording | §4: `composeNext` is claim (workerId null), render, `completeCompositionJob` |
| API exposes the state; "Try again" re-queues and resets the backoff | §7 `compositionStatus` in `postDto`; §8 route → §3 `retryComposition` |
| Published post, og:image, Instagram square and YouTube use the composed images; consumers unchanged | Finding 9: consumers read `cover_composed` through `coverRefOf` and `currentComposed`; no consumer change |
| Upload PUTs on their own prefix, stated in the handoff | `/api/render/composition-uploads/` (top of this report) |

## Test plan for the builder (unit, server)

- `test/composition-jobs.test.ts` (DB):
  - claim returns the row with the title and stream version, and skips stock-only, brief-only and rejected posts;
  - a `running` row is never claimed twice: the in-process `composeNext` while a worker holds the post does nothing for that post;
  - an expired lease is re-claimable and counts as a try;
  - fail ×3 gives `failed` with `not_before` +1 h, then claimable after `t.clock.advance(3_600_001)`;
  - stale: revise the summary between claim and complete, so complete returns `'stale'`, tries are unchanged and the next claim gets the new version;
  - a missing background asset counts as a failure and the claim moves to the next post;
  - `retryComposition` resets tries and `not_before`; the 409 `nothing_to_compose` case;
  - `compositionStatus` for every state.
- `test/composition-worker-api.test.ts` (routes, after `image-worker-api.test.ts`):
  - 401 without a token, 409 `worker_outdated`, 204 when idle;
  - the claim body: kicker `New article`, the background link works only with bearer, signature and a live lease;
  - upload: bad signature 403, a link of another claim 409, over 5 MB 413, sha mismatch 400, repeat idempotent;
  - complete: missing file 400; `done` records `cover_composed` with three sizes and `recordComposedCover`'s version equals the claim's; a stale answer is 200 `{status:'stale'}`;
  - fail gives `retry`.
- `test/composition-worker.test.ts` (no DB, fake fetch and fake `ComposeFn`):
  - one compose call writes three files, three PUTs, then complete;
  - a render error, or `background:'plain'`, calls fail with the reason;
  - a background sha mismatch calls fail;
  - a heartbeat 409 gives `lost` with no uploads;
  - a complete 409 gives `lost` with no fail.
- Regression: `blog-composed-cover.test.ts` (with the `beforeEach` clearing `composition_jobs`), `image-jobs.test.ts`, `image-worker-api.test.ts`, `image-worker.test.ts`, the `remote-worker*.test.ts` files, and the web `network-images.test.tsx`.
- E2E: `e2e/tests/blog-composed-cover.spec.ts` seeds `cover_composed` directly, so no spec change is needed.
