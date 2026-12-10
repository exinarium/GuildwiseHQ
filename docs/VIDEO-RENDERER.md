# Video renderer (`@aom/video`)

Renders a faceless video from a script: narration in the Kokoro `af_heart` voice (the voice of the help videos, same
speech cache), scene cards, clips of the help videos, captions, a thumbnail and a YouTube description. Nothing here
uploads anything. The review flow, the queue and the YouTube upload build on `renderScript`: see docs/BLOG-API.md "YouTube" (`apps/server/src/video/sweep.ts`, started by `video-worker --loop`, compose profile `video`).

## Pieces

- `packages/shared/src/video`: `VideoScriptSchema` (scenes: title, points, quote, code, clip, image, outro; `long` or
  `short`; chapters; `meta` limits in `VIDEO_LIMITS`), `parseVideoScript(json, { clipSlugs })` (clip slugs, word range of
  the format, no demo data), `NARRATION_STYLE`, `PRONUNCIATIONS`, `speakable()` (what the voice reads: pronunciation map,
  "1.2.0" becomes "version one point two", numbers in words, no URLs) and `buildDescription()`.
- `packages/video`: `speak()` and the ffmpeg helpers (moved from `e2e/video/voice.ts`, which re-exports them),
  `buildTimeline()` (a cue starts after the earlier cues, each followed by 0.7 s; consecutive cues with the same scene
  share one scene), `renderVideo(script, opts)`.
- `apps/server/src/video`: `clips.ts` (the help video catalog from `media/videos/*.json`; a clip scene is a chapter or a
  `from`/`to` range of the MP4: trimmed, slowed to at least 0.8x, or its last frame held; audio dropped; branded frame) and
  `renders.ts` (`renderScript(script, opts)` validates, then renders).
- `apps/server/src/video-worker.ts` (bundled to `dist/video-worker.mjs`): the CLI below and `--loop`, the queue worker (claims a render, uploads approved videos, heartbeat, clean-up).

## Render one script

```
pnpm --filter @aom/server build
node apps/server/dist/video-worker.mjs --render packages/video/test/fixtures/agents-long.json --out /tmp/out
node apps/server/dist/video-worker.mjs --list-clips
```

Output in `--out`: `video.mp4` (`short.mp4` for a Short: 1080x1920 with large burned-in captions), `captions.vtt`,
`captions.srt`, `thumb.png` (long only, 1280x720), `description.txt`, `script.json`, `render.log`. H.264 high 30 fps
CRF 20, AAC 48 kHz stereo, fast start; 0.3 s cross fades; slow zoom on cards.

Every H.264 encode runs `AOM_VIDEO_ENCODE_THREADS` threads (default 4, lowered to the machine's cores; a missing or
invalid value uses 4), and each scene segment is decoded with one thread in the final encode, so peak memory does not grow
with the core count. `render.log` (and the worker log, with the post and render id) records the count once per render.
Each scene still costs about 70 MB of peak memory in the final encode: a typical 10 to 30 scene video peaks at 1.4 to
2.9 GB, and very long scripts (over about 45 scenes) need more than 4 GB.

## Composed images

`renderComposition({ headline, kicker, background }, outDir)` (`packages/video/src/jobs.ts`, template
`compositionHtml` in `scenes.ts` with `assets/templates/composition.css`) puts a background picture under the brand
overlay: the Guildwise mark, the kicker and the headline on a dark scrim panel, in the 2.0 palette
(`COMPOSITION_PALETTE`). One call renders three PNGs in one browser launch:

| Size | File | Use |
|---|---|---|
| 1200x630 | `composed-1200x630.png` | blog hero and og:image |
| 1080x1080 | `composed-1080x1080.png` | Instagram |
| 1280x720 | `composed-1280x720.png` | YouTube |

- The headline is limited to `HEADLINE_MAX` (90) characters and the kicker to `KICKER_MAX` (32); longer text is cut at a
  word boundary and ends with an ellipsis. The layout of each size fits the longest allowed headline without cropping.
- `background` is an optional local file. Only PNG, JPEG and WebP are used (recognised by their bytes, at most 15 MB; SVG
  is refused). Without one, or with anything else, the composition uses the plain ink background
  (`background: 'plain'` in the result).
- The template is offline: everything is inlined, a Content-Security-Policy allows only inline styles and `data:`
  images, and the page renders with JavaScript off, offline, with every request aborted. `blockedRequests` in the
  result counts refused requests and is 0.
- The video thumbnail: given a background (`thumbnailBackground` in the render options), a long video's thumbnail is
  this template at the `video` size with the short title (`thumbnailTitle()`, at most 5 whole words) and the kicker,
  rendered locked as a JPEG (quality 85) to `thumb.jpg`. It is refused, deleted and replaced by the plain template
  `thumb.png` (exactly as before) when the background is not a picture, the page made a request, the render failed or
  took over 30 seconds, or the file is empty, over 1,000,000 bytes or not 1280x720. The log says `thumbnail: generated`
  or `thumbnail: template (<reason>)`. Without a background the thumbnail step is the template alone, as before.
- Where the background comes from: the in-process worker reads the blog post's generated 1280x720 picture from the
  database; the remote worker gets `options.thumbnailBackground` (`path`, `sha256`, `bytes`) in its job input and
  downloads that public cover path from its own server without its token, checking the size and the hash. Any problem
  gives the plain thumbnail; the render never fails because of it.
- The branded images of blog posts are made as **composition jobs** (below). Those images are for the blog page,
  `og:image`, link cards and the Instagram square; a video's YouTube thumbnail is always its own render thumbnail (above).

### Composition jobs (branded blog covers)

A blog post with a generated background (not rejected, and no branded image of its current title and background) is
composed by whoever has a browser:

- the **remote render worker** (`video-worker --remote`), through the render job API. This is the production layout: a
  publish-only worker on the VPS (`AOM_VIDEO_ROLE=publish`, the slim image without a browser) plus the render worker on
  the DevBox;
- the **in-process render role** (`AOM_VIDEO_ROLE=render` or `all`) when it has a browser and the database: one post per
  pass, as before.

Both take the same job (`apps/server/src/video/composition-jobs.ts`): one candidate rule (`COMPOSE_CANDIDATES_SQL` plus
`needsComposition`), one claim (advisory lock `composition-job-claim`, a post that is running is never claimed twice),
one recording (`recordComposedCover` with the post's event stream version taken at claim time) and one backoff. Stock-only
posts are never composed. The table `composition_jobs` holds one row per post (operational, like `image_jobs`; not a
projection) with the current attempt, its lease and the backoff; staged uploads wait in `composition_job_files`.

- **Lease.** A claim holds the job for 2 minutes; the worker heartbeats every 30 s, never past 6 minutes from the claim.
  A lease that runs out counts as a failed try and the post can be claimed again.
- **Backoff.** Tries 1 and 2 of a title and background run again at once; the 3rd failure in a row waits an hour. A new
  title or background starts again from 0.
- **Stale.** When the title, the background or anything else in the post changed between claim and complete,
  `recordComposedCover` answers `stale_cover`. That is not a failure: the job closes as `stale`, the images are not used,
  no try is counted, and the post is claimed again with its new version.
- **Plain fallback refused.** `renderComposition` quietly uses the plain background when it cannot read the file; a
  composition job refuses that result as a failed try (`the background picture could not be read`).
- **State.** The post API has `composition: { state, error, retryAt }`: `none`, `queued` (waits for a worker), `running`,
  `failed` (three tries failed; `error` says why, `retryAt` when it tries again by itself) or `composed`. `composedPending`
  is unchanged. `POST /api/platform/blog/posts/:id/cover/compose/retry` ("Try again") forgets the backoff so the next claim
  takes the post (409 `nothing_to_compose` when there is nothing to compose).
- With no render worker online and no in-process browser, a post stays `queued`. The Video page shows the render worker
  as offline.

The worker side (`apps/server/src/video/composition-worker.ts`, the DB-free `composition-render.ts`) runs as the third
loop of the remote worker, beside the video and image loops. It loads no model and never takes the host GPU lock. Per
job it downloads the background through its signed link (bearer token and version header too; size and sha256 checked),
renders the three sizes with one `renderComposition` call (one browser launch), checks every PNG (exact size, at most
5 MB), uploads the three files and completes. On any error it calls `fail` with the reason.

| Route | Does |
| --- | --- |
| `POST /api/render/composition-jobs/claim {version}` | 204, or the job: headline, kicker (`New article`), stream version, the signed background link with its sha256 and size, and three signed upload links |
| `GET /api/render/composition-jobs/:id/background?attempt&exp&sig` | the 1280x720 background (bearer, signature and a live lease) |
| `POST /api/render/composition-jobs/:id/heartbeat {attempt}` | extends the lease, or 409 `lease_lost` |
| `PUT /api/render/composition-uploads/:id/composed-<size>.png?attempt&exp&sig` | one PNG (bearer, signed link, `x-content-sha256`, at most 5 MB) |
| `POST /api/render/composition-jobs/:id/complete {attempt, files}` | `{status: 'done'}` or `{status: 'stale'}` (200 both) |
| `POST /api/render/composition-jobs/:id/fail {attempt, message}` | `{status: 'retry'}` or `{status: 'failed'}` |

Worker auth, the version check (`409 worker_outdated`), the rate limit and the worker log are the image job ones.
`:id` is the job id of one claim; every claim gets a new one, and links of an earlier claim are refused.

**Edge (operator note).** The uploads, and only they, live under `/api/render/composition-uploads/`. A composed PNG over a
photo-like background is often larger than 1 MB, and the production nginx edge allows 1 MB on `/api/render/`. The VPS
nginx file needs a location for this prefix with `client_max_body_size 6m` (the same allowance as the image job uploads).
Until it is deployed, larger uploads get HTTP 413: the worker reports `fail` with `push of composed-1200x630.png refused:
HTTP 413`, and after three tries the post shows *failed* with that reason. Once the edge is updated, "Try again" recovers
it.

## Needs

The voice and a static ffmpeg: `e2e/video/setup-voice.sh` (installs into `~/.cache/aom-video`, `AOM_VIDEO_HOME`).
Playwright's Chromium (`playwright install chromium`, or `AOM_CHROMIUM_PATH`). Fonts: Liberation Sans or Inter on the
machine. `AOM_FFMPEG` picks another ffmpeg, `AOM_MEDIA_VIDEOS_DIR` another folder of help videos (for the clips, and for library posts when `AOM_MEDIA_URL` is
unset, see "Help videos on the publish worker"), `--silent` renders with
silent placeholder audio when the voice is missing (smoke tests only).

`checkReelsFile(file)` (`packages/video/src/reels.ts`) checks a rendered MP4 against Instagram's Reels rules with that ffmpeg (no ffprobe needed); the publish sweep runs it after Instagram refuses a file. When the file passes and Instagram still refused it, the sweep makes the strict Reels copy once (`makeReelsCopy`, `packages/video/src/reels-copy.ts`): it aims under 10 MB (`REELS_COPY.maxBytes`) by capping the video bitrate for the clip's length, and re-encodes once more when the first pass is too large.

## Worker roles

The video worker (`node dist/video-worker.mjs --loop`) has two halves, picked with `AOM_VIDEO_ROLE`:

| Role | Does | Heartbeat |
| --- | --- | --- |
| `render` | claims and renders one video at a time (needs Chromium, ffmpeg, the voice; the renderer is loaded only here) | `video_worker_render` |
| `publish` | render rows, the missed-slot watch, destination rows, uploads and slot posts, re-checks, cleanup | `video_worker_publish` |
| `all` (default) | both, as a single container always did | both |

`GET /api/platform/video/status` reports `render` and `publish` (`{ running, lastSeen, version, outdated, activity }` each, see "Worker
version" below) and `serverVersion`; `worker` stays as the combined view (running only when both are).

Use it when the machine that publishes cannot render (for example a VPS without AVX): run `AOM_VIDEO_ROLE=publish` there and render on a machine that can, with the remote render worker below. The renderer never needs the database.

### Help videos on the publish worker

A library post (a recorded help video, artifact marker `lib:<slug>`) is uploaded by the publish half. Where it takes the files
from depends on `AOM_MEDIA_URL`:

| `AOM_MEDIA_URL` (publish role) | Where `<slug>.mp4` and `<slug>.vtt` come from |
| --- | --- |
| unset (default) | the local folder `AOM_MEDIA_VIDEOS_DIR` (`/opt/media-videos` in the image), as before |
| set (for example `http://media:80`) | the media service: `<AOM_MEDIA_URL>/videos/<slug>.mp4` and `.vtt`, no authentication |

With it set, the worker downloads the files for each upload attempt into `AOM_VIDEO_DIR/.library-tmp` and deletes them once the
upload (or the captions step) is done; the daily cleanup removes leftovers older than 6 hours (a worker that died mid-download).
A local folder is not used even when it exists. A 404 for the MP4 fails the upload for good with a message naming the slug and
the media service (Retry tries again, for example after the media image is updated); an unreachable media service, an error
status or a cut download is retried with the usual upload back-off. Captions the media service does not have are skipped with a
warning. The render role still needs the help videos locally (the clips are cut from them), so only a worker running
`AOM_VIDEO_ROLE=publish` can do without them.

## Remote render worker (render job API)

A render worker on another machine has no database access and no shared volume. It talks to the server over HTTPS only. The older DB-connected remote worker and the push endpoint are gone: `AOM_VIDEO_PUSH_URL` makes `video-worker` refuse to start (the app only logs a warning), and `AOM_VIDEO_WORKER_TOKEN` only switches the old push endpoint on; it is no longer a credential.

**Token.** In Platform, Video, Settings, **Render workers**, add a worker. The render worker token is shown once. You can revoke it; the card shows last seen, network address, version and an encoder badge. Adding and revoking ask **Confirm it's you**.

**Run it.**

```
node apps/server/dist/video-worker.mjs --remote
```

| Key | Meaning |
| --- | --- |
| `AOM_RENDER_SERVER_URL` | the server's address; must be https (loopback excepted) |
| `AOM_RENDER_WORKER_TOKEN_FILE` | file holding the token (preferred) |
| `AOM_RENDER_WORKER_TOKEN` | the token itself, if no file |
| `AOM_VIDEO_DIR` | scratch folder for renders |
| `AOM_VIDEO_ENCODE_THREADS` | H.264 threads (see above) |
| `AOM_VIDEO_GPU` | `off`, `require`, or unset for automatic |
| `AOM_FFMPEG_GPU` | path of the NVENC ffmpeg |

**What it refuses.** The worker will not start with `DATABASE_URL` or `AOM_SECRET_KEY` set, with a plain http server address, or with `NODE_TLS_REJECT_UNAUTHORIZED=0`. It receives only the script to render and short-lived signed upload links; the server does every database write.

**Version check.** The worker-version rules below apply to this worker as well.

### Limits and heartbeat

- The hosted worker container runs with `--cpus 4 --memory 4g` (`render-worker.sh`). These limits are documented here, not changed.
- During the voice step Kokoro uses every CPU the container has. The worker does not cap its threads or lower the priority of its children: the voice step is about three quarters of a render and a cap would slow every render. The worker stays responsive because every render child process (Kokoro, ffmpeg) runs asynchronously, outside the worker's event loop. `AOM_VIDEO_ENCODE_THREADS` bounds libx264 only (memory, see above); NVENC ignores it.
- The worker heartbeats every 60 s while it holds a render, and once right after the claim. The Video page shows "busy" and "Rendering <post title>" while beats arrive, and offline once the last beat is more than 3 minutes old (a worker that was killed mid-render is never shown as busy). A heartbeat sent more than 90 s late is logged as `render worker: heartbeat delayed <N>s (render <id>, step <step>)`.

### GPU (NVENC)

The remote worker image carries a second ffmpeg with NVENC at `/opt/ffmpeg-gpu/bin/ffmpeg`. At start the worker runs a 3 second test encode. For it to pass, the host needs:

- the NVIDIA driver and the NVIDIA container toolkit (runtime);
- the host package `libnvidia-encode-<driver>` matching the driver (for example `libnvidia-encode-595`);
- the container started with `--gpus all`.

If any of that fails, the worker renders on the CPU, and that is reported, not hidden: a warning badge with the reason on the Render workers card, a callout on the Video page, and one mail to the super admins per worker per 24 hours. If NVENC fails during a render, that render falls back to the CPU (`cpu_fallback`). With `AOM_VIDEO_GPU=require` the worker does not fall back; `off` never uses the GPU. A mail also goes out (once per 24 hours) when no render worker was seen for 30 minutes while renders wait.

The in-process worker (`video-worker --loop`, the default for self-hosters) stays CPU-only. For the hosted service the render worker runs on a separate machine with `deploy/render-worker/render-worker.sh install|start|stop|restart|status`.

**Worker version.** A worker must not be older than the server it renders for:

- The app records its application version (the newest dated release in its bundled `CHANGELOG.md`) at boot as the platform
  setting `server_version`. Every heartbeat carries the worker's own version (`video_worker_<role>` gets `version`), and so does
  every request to the render job API (`x-worker-version`).
- `GET /api/platform/video/status` reports `version` and `outdated` per role and `serverVersion`. A worker older than the server,
  or one that reports no version (a build from before version reporting), is `outdated`; an equal or newer one is not. The
  Video page shows each worker's version, an "outdated" badge and a "Video worker out of date" problem with both versions, and
  the watch mails the super-admins once per worker version and server version.
- An outdated render worker claims no render: it logs `video worker <v> is older than server <v>; update the worker` once and
  keeps beating. A request from an outdated worker (or one without the header) gets `409 worker_outdated` with the same message;
  the render goes back to the queue without counting the attempt and waits 10 minutes, unless a current worker asks first.
- Update the worker together with the server. Once an updated worker beats, the flag clears and it renders again with no manual
  step. There is no override. A worker from before version reporting that writes to the shared volume (no push) cannot be
  refused, only flagged.

## Image jobs

Generated cover backgrounds for blog posts (plain pictures, no text) are made by a render worker through a queue of
their own: the `image_jobs` table, its own claim lock (`image-job-claim`), its own lease and heartbeat. An image job is
never a kind of video render, so a cover never waits behind a video and a video never waits behind a cover; the video
claim, its lock and its leases are unchanged. Code: `apps/server/src/video/image-jobs.ts` (database side) and
`apps/server/src/routes/image-jobs.ts` (the worker API). The tables are operational, like `video_renders`: not
projections, untouched by a projection rebuild. The only domain write is the existing `BlogPostCoverChosen`.

**Which posts get a job.** Every new post: from the agent API (the blog writer included), the platform POST and the
hand-written editor. Not a revision, a retry of the same post, an imported article, or a post that already came with
its own generated cover. A post has at most one open job. The brief is the post's own picture prompt when it has one
without a picture yet; otherwise the server builds it from the title, summary, tags and cover description, plus a fixed
brand style (flat geometric illustration, deep ink-blue with lime accents, nothing written in the picture).

**The worker API.** Same worker tokens, the same 120 requests a minute per worker and the same failed-login limit as
the video job API (the routes are registered inside it):

```
POST /api/render/image-jobs/claim {version}                              -> 204 | {jobId, attempt, leaseUntil, heartbeatMs, input, uploadUrls}
POST /api/render/image-jobs/:id/heartbeat {attempt}                      -> {leaseUntil} | 409 lease_lost
PUT  /api/render/image-jobs/:id/files/c<n>-<size>.png?attempt&exp&sig    -> {ok, name, bytes[, repeated]}
POST /api/render/image-jobs/:id/complete {attempt, files}                 -> {status: 'done', candidates, picked}
POST /api/render/image-jobs/:id/fail {attempt, message, reason, weights?} -> {status}
```

The brief travels inline in the claim (`input`: prompt, style, style words, negative prompt, candidate count and the
three sizes). Uploads use the same protocol as the video push (`push-client.ts` `pushFile`: bearer token, signed link,
`x-content-sha256`, `content-length`), at most 5 MB per file. Each candidate is uploaded in the three cover sizes
(1200x630, 1080x1080, 1280x720), as `c1-...` to `c4-...`. The files are staged in Postgres until complete. An outdated
worker gets `409 worker_outdated`, as for video. Heartbeat, upload, complete and fail are bound to the claiming worker
and attempt; upload and complete also need a live lease, so a result that arrives after the lease ran out is refused
even before another worker takes the job.

| Constant | Value | Meaning |
|---|---|---|
| `IMAGE_JOB_LEASE_MS` | 2 min | a claim holds the job this long; each heartbeat extends it |
| `IMAGE_HEARTBEAT_MS` | 30 s | how often the worker beats while it works |
| `IMAGE_JOB_ATTEMPT_MAX_MS` | 6 min | hard limit of one attempt from its claim; later heartbeats are refused |
| `IMAGE_JOB_MAX_ATTEMPTS` | 2 | one retry, then the job has failed for good |
| `IMAGE_JOB_RETRY_WAIT_MS` | 1 min | a failed or timed-out attempt waits this long before the next claim |
| `IMAGE_JOB_QUEUE_TTL_MS` | 24 h | a job nobody claims in time expires (log line only) |
| `IMAGE_WEIGHTS_WAIT_MS` | 15 min | the wait after the worker refused its model files |
| `IMAGE_JOB_CANDIDATES` | 3 to 4 (asks 4) | candidates per job |

A job whose lease runs out without a heartbeat goes back to the queue (the next claim or the scheduler's watch notices)
and another worker can take it. The watch also expires jobs nobody claimed in 24 hours, so a worker that comes online
late does not dress up old, already published posts, and prunes staged files.

**Results.** Complete stores each candidate as a generated cover asset (three sizes each, the same store as
`BLOG-API.md` "Generated covers"). The first candidate becomes the post's cover, with the others listed as
`coverImage.generated.candidates`, unless the post got a cover in the meantime (then the pictures are stored and the
post is left alone). The brand overlay is applied later, at composition. Choosing another candidate comes with the blog
editor.

**Failures.** A job that fails or times out leaves the stock cover in place and writes a log line, nothing louder.
Desk items go to the platform organisation's desk (a mail to the super admins when no platform team is designated):

- When 3 jobs in a row fail for good (after their retry), one item: "Cover pictures could not be made for the last 3
  posts". Further failures add nothing. The next successful job resets the count and closes the item; another 3 failures
  in a row raise a new one. Expired jobs (never claimed) do not count.
- When a worker reports that its model files do not match the approved version (`reason: 'weights_refused'` with the
  file name and version), one item right away: "The picture model on <worker> failed its safety check". It names the
  worker and the version, never a path or a digest. The same file and version never raise a second item; a new version
  does. The attempt does not count, and the job waits 15 minutes before it may be claimed again.

## Images (local model)

The worker side of [Image jobs](#image-jobs). Only the remote render worker (`video-worker --remote`) makes pictures,
in a second loop next to its video loop (video claiming is unchanged). The in-process worker (`--loop`) is CPU-only and
never makes pictures. Image jobs switch on when `AOM_IMAGE_WEIGHTS_DIR` is set.

| Env | Meaning | Default |
| --- | --- | --- |
| `AOM_IMAGE_WEIGHTS_DIR` | Weight cache on the host (absolute path, local disk, about 8 GB free). Setting it switches image jobs on | unset (off) |
| `AOM_IMAGE_PYTHON` | Python of the image runtime (torch, diffusers, transformers, safetensors, Pillow) | `$AOM_VIDEO_HOME/image-venv/bin/python` |
| `AOM_IMAGE_IDLE_UNLOAD_SECONDS` | Unload the model after this much idle time (30 to 86400) | `300` |
| `AOM_GPU_LOCK_FILE` | The host GPU lock. Every GPU process on one host must point at the same file | `<AOM_IMAGE_WEIGHTS_DIR>/gpu.lock` |

**GPU sharing.** The picture model and a video render never hold VRAM at the same time. A host lock (`flock` on the lock
file, so it works across processes and containers that share the directory; not on NFS) decides who owns the GPU.
Videos always win: a video render on NVENC raises a "video wants the GPU" flag (a shared lock on `<lock>.video`) and
then waits for the GPU; it holds it for the whole render (voice, browser and every encode) and for the NVENC test
encode at start. The picture side takes the GPU only without waiting and never while that flag is up, and it claims a
job only once it holds the GPU, so a picture lease never waits behind a video. When a video wants the GPU, the picture
side finishes its current job (at most 3 minutes), ends the model process and releases the GPU; the video then starts
on NVENC as before. Renders on the CPU encoder take no lock. The model is also unloaded after the idle time. VRAM is
logged in three lines: at load, after each job and at unload (`unknown` when `nvidia-smi` is absent). Without `flock`
the picture side stays off; video renders without the lock.

**Model.** SDXL base 1.0 (fp16, diffusers), chosen over FLUX.1-schnell because it fits whole in 10 GB next to NVENC
without quantization or offload, comes from one first-party source, has a real negative prompt for "no text", and makes
4 candidates in about 70 s cold on an RTX 3080 (the devbox run measures it). It renders 1344x768 and each candidate is
resized and centre-cropped to the three cover sizes. The prompt, style words and negative prompt come from the server;
the style words are always kept whole within the model's 77-token limit, and the brief is shortened if needed. One job
(check, load and every candidate) must finish within 180 s, or the model process is ended and the job fails with a
`timeout:` message. Licence: CreativeML Open RAIL++-M; the operator's host downloads the weights, they are not
redistributed.

**Weight cache.** Each weight file has a pinned URL and an owner-approved SHA-256 in
`packages/video/src/image-weights.ts` (safetensors, JSON and text only). The pinned model is Stable Diffusion XL base
1.0 (`stabilityai/stable-diffusion-xl-base-1.0`, fp16 variant) at revision `462165984030d82259a11f4367a4eed129e94a7b`
(18 files); changing any value needs the owner's approval again. On the devbox the first image job downloads about 7 GB
into `/data/guildwise-render/image-weights`, verifies every file by its SHA-256, and keeps the files across restarts and
upgrades. If a pin were empty or malformed, image jobs would stay off with one log line. The worker downloads the files once, before it claims any job, into
`<AOM_IMAGE_WEIGHTS_DIR>/sdxl-base-1.0/<revision>/` (no credentials are sent), checks each against its digest, and
checks every file again before every load. A file that does not match is refused: deleted after a download, or moved to
`<AOM_IMAGE_WEIGHTS_DIR>/quarantine/` before a load, and never loaded. Weights are never in an image or the repository.

**No network.** The model runs in a child process under `net-jail.py`: a seccomp filter makes every `socket()` except
AF_UNIX (local sockets, which libcuda needs for the GPU) and `io_uring_setup` fail, so every other family is refused. The jail checks that it holds, and only then starts the model. The child gets an allow-listed
environment with the offline switches and no tokens. If the filter cannot be installed (an unknown CPU type, a kernel
without seccomp), picture jobs stay off ("image jobs off: no network isolation") and are checked again after 6 hours;
they never run with network.

**"The picture model on <worker> failed its safety check".** This Desk item means the worker found model files that
differ from the approved version and refused to use them. Nothing was loaded, and covers keep the stock picture. The
worker pauses pictures for 6 hours, then downloads the files again and checks them. If the item comes back, the source
of the model changed, and a newly approved version is needed.

## Tests

`cd packages/shared && npx vitest run test/video.test.ts`; `cd packages/video && npx vitest run` (the render smoke test
runs with `AOM_VIDEO_RENDER_TEST=1` and the voice installed); `apps/server/test/video-clips.test.ts`.
