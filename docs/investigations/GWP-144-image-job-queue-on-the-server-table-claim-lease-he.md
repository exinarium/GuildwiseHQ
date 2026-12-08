# Image job queue on the server: table, claim, lease, heartbeat, results as generated cover assets

Part 1 of 3 of local image generation (with GWP-145, the worker runtime, and GWP-146, the worker image). This part is
server only: the queue, the worker API, storing results as generated cover assets (GWP-134), the auto-pick, failure
handling and the Desk items. Nothing here runs a model.

## 1. The question

- How does a separate image queue sit next to the video render queue without touching `claimRender`, the
  `'video-render-claim'` lock or the video lease values?
- Where does the brief come from now that GWP-135 is cancelled, and which posts get a job?
- How do the candidates get from the worker into `blog_cover_assets` through the existing push protocol?
- What are the lease, heartbeat and timeout values?
- How do failures stay quiet, apart from exactly one Desk item after three in a row, and one per refused weight file?
- How does this stay event-sourced and replay-safe?

## 2. Findings

### Video render jobs (the pattern, left unchanged)

- `apps/server/src/video/render-jobs.ts`: `claimRender` runs under `pg_advisory_xact_lock(hashtext('video-render-claim'))`
  and allows one render at a time across all workers. A `rendering` row whose `lease_until` has passed can be claimed
  again. `extendLease`, `markRendered` and `markFailed` are guarded by `attempts` (and `worker_id`), so a stale attempt
  can never write. In-process lease: 40 min. Remote lease: `RENDER_JOB_LEASE_MS` = 10 min, heartbeat 60 s.
- `apps/server/src/routes/render-jobs.ts` `renderJobRoutes`: a `worker(req, action, version)` closure handles the bearer
  token (`workerByToken`), the 120/min per-worker limit, the 10/min failed-auth limit and `touchWorker`. `held()` checks
  status, attempt and worker. Claim checks `workerOutdated`, beats the `render` heartbeat and hands out signed links
  (`render-io.ts` `signedQuery`/`verifySignedLink`, HMAC over method, id, attempt, name and expiry). Every upload link
  of one claim shares one expiry, and that expiry identifies the claim.
- `video_renders` is **operational**: no FK, not in `PROJECTION_TABLES`, untouched by `rebuildProjections`.
  `render_worker_log.render_id` is a plain uuid with no FK, so image job ids can be logged in the same table.
- The upload: `push-client.ts` `pushFile(target, path)` PUTs to any URL with `authorization`, `x-content-sha256`,
  `content-length`, `content-type: application/octet-stream` and `x-worker-version`, with retries. It is generic. The
  **server** side (`video/push.ts`) is tied to `video_renders` and the video volume, is mounted only when
  `AOM_VIDEO_WORKER_TOKEN` is set, and in the cloud runs in the *publish worker* (Caddy sends `/api/worker/video/*`
  there). Everything else under `/api/*` reaches the app, with no Caddy body limit.

### Generated cover assets (GWP-134, landed)

- `commands/blog-cover.ts`: `storeCoverAsset(ctx, {'1200x630','1080x1080','1280x720'} -> PNG Buffer)` validates each
  PNG (signature, IHDR, exact size, at most 5 MB). The key is a sha256 over the three PNG hashes, and the store is
  idempotent. `setGeneratedCover(ctx, postId, {assetKey, prompt, style, candidates?} | null, by)` checks that the assets
  are stored, makes no change when the cover is the same, and otherwise appends `BlogPostCoverChosen`. The projector
  `jsonb_set`s `content.coverImage.generated` and moves `updated_at` (the public page cache version).
- So **one asset = one candidate = three PNGs** (one per size). The post records the picked key and the candidate list.
- `coverUrl` (`blog/cover.ts`) uses the generated asset wherever a post has `generated.assetKey`.
- `BlogOriginSchema` is `{apiKeyId?, userId?, system?: 'blog-writer'}`. `by: {}` is valid and gives `SYSTEM_ACTOR`.

### Brand overlay (GWP-147, merged after this card's base: af84027)

`@aom/video` `renderComposition({headline, kicker, background}, outDir)` places a background under the brand overlay in
the same three sizes. Its design states that the background is "the I1 generated cover asset, made by the GWP-144/145
image job", and that GWP-148/149/139 resolve the asset to a file and compose it. **So this card stores plain backgrounds
(no text) as assets. Composition belongs to GWP-148.**

### Where posts are created

- `submitPost` (`commands/blog.ts:409`) serves the agent API POST (`routes/blog-api.ts:108`, the blog writer included),
  status `in_review`, and the platform POST (`routes/blog-platform.ts:111`), status `draft`.
- `createManualPost` (`commands/blog-manual.ts:56`) serves the hand-written editor in the platform UI.
- Bundle import (`BlogPostImported`) is not a new post from the writer, the API or the UI.

### The brief (owner decision 2026-12-08, ledger 907c9556)

GWP-135 is cancelled. The owner chose **B**: the server builds the brief itself (title, summary, tags, cover alt text
and a fixed brand style). The writer and API posts **and** the hand-written platform UI posts get a job. GWP-140 (in
build) will store an optional art-direction brief as `coverImage.generated.{prompt, style, brief}` **without**
`assetKey`, in the same append as `BlogPostSubmitted`. `prompt` and `style` already exist on today's
`BlogGeneratedCoverSchema`, so this card can read them **without any type dependency on GWP-140**.

### Desk

- `raiseDeskItem` (`desk-port.ts`), which the card names, is the M3 seam for DevOps approvals and vault conflicts. Its
  `subkind` type is `'devops' | 'vault_conflict'`, and it needs an `orgId` and a `routeToUserId`. Blog and video are
  platform features with no organisation. Super admins have no desk.
- The established path for platform problems is `notifyPlatformDesk` (`platform-team/desk.ts`). It raises on the
  platform organisation's desk, coalesced per `subjectKey`, and returns `null` when no platform team is designated.
  `closeDeskNotice(ctx, subjectKey)` (`delivery/notices.ts`) closes by subject.
- Video uses `alertVideoOnce` (a `platform_settings` insert-once key plus a mail to super admins) for platform alerts.

## 3. Options compared

### 3.1 Queue shape

| Option | For | Against |
|---|---|---|
| **A. New operational table `image_jobs`, own claim, own lock key `'image-job-claim'`** | Required by the card. Video claim untouched, and neither queue can wait on the other | A second queue to maintain |
| B. A new `kind` on `video_renders` | Less code | Forbidden by the card. Shares the one-at-a-time video lock |

### 3.2 Candidate upload

| Option | For | Against |
|---|---|---|
| Reuse `video/push.ts` and stage files on the video volume | Same route | That route is tied to `video_renders` and lives in the publish worker in the cloud. It would have to change, and the bytes would have to cross back to the app |
| **New PUT route in the app's render job API, same wire protocol as the push (bearer + signed link + `x-content-sha256` + `content-length`), bytes staged in Postgres** | `push-client.ts` `pushFile` works unchanged. No volume, no file system. Bytes end in `blog_cover_assets` (Postgres) anyway. Reaches the app with no Caddy change | One staging table |

Choice: the second. "Through the existing push path" holds at the protocol and client level. The video push server
is not touched.

### 3.3 Job input delivery

The video worker fetches its script through a signed input link. An image brief is under 3 KB, so it travels
**inline in the claim response**. There is no input route.

### 3.4 What counts as a failure for the 3-in-a-row rule

| Option | For | Against |
|---|---|---|
| Every failed attempt | Faster signal | One job with retries alone could raise the item |
| **A job that ends failed (after its last attempt, worker fail or lease timeout)** | Matches "a job fails". Easy to explain: "the last 3 posts got no picture" | Needs 3 posts |

Choice: final job failures. `IMAGE_JOB_MAX_ATTEMPTS = 2`, so each job is retried once. Expired jobs (never claimed,
see 4.5) and weight refusals do **not** count. A success resets the count.

### 3.5 Desk path

Choice: **`notifyPlatformDesk`** (platform organisation desk, coalesced by subject), not `raiseDeskItem`. The card names
`raiseDeskItem` only as "the Desk item function". That function cannot address a platform-level item without
inventing a user, and its types exclude new subkinds. When no platform team is designated, fall back to
`alertVideoOnce` (a mail to super admins, once per key), so the message never disappears silently.

## 4. Design

### 4.1 Shared (`packages/shared/src/video/render-jobs.ts`, new section below the existing types; existing types unchanged)

```ts
// ---- Image jobs (generated cover backgrounds): a queue of their own, never a kind of video render.
/** A claim holds an image job this long; every heartbeat extends it (never past IMAGE_JOB_ATTEMPT_MAX_MS from the claim). */
export const IMAGE_JOB_LEASE_MS = 2 * 60_000;
/** The worker heartbeats this often while it works on an image job (4 beats per lease). */
export const IMAGE_HEARTBEAT_MS = 30_000;
/** Hard limit of one attempt, from its claim: after this, heartbeats are refused and the attempt times out. */
export const IMAGE_JOB_ATTEMPT_MAX_MS = 6 * 60_000;
/** Attempts per job (one retry); after the last one the job has failed for good and the stock cover stays. */
export const IMAGE_JOB_MAX_ATTEMPTS = 2;
/** A failed attempt waits this long before the job may be claimed again. */
export const IMAGE_JOB_RETRY_WAIT_MS = 60_000;
/** A job nobody claims within this time expires (no worker: the post keeps its stock cover; log line only). */
export const IMAGE_JOB_QUEUE_TTL_MS = 24 * 3_600_000;
/** After a weight refusal the job waits this long (the attempt does not count). */
export const IMAGE_WEIGHTS_WAIT_MS = 15 * 60_000;
/** Upload links of one claim are valid this long (longer than an attempt can run). */
export const IMAGE_UPLOAD_URL_TTL_MS = 10 * 60_000;
/** Candidates per job: the job asks for `default`; complete accepts min..(the job's count). */
export const IMAGE_JOB_CANDIDATES = { min: 3, max: 4, default: 4 } as const;
/** Final job failures in a row that raise one Desk item. */
export const IMAGE_JOB_FAILURE_STREAK = 3;
/** A candidate file: c<n>-<size>.png, n = 1..4 (c1 is the auto-picked one). */
export const IMAGE_CANDIDATE_FILE_RE = /^c([1-4])-(1200x630|1080x1080|1280x720)\.png$/;

export const ImageClaimRequestSchema = z.object({ version: z.string().max(60).nullable() });

export const ImageJobInputSchema = z.object({
  /** What to show (no text in the picture). Built by the server. */
  prompt: z.string().min(1).max(2000),
  /** Style name stored on the post ('brand'), and the style words the worker appends to the prompt. */
  style: z.string().min(1).max(100),
  stylePrompt: z.string().max(600),
  /** For models that take one (SDXL); FLUX schnell ignores it. */
  negativePrompt: z.string().max(600),
  candidates: z.number().int().min(3).max(4),
  /** The PNG sizes each candidate is uploaded in (BLOG_COVER_SIZES). */
  sizes: z.array(z.string()),
});
export const ImageClaimResponseSchema = z.object({
  jobId: z.uuid(),
  attempt: z.number().int().min(1),
  leaseUntil: z.iso.datetime(),
  heartbeatMs: z.number().int(),
  input: ImageJobInputSchema,
  /** Server-relative signed upload link per candidate file name (c1-1200x630.png ...). */
  uploadUrls: z.record(z.string(), z.string().startsWith('/')),
});
export const ImageHeartbeatRequestSchema = z.object({ attempt: z.number().int().min(1) });
export const ImageCompleteRequestSchema = z.object({
  attempt: z.number().int().min(1),
  files: z.record(z.string(), z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().min(1) })),
});
export const IMAGE_FAIL_REASONS = ['error', 'weights_refused'] as const;
export const ImageFailRequestSchema = z.object({
  attempt: z.number().int().min(1),
  message: z.string().max(480),
  reason: z.enum(IMAGE_FAIL_REASONS).default('error'),
  /** With weights_refused: which weight file and which approved version did not match. Plain names, no paths. */
  weights: z.object({
    file: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/),
    version: z.string().regex(/^[A-Za-z0-9._+-]{1,60}$/),
  }).optional(),
}).refine((b) => b.reason !== 'weights_refused' || b.weights, { message: 'weights is required with weights_refused', path: ['weights'] });

/** Desk subkinds of image jobs (platform organisation desk). */
export const IMAGE_DESK_SUBKIND = { failing: 'image_jobs_failing', weightsRefused: 'image_weights_refused' } as const;
```

Export the new names from `packages/shared/src/video/index.ts` (the existing barrel). GWP-145 consumes these.

**Why these values.** The target is one job under 2 minutes. A warm FLUX.1-schnell or SDXL-Turbo makes 4 images at about
1024x576 in roughly 20 to 40 s on an RTX 3080, plus 20 to 40 s to load the model cold. A 2-minute lease with a 30 s
heartbeat lets a worker miss three beats (a GC pause or a slow upload) before it loses the job. A dead worker blocks a
cover for at most 2 minutes. The 6-minute hard cap per attempt stops a hung model that keeps heartbeating. Two
attempts per job keep the worst case for one post at about 13 minutes before the stock cover is final. None of these
constants is used by video code.

### 4.2 Migration (`apps/server/migrations/<next free>_image_jobs.sql`, 3041 unless GWP-140 took it first: take the next free number)

```sql
-- Image jobs (generated cover backgrounds): OPERATIONAL, like video_renders. No foreign key, not a projection,
-- untouched by a projection rebuild. Results end in blog_cover_assets and in the post through BlogPostCoverChosen.
CREATE TABLE IF NOT EXISTS image_jobs (
  id            uuid PRIMARY KEY,
  subject_kind  text NOT NULL CHECK (subject_kind IN ('blog_post')),   -- GWP-139 may add 'video_post'
  subject_id    uuid NOT NULL,
  status        text NOT NULL CHECK (status IN ('queued','running','done','failed','expired')),
  brief         jsonb NOT NULL,          -- ImageJobInput minus candidates/sizes, plus source: 'post_prompt' | 'derived'
  candidates    smallint NOT NULL CHECK (candidates BETWEEN 3 AND 4),
  attempts      integer NOT NULL DEFAULT 0,
  not_before    timestamptz,
  lease_until   timestamptz,
  claimed_at    timestamptz,
  claim_exp     bigint,                  -- expiry of this claim's upload links: identifies the claim
  worker_id     uuid,
  error         text,
  result        jsonb,                   -- {assetKeys: string[], picked: boolean}
  created_at    timestamptz NOT NULL,
  finished_at   timestamptz
);
-- at most one open job per post
CREATE UNIQUE INDEX IF NOT EXISTS image_jobs_one_open ON image_jobs (subject_kind, subject_id)
  WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS image_jobs_queue ON image_jobs (created_at) WHERE status IN ('queued','running');

-- Candidate PNGs uploaded by the claim that holds the job, until complete turns them into cover assets.
CREATE TABLE IF NOT EXISTS image_job_files (
  job_id     uuid NOT NULL,
  name       text NOT NULL CHECK (name ~ '^c[1-4]-(1200x630|1080x1080|1280x720)\.png$'),
  attempt    integer NOT NULL,
  claim_exp  bigint NOT NULL,
  sha256     text NOT NULL,
  bytes      integer NOT NULL,
  data       bytea NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (job_id, name)
);
```

Do not add either table to `PROJECTION_TABLES` or `SAVED`.

### 4.3 Server module (new `apps/server/src/video/image-jobs.ts`; `render-jobs.ts` untouched)

```ts
const CLAIM_LOCK = 'image-job-claim';   // never 'video-render-claim'

/** The brief of a post: its own prompt when it has one (an API-given or art-direction prompt), else built from the post. */
export function imageBriefFor(content: BlogContent): { prompt; style; stylePrompt; negativePrompt; source: 'post_prompt' | 'derived' };
/** Queues the cover job of a new post (at most one open job per post). Never throws: a failure is a log line. */
export async function enqueueCoverJob(ctx: Ctx, postId: string): Promise<string | null>;
export async function claimImageJob(ctx: Ctx, o: { workerId: string | null; uploadExp: number }): Promise<Row | undefined>;
export async function extendImageLease(ctx: Ctx, held: Held, workerId: string | null): Promise<Date | null>;
/** Stores the candidates as cover assets, marks the job done (only while this attempt holds it), then auto-picks c1. */
export async function completeImageJob(ctx: Ctx, held: Held, candidates: CoverImages[]): Promise<{ picked: boolean; assetKeys: string[] }>;
export async function failImageJob(ctx: Ctx, held: Held, f: { message: string; reason: 'error' | 'weights_refused'; weights?; workerName? }): Promise<'queued' | 'failed' | 'waiting'>;
/** Times out running jobs whose lease ran out, expires jobs nobody claimed in 24 h, prunes staged files. DB only. */
export async function imageJobWatch(ctx: Ctx): Promise<void>;
```

`Held = { id: string; attempts: number }`. All functions take `workerId: string | null`, so an in-process path (if
GWP-145 adds one) uses the same functions with `null`, as video does.

**Brief** (`imageBriefFor`):
- When `content.coverImage.generated?.prompt` is present and `generated.assetKey` is absent, use it with its `style`
  (source `post_prompt`). This is GWP-140's brief, and it needs no GWP-140 import.
- Otherwise derive the brief (source `derived`). Join title, summary, tags and alt, each one-lined (control characters
  removed, whitespace collapsed). Never put the title in quotes, because quoted words invite the model to draw text.
  The summary is cut so that the prompt stays at most 2000 characters:
  `A calm abstract background picture for an article about ${title}. ${summary} Themes: ${tags.join(', ')}. Scene: ${alt}.`
- Brand style, a module constant `style: 'brand'`. `stylePrompt`: `flat geometric illustration, soft gradients, deep
  ink-blue background with small lime accents, generous calm space on the left, subject centred so a square crop keeps
  it`. `negativePrompt`: `text, letters, words, numbers, typography, watermark, signature, logo, brand mark, people,
  faces, hands`. The colours follow the 2.0 palette that GWP-147 uses (`COMPOSITION_PALETTE`). The builder may read the
  names from there in the docs, but must not import `@aom/video` into the server module, because the app image stays
  free of it.

**Enqueue** (`enqueueCoverJob`): read the post row. Skip (return null) when it is missing or when
`coverImage.generated?.assetKey` is set (a cover was supplied already). Then
`INSERT ... ON CONFLICT (subject_kind, subject_id) WHERE status IN ('queued','running') DO NOTHING`, with
`candidates = IMAGE_JOB_CANDIDATES.default`. Wrap the whole function in try/catch and `ctx.log.warn`. A post is never
refused because of its picture.

Call sites, after the append:
- `submitPost`: only on the `created: true` path (covers the agent API, the blog writer and the platform POST);
- `createManualPost` (the hand-written editor).
- Not on revise, import or retry. Regenerating is GWP-138.

Calling after the append means GWP-140's brief-only `BlogPostCoverChosen` (same batch) is already projected, so its
prompt is used.

**Claim** (`claimImageJob`): first `await expireImageLeases(ctx)` (part of the watch, see below). Then, in one
transaction:

```sql
SELECT pg_advisory_xact_lock(hashtext('image-job-claim'));
UPDATE image_jobs j SET status='running', attempts=j.attempts+1, lease_until=$2, claimed_at=$1,
       claim_exp=$4, worker_id=$3, error=NULL
 WHERE j.id = (SELECT id FROM image_jobs
                WHERE status='queued' AND (not_before IS NULL OR not_before <= $1) AND attempts < $5
                ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
RETURNING j.*;
```

The claim never reads `video_renders`, and video claims never read `image_jobs`. Each queue has its own lock, so a
running or queued render cannot delay an image claim, and the other way round. When a claim takes attempt N, delete
the staged files of that job from earlier claims (`DELETE FROM image_job_files WHERE job_id=$1`).

**Heartbeat** (`extendImageLease`):

```sql
UPDATE image_jobs SET lease_until = LEAST($2, claimed_at + interval '<IMAGE_JOB_ATTEMPT_MAX_MS>')
 WHERE id=$1 AND status='running' AND attempts=$3 AND worker_id IS NOT DISTINCT FROM $4
   AND claimed_at + interval '<max>' > $now
RETURNING lease_until
```

No row means `409 lease_lost` (reclaimed, finished, or past the hard cap).

**Timeout** (`expireImageLeases`, called by claim and by the watch): select `status='running' AND lease_until < now`.
For each row, run a guarded update (`... AND status='running' AND attempts=$a`):
- if `attempts < IMAGE_JOB_MAX_ATTEMPTS`: back to `queued`, `not_before = now + IMAGE_JOB_RETRY_WAIT_MS`,
  `error='timed out'`, clear `worker_id`, `lease_until` and `claim_exp`;
- otherwise: `failed`, `finished_at = now`, then `recordFinalFailure`.
Each case writes one `ctx.log.info`/`warn` line with the job id and attempt, and nothing else.

**Complete** (`completeImageJob`, called by the route after it has read the staged bytes):
1. For each candidate, in order, call `storeCoverAsset` (content-addressed, so a repeat is harmless). An
   `invalid_cover_image` error fails the attempt (`failImageJob`, reason `error`) and is re-thrown as 400.
   Candidates with duplicate keys fail the same way (`duplicate_candidate`).
2. The gate: `UPDATE image_jobs SET status='done', finished_at=now, lease_until=NULL, result=$r WHERE id=$1 AND
   status='running' AND attempts=$a AND worker_id IS NOT DISTINCT FROM $w AND lease_until >= now`. Zero rows means
   `409 lease_lost`, and nothing is picked. Assets that were stored but never referenced are harmless, the same as
   unused candidates in GWP-134.
3. Pick: re-read the post. If it exists and has no `generated.assetKey`, call
   `setGeneratedCover(ctx, postId, { assetKey: keys[0], prompt: brief.prompt, style: brief.style, candidates: keys }, {})`.
   This appends `BlogPostCoverChosen` (`SYSTEM_ACTOR`). If GWP-140 has landed, its `setGeneratedCover` keeps the
   `brief`. If a cover was chosen in the meantime, store the assets but leave the post alone (log line), with
   `result.picked = false`.
4. `recordSuccess(ctx)`. Delete the job's staged files.

**Fail** (`failImageJob`, guarded by status, attempt and worker like the others):
- `reason 'error'`: if `attempts < max`, back to `queued` with the retry wait (log line). Otherwise `failed` plus
  `recordFinalFailure`.
- `reason 'weights_refused'`: back to `queued`, `attempts = attempts - 1` (not counted),
  `not_before = now + IMAGE_WEIGHTS_WAIT_MS`. Call `raiseWeightsRefused(ctx, weights, workerName)`. This is **not** part
  of the streak.
- The message is cut to 480 characters and is never put in Desk text (it may hold paths).

**Failure streak** (`platform_settings` key `image_jobs:failure_streak`, value `{count, raised}`, each step one atomic
statement):
- `recordFinalFailure`:
  ```sql
  INSERT ... VALUES ('image_jobs:failure_streak', '{"count":1,"raised":false}')
  ON CONFLICT (key) DO UPDATE SET value = jsonb_set(platform_settings.value, '{count}',
    to_jsonb((platform_settings.value->>'count')::int + 1))
  RETURNING value
  ```
  If `count >= IMAGE_JOB_FAILURE_STREAK` and not `raised`, run
  `UPDATE ... SET value = jsonb_set(value,'{raised}','true') WHERE key=... AND NOT (value->>'raised')::boolean RETURNING 1`.
  Only the caller that wins this update raises the item. This guarantees exactly one item even under concurrency.
  Every failure also writes a log line.
- `recordSuccess`: set `{count:0, raised:false}`. If it was `raised`, call `closeDeskNotice(ctx, 'image_jobs_failing')`
  with the note "Cover pictures are being made again."
- The item: `notifyPlatformDesk(ctx, { subjectKey: 'image_jobs_failing', subkind: IMAGE_DESK_SUBKIND.failing, kind: 'alert', ... })`.
  - Title: **"Cover pictures could not be made for the last 3 posts"**.
  - Body: *"The last 3 blog posts kept their standard cover picture because making a new picture failed each time.
    Posts still go out as normal. Check on the Video page that the render worker is switched on and up to date. This
    notice closes by itself as soon as a picture is made again."*
  - When `notifyPlatformDesk` returns null (no platform team), call
    `alertVideoOnce(ctx, 'image_jobs_failing:<streak start date>', title, body)`.

**Weight refusal** (`raiseWeightsRefused`): claim the once-key `image_weights_refused:<sha256(file + '\n' + version)>` in
`platform_settings` with `INSERT ... ON CONFLICT DO NOTHING`. Only when the insert succeeds, call
`notifyPlatformDesk({ subjectKey: same key, subkind: IMAGE_DESK_SUBKIND.weightsRefused, ... })`, with the same mail
fallback.
- Title: **"The picture model on <worker name> failed its safety check"**.
- Body: *"The model files on the render worker <worker name> do not match the approved version (<version>), so the
  worker refused to use them and makes no pictures. Covers keep their standard picture until this is fixed. Ask the
  person who looks after the render worker to download the model again. The worker checks the files again before it
  makes the next picture."*
- `data: { file, version }` holds the file name for whoever fixes it. No paths, digests or ids appear in the text. A
  new version raises a new item. The same version never raises a second one.

**Watch** (`imageJobWatch`, called from `Scheduler.blog()` right after `videoWatch`, with the same `.catch` log):
`expireImageLeases`. Then
`UPDATE image_jobs SET status='expired', finished_at=now WHERE status='queued' AND created_at < now - TTL`, with a log
line and no count. Then delete `image_job_files` whose job is not `running`, plus any file older than 1 hour.

The TTL guarantees that a worker coming online later does not dress up a week of old, already-published posts.

### 4.4 Routes (new `apps/server/src/routes/image-jobs.ts`, registered from inside `renderJobRoutes`)

So that the image endpoints share the same per-worker and failed-auth limits and the same token handling,
`renderJobRoutes` gets **one** added line at the end of its plugin body:
`await fastify.register(imageJobRoutes(ctx, { worker }))`. The existing video routes, `held()` and their schemas do not
change.

```
POST /api/render/image-jobs/claim {version}                       -> 204 | ImageClaimResponse
POST /api/render/image-jobs/:id/heartbeat {attempt}               -> {leaseUntil} | 409 lease_lost
PUT  /api/render/image-jobs/:id/files/:name?attempt&exp&sig       -> {ok, name, bytes[, repeated]}
     Authorization: Bearer aomv_...  x-content-sha256  content-length  (push-client.ts pushFile, unchanged)
POST /api/render/image-jobs/:id/complete {attempt, files}          -> {status:'done', candidates, picked}
POST /api/render/image-jobs/:id/fail {attempt, message, reason, weights?} -> {status}
```

- **claim**: `worker(req, 'image-claim', version)`. When `workerOutdated` applies, return 409 `worker_outdated`, as
  video does. Call `beatHeartbeat(ctx, 'render', { version })` so the Video page does not show the worker offline
  while it makes pictures, without `busy`, which stays video-only. Then
  `uploadExp = now + IMAGE_UPLOAD_URL_TTL_MS` and `claimImageJob(...)`. Sign one upload link per
  `c<n>-<size>.png`, n = 1..job.candidates, with `signedQuery(ctx, { method: 'PUT', renderId: jobId, attempt,
  name: 'image:' + file }, ttl, uploadExp)`. The `image:` prefix separates the domain from video links. Return the
  inline `input` (`brief` + `candidates` + `BLOG_COVER_SIZES`) and `heartbeatMs: IMAGE_HEARTBEAT_MS`. Write
  `logWorker(action 'image-claim', renderId: jobId, outcome 'attempt N')`.
- **held** (local helper): the row must be `running` with the same attempt and the same `worker_id`, otherwise
  `logDenied` + 409 `lease_lost`. For **complete** and **upload**, `lease_until >= now` is also required, so a result
  after the lease ran out is refused even before another worker reclaims the job.
- **upload**: register it in a child plugin with `addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: BLOG_COVER_ASSET.maxBytes + 1024 })`.
  This is the same pattern as `blog-platform.ts` image upload, and the app's 2 MB global limit is untouched. Steps:
  1. Bearer (401 + failed-auth limit) via `worker()`.
  2. `IMAGE_CANDIDATE_FILE_RE` on `name`, and `n <= job.candidates` (otherwise 404).
  3. `verifySignedLink` (403).
  4. Held, lease live, and `job.claim_exp === exp` (409).
  5. `x-content-sha256` is 64 hex, and the length equals `content-length` and is at most the cap (413).
  6. The sha256 of the buffer matches (400 `hash_mismatch`).
  7. `INSERT ... ON CONFLICT (job_id, name) DO UPDATE ... WHERE image_job_files.attempt <> $a OR image_job_files.claim_exp <> $e`
     (a stale slot is overwritten). When the same claim already uploaded different bytes: 409 `already_uploaded`. The
     same bytes again: 200 `repeated`.
  - PNG validation waits for complete, where `storeCoverAsset` does it.
- **complete**: held + lease live. The listed names must parse. The candidate indexes must be 1..n with no gaps, with
  `IMAGE_JOB_CANDIDATES.min <= n <= job.candidates`, and each candidate must have all three sizes (400 `incomplete`).
  Each listed file must be staged for this attempt and `claim_exp`, with the same sha256 and size (400
  `missing_artifact` / `hash_mismatch`). Build `CoverImages[]` from the staged bytes and call `completeImageJob`. Write
  `logWorker('image-complete', outcome 'done: N candidates, picked')`.
- **fail**: held (the lease does not have to be live: a worker may report a failure late, and the guard is the
  attempt). Call `failImageJob` with the worker's `name` for the Desk text. Write `logWorker('image-fail', outcome
  reason + message)`.

### 4.5 Lifecycle summary

```
post created (submitPost created / createManualPost) -> enqueueCoverJob -> image_jobs queued (one open per post)
worker: claim (lock 'image-job-claim') -> running, lease 2 min -> heartbeat every 30 s (hard cap 6 min)
        -> PUT c1..cN x 3 sizes (staged) -> complete -> blog_cover_assets x N -> job done
        -> BlogPostCoverChosen {assetKey: c1, candidates: [c1..cN]} (only if the post has no cover asset yet)
lease runs out -> attempt 1: queued again after 1 min | attempt 2: failed (stock cover, log, streak+1)
fail 'error'   -> same as above;   fail 'weights_refused' -> queued after 15 min, attempt not counted, one Desk item per file+version
3 final failures in a row -> one platform Desk item; success -> streak 0, item closed
never claimed in 24 h -> expired (log line only)
```

### 4.6 Picking another candidate

The candidates are on the post (`coverImage.generated.candidates`, already in the `BlogPost` DTO), and
`setGeneratedCover` accepts any stored key. The owner-facing picker (thumbnails, one click, no ids) is **GWP-138**,
which already depends on this card. This card adds no UI.

### 4.7 Event sourcing and replay

- No new event and no change to any existing event or projector. The only domain write is the existing
  `BlogPostCoverChosen` (GWP-134), appended through `setGeneratedCover`. Desk items use the existing
  `DeskItemCreated`/`DeskItemRepeated`/`DeskItemResolved` events.
- `image_jobs`, `image_job_files`, `blog_cover_assets` and the `platform_settings` keys are operational, so a rebuild
  does not touch them. A rebuild replays `BlogPostCoverChosen` to the same `content.coverImage.generated`.
- A post with no job has no `generated`, and every render path goes through `coverUrl`'s stock branch, so its output is
  byte-identical. `blog-cover-golden.test.ts` must stay green unchanged.

### 4.8 Docs

- `docs/VIDEO-RENDERER.md`: a new section **"Image jobs"** after "Remote render worker (render job API)". It covers:
  - why it is a separate queue (its own table and lock, so neither queue waits on the other);
  - which posts get a job and where the brief comes from;
  - the five endpoints and the upload protocol (same as the video push);
  - the lease, heartbeat, hard cap, attempts, retry wait and 24 h expiry (a table of the constants);
  - the results (three sizes per candidate, c1 auto-picked, picking another one comes with the editor);
  - failure handling (stock cover, log line);
  - the two Desk items and when they close or repeat.
- `docs/BLOG-API.md` "Generated covers": one paragraph. New posts get candidate pictures automatically when a render
  worker can make them. `coverImage.generated.candidates` lists them. A post submitted with its own `generated` cover
  gets no job.

## 5. Acceptance criteria mapping

| Criterion | Design | Test (vitest, real Postgres, `apps/server/test/image-jobs.test.ts`, helpers from `render-jobs.test.ts` and `helpers/png.ts`) |
|---|---|---|
| Image job claimed while a video render is queued and one runs under the video lock | Own table, own lock key, no join to `video_renders` | Seed a queued and a `rendering` (live lease) video render with `helpers/render.ts`. On a separate pool client, hold `pg_advisory_lock(hashtext('video-render-claim'))`. An image claim answers 200 within a `Promise.race` of 2 s. Release the lock. The reverse: hold `'image-job-claim'`, and `claimRender` still returns |
| Lease expiry reclaimed by another worker; late result refused | `expireImageLeases` in claim, guarded writes, `lease_until >= now` on upload and complete | Worker A claims. The clock moves `IMAGE_JOB_LEASE_MS + 1 s` (and past the retry wait). Worker B claims (attempt 2). A's heartbeat, upload and complete get 409 `lease_lost`. B completes |
| 3 to 4 candidates stored as assets, first picked | `completeImageJob` | Upload 4 candidates x 3 sizes (`coverImages(rgb)` with different colours). After complete, `blog_cover_assets` has 4 keys x 3 rows, `getPost(...).coverImage.generated` has `assetKey === keys[0]` and `candidates` equal to all four in order, and `/blog/<slug>` serves the generated URL. The same with 3. 2 candidates gives 400, and a candidate missing one size gives 400 |
| Failed or timed-out job keeps the stock cover with no Desk item; 3 in a row raise exactly one; a 4th does not | Streak in `platform_settings`, insert-once raise, `notifyPlatformDesk` | Designate a platform team in the test (as the `platform-team` tests do). Job 1: fail twice, so it ends `failed`. The post has no `generated`, and no `desk_items` row has subkind `image_jobs_failing`. Job 2: time out twice through the clock, still none. Job 3: one item. Job 4: still one (count of rows, `repeat_count` unchanged). A success sets the count to 0 and closes the item. Three more failures raise a new one |
| Weight refusal raises one plain-language Desk item | `raiseWeightsRefused` | `fail {reason:'weights_refused', weights:{file:'flux1-schnell-q8.gguf', version:'2026-12'}}`. One item, whose title names the worker and whose body has no path, digest or uuid (regexes). The job is back in `queued` with `attempts` unchanged and `not_before` 15 min ahead. A second refusal of the same file and version gives no new item. A new version gives a new item. The streak is unchanged |
| Existing video tests unchanged; `claimRender` and the lock not modified | No edits in `video/render-jobs.ts`, `video/push.ts` or the video routes; one `register` line | `render-jobs.test.ts`, `render-fallback.test.ts` and `video-rerender.test.ts` pass with no edits. Review: `git diff` shows `video/render-jobs.ts` untouched |
| Replay identical; post without jobs renders as before | 4.7 | Create posts (API, platform POST, manual), complete a job for one of them, snapshot `blog_posts`, `rebuildProjections`, compare rows. `image_jobs` and `blog_cover_assets` row counts stay the same. `blog-cover-golden.test.ts` stays green |
| Docs | 4.8 | Review |

Further tests:
- Enqueue: one job per new post (API, platform POST, manual), with the `derived` brief containing the title. None on
  revise, on a slug retry, or for a post submitted with a stored `generated` cover. A second enqueue for an open job is
  a no-op. A brief-only `generated.prompt` (insert the content by hand to simulate GWP-140) gives source
  `post_prompt`. An enqueue error (drop the table in a transaction, or stub) still creates the post.
- The 24 h expiry. The hard cap: a heartbeat after 6 min gives 409.
- The upload: bad signature 403, a foreign worker 409, sha mismatch 400, over 5 MB 413, the same bytes twice give
  `repeated`, other bytes 409, a name outside the regex 404, and `c4` on a 3-candidate job 404.
- Rate limits are shared with video: 120 mixed video and image calls a minute, then 429.

Run only these server suites, plus `blog-cover*.test.ts`, `blog.test.ts` and `blog-manual.test.ts`. Leave the e2e
suites alone.

## 6. Risks

- **A plain background on the live blog before the overlay.** Once a worker produces images, `coverUrl` shows the
  picked background as it is. The brand overlay is applied only when GWP-148 lands. No worker can make images until
  GWP-145/146 ship, so GWP-148 should land before GWP-146 is deployed. This order goes to the planner as a note.
- **Old posts dressed up late.** This is prevented by the 24 h queue expiry, and jobs are queued only at creation.
- **Desk spam.** This is prevented by the atomic `raised` flag (one item per streak) and the insert-once key per weight
  version. `notifyPlatformDesk` also coalesces by subject.
- **Large uploads in the app.** The limit is per route, 5 MB per file, with at most 12 files per job. The bytes go to
  Postgres, as `blog_images` and `blog_cover_assets` already do. Staged files are pruned by the watch.
- **Prompt content.** Post text goes only to the local model. It is never shown publicly, apart from `generated.prompt`
  on the public JSON, which GWP-134 accepted. Quotes are avoided so the model is less likely to draw text. The negative
  prompt helps SDXL, and GWP-145 should also check for text if it can.
- **`raiseDeskItem` vs `notifyPlatformDesk`.** This departs from the card's wording, for the reason in 3.5. The
  behaviour asked for (one plain-language Desk item) is met.
- **Migration number clash** with GWP-140 (3041). Take the next free number at build time.

## 7. Out of scope

The model runtime, the GPU mutex, the weight check and the worker loop (GWP-145). The worker image and weight cache
(GWP-146). Composition and overlay wiring (GWP-148/149). The video thumbnail (GWP-139). The candidate picker and
regenerate (GWP-138).
