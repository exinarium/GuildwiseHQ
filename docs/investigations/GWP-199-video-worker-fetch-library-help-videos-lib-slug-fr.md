# Publish worker: fetch library help videos from the media service (AOM_MEDIA_URL)

Backlog items: b6916627-f09d-4e22-bd95-84dbdb48453b (GWP-7, this change) and 01de605a-c921-4d03-a575-14a3db608c76
(GWP-111, the Reels retry, handled in a sibling change of the same parent).

## Question

A library post (a recorded help video) stores the artifact marker `lib:<slug>`. The publish worker turns it into a
local file through `artifactPath` (`apps/server/src/commands/video-posts.ts:389`) → `libraryFile`
(`apps/server/src/video/library.ts:88`) → `mediaVideosDir` (`apps/server/src/video/clips.ts:22`, `/opt/media-videos`
in the image). Because of that, the cloud publisher image carries about 157 MB of help videos. How should the publish
worker get the MP4 and the VTT from the media service at `AOM_MEDIA_URL` instead, without changing what is stored, while
keeping the local folder working when the variable is unset?

## Findings

### The media service

- `media/Caddyfile`: a static Caddy server on port 80. `GET /videos/<file>` serves `/srv/videos/<file>` (HTTP Range,
  `text/vtt` for `.vtt`, no directory listing), `/healthz` answers `ok`, anything else is 404. No authentication.
- `media/Dockerfile` copies `media/videos/` to `/srv/videos/`, so `<slug>.mp4` and `<slug>.vtt` are at
  `<AOM_MEDIA_URL>/videos/<slug>.mp4` and `<AOM_MEDIA_URL>/videos/<slug>.vtt`. A missing file is a plain 404.
- `/videos/manifest.json` lists each file with `sha256` and `bytes` (`media/build-manifest.mjs`). Not needed for this
  change (see "Integrity").
- The app already uses the same variable: `config.mediaUrl` (`apps/server/src/config.ts:99`, validated as an http(s)
  URL, empty means unset) feeds `registerMediaProxy` (`apps/server/src/app.ts:798`), which builds the upstream path as
  `base.pathname.replace(/\/$/, '') + '/videos/...'`. The worker builds its `ctx` with the same `loadConfig()`
  (`apps/server/src/video-worker.ts:12`), so `ctx.config.mediaUrl` is already there in the worker.
- Network: in both compose files the media service is `http://media:80` on the internal compose network, with no
  published port. The cloud publisher (`guildwise-cloud/docker-compose.prod.yml`) is on that same network.

So the URL shape is `new URL('videos/<slug>.<ext>', base-with-trailing-slash)` with no auth. No new endpoint is needed
and none is exposed.

### Who actually resolves a `lib:<slug>` artifact

I checked every caller of `artifactPath` against what a library render can contain. A library render is written only by
`insertLibraryRender` (`video-posts.ts:1736`): `artifacts = { video: 'lib:<slug>', captionsVtt?: 'lib:<slug>', chapters }`,
`library = true`, and the post is always `kind='tutorial', format='long'` (`importLibrary`, `video-posts.ts:1810`).
`destinationsOf` (`video-posts.ts:993`) refuses any destination other than YouTube for a long video.

| Consumer | Key it reads | Reached for a library post? | Needs |
| --- | --- | --- | --- |
| `sweep.ts runUpload` (`:592`) | `video` | **yes**: the YouTube upload | a seekable file: `youtube.ts upload` does `stat` and `fh.read(buf, 0, len, offset)` per chunk, and a resumed session probes and re-reads from an offset |
| `sweep.ts runUpload` (`:742`) | `captionsVtt` | **yes**: the captions step | a file path (`insertCaption(token, id, path, 'en')`) |
| `sweep.ts runUpload` (`:641`, `:723`) | `description`, `thumb` | no: a library render has neither key (the description comes from `libraryDescription`) | nothing |
| `sweep.ts runDestination` (`:968`) and the Reels check/copy in its catch (`:1189`, `:1229`) | `video` | **no**: a library post has only a YouTube share, so it never reaches the destination sweep (Instagram, TikTok, X, ...) | nothing |
| `media-url.ts videoMediaRoutes` (`:91`) | `video` | **no**: the handler refuses `r.library` before it looks at the file (`:80-88`), and only TikTok asks for the URL | nothing |
| `thumbnail.ts crossPostThumbnail` (`:104`) | `thumb` | **no**: it returns `undefined` unless `thumbnailSourceOf(artifacts) === 'generated'`; a library render has no `thumb`, so the cross-post uses the stock cover | nothing |
| `reelsCopyOf` (`video-posts.ts:94`), `cleanupReelsCopies` (`sweep.ts:1414`), `GET .../reels-copy.mp4` (`video-platform.ts:331`) | `copy` | never a marker: the key holds a path relative to `AOM_VIDEO_DIR` | nothing |
| `GET /api/platform/video/posts/:id/files/:name` (`video-platform.ts:311`) | any | runs in the **app**, which has no help videos in production (the review page plays a library video from `/videos/<slug>.mp4` through the media proxy, `docs/BLOG-API.md:746`) | unchanged |
| `cleanupVideos` purge (`sweep.ts:1727`) | all | skips `lib:` values on purpose | unchanged |

So only two calls need the file from the media service, both in `runUpload`: the MP4 for the upload and the VTT for the
captions step. Every other consumer either never sees a library render, refuses it on purpose, or runs in the app.
The Reels copy, the cross-post thumbnail and the signed media URL "keep working" for a `lib:<slug>` post because none of
them touches the file. The tests pin that behaviour (see the AC table).

One more thing I found: if a library file *did* reach the Instagram branch, the Reels copy would be written next to the
source (`join(dirname(ig.file), REELS_COPY_NAME)`, `sweep.ts:1229`), which is `/opt/media-videos` (or a temp folder), and
`relative(videoDir, copyFile)` would leave `AOM_VIDEO_DIR`. That code is unreachable for library posts today and this
change does not make it reachable, so it is left alone (also to keep clear of the sibling Reels-retry change in
`runDestination`). If library Shorts ever exist, the copy must go under `join(videoDir, renderDir(post.id, render.revision))`.

### The render role is not affected

The render half cuts clips from the help videos (`clips.ts loadClipCatalog`, `ClipResolver`) and still needs the local
folder. `AOM_MEDIA_URL` only changes how the **publish** half resolves a `lib:` artifact. The core `video-worker` image
keeps `/opt/media-videos` (it renders). Only the cloud publisher (role `publish`) can drop it, and that happens in
the follow-up image change in the cloud repository.

The publish worker also uses `libraryCatalog()` to repair a library post whose render row was lost
(`sweep.ts:207-215`). Without a media folder it falls back to the manifest bundled with the server
(`dist/video-library.json`), so the repair keeps working as long as the server bundle ships that file (it does today: the
app image relies on it). The cloud image change should check that.

## Options

**Stream versus download.** Streaming straight from HTTP into the YouTube upload would mean rewriting
`youtube.ts upload` (it reads by offset, and a resumed session restarts at whatever offset YouTube reports) and
`insertCaption`. A temporary file keeps both unchanged, and a later consumer that needs seeking (ffmpeg) would also get a
real file. **Decision: download to a temporary file.**

**Temporary file per use versus a bounded cache.**

| | Temp file per use (recommended) | Bounded cache |
| --- | --- | --- |
| Disk | one MP4 (largest help video, tens of MB) plus one VTT while an upload runs | up to the cap, kept on disk |
| Staleness | none: every attempt reads what the media service has now | a new recording under the same slug needs invalidation (ETag or manifest sha256) |
| Cost | one internal download per upload attempt (a few seconds on the compose network); uploads are a few per week | saves those seconds |
| Code | about 60 lines plus a stale sweep | eviction, locking, validation: several times more |

Uploads are rare and the network is local, so a cache saves nothing worth its code. **Decision: a temporary file per
use, removed in a `finally`, plus a sweep of leftovers after a crash.**

**Where the temporary file lives.** `os.tmpdir()` is in the container's writable layer, has no size planning, and is not
swept. `AOM_VIDEO_DIR` (`/data/video`) is the worker's volume, already sized for renders, and the worker already sweeps
temp files there (`cleanupPushTemps`). **Decision: `join(ctx.config.videoDir, '.library-tmp')`.** The app mounts that
volume read-only and never lists that folder. `cleanupPushTemps` walks `<root>/<post>/<rev>` folders. `.library-tmp`
holds only files, so it finds nothing there.

**Precedence when both exist.** Requirement 1 says "instead of": when `AOM_MEDIA_URL` is set the publish worker uses the
media service even if a local folder exists. Unset means exactly today's code path. This keeps the rule simple to
explain and test. Existing installs are not affected because neither compose file sets `AOM_MEDIA_URL` on the
`video-worker` today (only on `app`).

## Design

### `apps/server/src/video/library.ts` (the only place that knows about the media service)

```ts
export class LibraryFetchError extends Error {
  constructor(
    readonly slug: string,
    readonly file: string,            // '<slug>.mp4' or '<slug>.vtt'
    readonly kind: 'missing' | 'unreachable',
    message: string,
  ) { super(message); this.name = 'LibraryFetchError'; }
}

/** The slug of a `lib:<slug>` marker, or null (not a marker, or not a safe slug). Shared with libraryFile. */
export function librarySlug(marker: unknown): string | null;

/** <base>/videos/<slug>.<ext>, keeping a path prefix of the base. */
export function libraryMediaUrl(base: string, slug: string, ext: 'mp4' | 'vtt'): string {
  const b = new URL(base);
  b.pathname = `${b.pathname.replace(/\/$/, '')}/videos/${slug}.${ext}`;
  b.search = ''; b.hash = '';
  return b.toString();
}

export interface OpenedLibraryFile { path: string; release(): Promise<void> }

/**
 * The file of a `lib:<slug>` marker for the PUBLISH worker. AOM_MEDIA_URL unset: the local media folder exactly as
 * libraryFile (release is a no-op), or null. Set: downloaded from the media service into <videoDir>/.library-tmp, and
 * release() removes it. Throws LibraryFetchError (missing: 404; unreachable: anything else). Null for a non-marker or a
 * bad slug, as today.
 */
export async function openLibraryFile(
  ctx: Pick<Ctx, 'config' | 'log'>, marker: unknown, ext: 'mp4' | 'vtt',
  opts?: { fetch?: typeof fetch; headersTimeoutMs?: number; idleTimeoutMs?: number },
): Promise<OpenedLibraryFile | null>;

/** Removes leftovers in <videoDir>/.library-tmp older than `maxAgeMs` (a worker that died mid-download). */
export async function cleanupLibraryTemps(ctx: Ctx, maxAgeMs = 6 * 3600_000): Promise<number>;
```

Rules for the download:

- `mkdir(join(videoDir, '.library-tmp'), { recursive: true })`. File name `${slug}-${randomUUID()}.${ext}.part` while it
  downloads, then `rename` to `${slug}-${uuid}.${ext}` once it is complete (a `.part` file is never handed out). Unique
  names, so concurrent attempts never collide.
- `fetch(url, { signal, headers: { accept: '*/*', 'accept-encoding': 'identity' } })`. A 10 s timeout covers connect
  and headers (abort controller, cleared once headers arrive). The body goes through
  `pipeline(Readable.fromWeb(res.body), idleWatchdog(60 s), createWriteStream(part))`, where the watchdog aborts when
  no chunk arrives for 60 s.
- Status mapping. `404`: `LibraryFetchError('missing', ...)`. Any other non-2xx status, a network error (ECONNREFUSED,
  ENOTFOUND, reset), a timeout, or a body shorter than `content-length` when that header is present:
  `LibraryFetchError('unreachable', ...)` with the cause.
- On any failure, `rm(part, { force: true })` before the error is thrown.
- Messages (user-facing, they end up in `social_shares.error` and the Desk alert):
  - missing: `the media service has no help video "<slug>" (<slug>.mp4 answered 404 at AOM_MEDIA_URL)`
  - unreachable: `the media service (AOM_MEDIA_URL) could not provide the help video "<slug>" (<slug>.mp4): <cause>`
  Do not put the full URL in the message (the slug and the variable name are enough). Log the URL at warn level.
- Refactor `libraryFile` to use `librarySlug`; its behaviour and signature stay the same. `artifactPath` stays
  synchronous and local-only, so the DTOs, routes and `reelsCopyOf` are untouched.

### `apps/server/src/video/sweep.ts` (`runUpload` only)

1. **Video.** Replace `const file = artifactPath(ctx, artifacts, 'video');` inside `if (!detail.videoId)` with a small
   local helper that keeps non-library posts on exactly today's line:

   ```ts
   /** The file of an artifact for this attempt: a library video through openLibraryFile, anything else as before. */
   async function artifactFile(ctx: Ctx, artifacts: Record<string, unknown>, key: string): Promise<OpenedLibraryFile | null> {
     const v = artifacts[key];
     if (typeof v === 'string' && v.startsWith(LIBRARY_MARKER))
       return openLibraryFile(ctx, v, key === 'captionsVtt' ? 'vtt' : 'mp4');
     const p = artifactPath(ctx, artifacts, key);
     return p ? { path: p, release: async () => {} } : null;
   }
   ```

   Then `const src = await artifactFile(ctx, artifacts, 'video'); const file = src?.path ?? null;` and wrap the rest of
   the `if (!detail.videoId) { ... }` block in `try { ... } finally { await src?.release(); }`. The existing
   `!file || !existsSync(file)` wait-for-file branch stays as it is (with no media URL a missing local file behaves as
   today). The `return`s inside the block (waiting, "no longer scheduled") go through the `finally` too.
2. **Captions.** Before the `captions` step, `const cap = await artifactFile(ctx, artifacts, 'captionsVtt')` and release
   it in a `finally` right after the step. Map the outcomes inside the step so the existing step machinery does the rest:
   - `missing` (no VTT on the media service although the render lists one): skip the step with a warning
     (`steps.captions = 'skipped'`, `warn('captions: <message>')`). Locally a missing VTT is silently skipped today
     (`vtt && existsSync(vtt)`), so the video is not failed for missing captions.
   - `unreachable`: throw. `step()` rethrows non-forbidden errors, the catch below marks the share `pending` with backoff,
     and the next attempt skips the finished upload (`detail.videoId` is set) and only redoes captions and playlist.
3. **Error classes.** In the catch at `sweep.ts:781`, extend the kind mapping:
   ```ts
   const kind = err instanceof YouTubeError ? err.kind
     : err instanceof LibraryFetchError ? (err.kind === 'missing' ? 'final' : 'retry')
     : 'retry';
   ```
   - 404 is `final`: the share fails with the slug in the message, `SocialShareFailed` and the alert fire as for any
     final upload error, and the owner's Retry tries again (useful if the media image was simply behind the app).
   - unreachable is `retry`: `SHARE_BACKOFF_MS` (1, 5, 30, 120 min), then final after the last attempt, exactly like
     other transient upload errors. The message names the slug and the media service on every attempt.
4. **Leftovers.** Call `cleanupLibraryTemps(ctx)` from `cleanupVideos` next to `cleanupPushTemps(ctx)`. Removing files
   older than 6 hours is safe: an upload holds its temp file for minutes, and the 6-hour post window is the outer bound.

No change to `runDestination`, `cleanupReelsCopies`, `defaultReelsCopy`, `media-url.ts`, `thumbnail.ts`,
`video-platform.ts` or `video-posts.ts` (the sibling Reels-retry change edits `retryShare`/`reelsCopyOf` and the
`runDestination` catch). The only shared file is `sweep.ts`: this change edits `runUpload` and `cleanupVideos`, and the
sibling edits `runDestination`, so the two diffs do not overlap.

### Integrity and resumed uploads

A resumed YouTube session (`detail.sessionUri`) re-downloads the file and continues from YouTube's offset. That is
correct as long as the media service serves the same bytes, which holds unless the media image was replaced with a new
recording of that slug between two attempts (rare; the image changes only when `media/videos` changes). A
`content-length` check catches truncation. A sha256 check against `/videos/manifest.json` is possible later but is not
required here. Optional and cheap: keep `detail.sourceBytes` with the session and drop the session (start a new upload)
if a re-download has a different size. I recommend it, but it is not needed for the acceptance criteria.

### Docs

- `docs/VIDEO-RENDERER.md`, section "Worker roles": add a short "Help videos on the publish worker" paragraph and a
  small table row for `AOM_MEDIA_URL` (publish role): unset means `lib:<slug>` comes from `AOM_MEDIA_VIDEOS_DIR`
  (`/opt/media-videos` in the image), as before; set (for example `http://media:80`) means the publish worker downloads
  `<slug>.mp4` and `<slug>.vtt` from `<AOM_MEDIA_URL>/videos/` into `AOM_VIDEO_DIR/.library-tmp` for each upload and
  deletes them afterwards. A 404 fails the upload naming the slug; an unreachable media service is retried with the
  usual backoff. The render role still needs the local help videos (clips). Also fix line 78 so it says
  `AOM_MEDIA_VIDEOS_DIR` is the folder for clips and for library posts when `AOM_MEDIA_URL` is unset.
- `docs/SELF-HOSTING.md`, "YouTube videos (the `video` profile)" (~line 534): one paragraph saying that a worker running
  `AOM_VIDEO_ROLE=publish` can set `AOM_MEDIA_URL=http://media:80` and then needs no help videos of its own. The
  default compose leaves it unset (the worker renders too).
- `docs/BLOG-API.md` ~742-746: the library paragraph says the worker resolves the marker "in its own media folder
  (`AOM_MEDIA_VIDEOS_DIR`)". Add "or, with `AOM_MEDIA_URL` set, from the media service".
- Do not change `docker-compose.prod.yml` or the `Dockerfile` in this repository.

### Tests (`apps/server/test/video-youtube.test.ts`, the existing "library: the app has no MP4s" describe or a sibling)

Stub media service: `http.createServer` on `127.0.0.1:0` serving `/videos/agents.mp4` (known bytes, with
`content-length`) and `/videos/agents.vtt`, 404 for anything else, and counting requests. Point the worker at it with
`(t.app.ctx.config as { mediaUrl?: string }).mediaUrl = stubUrl` (the pattern of `secret-key.test.ts:39`) and restore it
in `afterEach`. Set `AOM_MEDIA_VIDEOS_DIR` to a folder that does not exist. For "unreachable", use `http://127.0.0.1:1`
(as `media-proxy.test.ts:68`). To prove the bytes came from the stub, extend the file-local `FakeYouTube.upload` and
`insertCaption` to read the file at call time (`readFileSync(spec.filePath, 'utf8')` into `uploadBodies`,
`captionBodies`). The file is deleted afterwards, so it has to be read during the call.

1. Fetch: import, approve, `tick()`. The upload is `sent`, `uploadBodies[0]` equals the stub's MP4, `captionBodies[0]`
   is the stub's VTT, the stub saw `GET /videos/agents.mp4` and `GET /videos/agents.vtt`, and
   `<videoDir>/.library-tmp` is empty afterwards.
2. Unset fallback: the existing test `lists and imports from the manifest... resolves it in its own folder` stays green
   unchanged (mediaUrl unset, `filePath === join(workerDir, 'agents.mp4')`), and the stub saw no request.
3. 404: the stub answers 404 for the mp4. The share is `failed`, the error contains `agents` and `media service`,
   `SocialShareFailed` has `final: true`, and nothing is left in `.library-tmp`.
4. Unreachable: `mediaUrl = 'http://127.0.0.1:1'`. The share is `pending` with `next_attempt_at` set (attempts 1), the
   error names `agents` and the media service, and nothing is left in `.library-tmp`.
5. Captions: the stub serves the mp4 but 404s the vtt. The upload is `sent`, `steps.captions === 'skipped'`, there is a
   warning, and no caption call.
6. Cleanup on failure mid-body: the stub sends half the `content-length` and destroys the socket. The share is retried,
   and no `.part` file or final file is left.
7. `cleanupLibraryTemps`: an old file is removed and a fresh one is kept.
8. Non-library consumers for a library post with mediaUrl set (stub counts zero requests): `crossPostThumbnail` returns
   `undefined`. Scheduling the library post with an Instagram destination is refused (`long videos go to YouTube
   only`). `GET /api/public/video-media/<libraryRenderId>/...` with a valid signature answers 404 (`r.library`). Use the
   existing helpers in that file for signing (`signedMediaUrl`).
9. Unit test (new small file `apps/server/test/video-library-fetch.test.ts`, no DB): `libraryMediaUrl` keeps a base
   path prefix and drops a query string, and `librarySlug` refuses `lib:../x`, `lib:` and `lib:A`.
10. Rendered posts: the existing upload, destination, Reels and thumbnail suites stay green with no change (they never
    see a marker).

Run only these unit/integration files with a hang limit. No E2E spec is affected.

## Acceptance criteria → design

| Criterion | Where it is met |
| --- | --- |
| AOM_MEDIA_URL set, no local folder: a library post uploads with the MP4 and VTT from the media service | `openLibraryFile` + `runUpload` video and captions; test 1 |
| AOM_MEDIA_URL unset: resolved from /opt/media-videos as before | `openLibraryFile` falls through to `libraryFile`; `artifactPath` unchanged; test 2 |
| Reels copy, cross-post thumbnail and signed media URL work for a `lib:<slug>` post from the media service | none of them touches a library file (table above): no Instagram/TikTok share exists for a library post, the media route refuses library renders, and the thumbnail falls back to the stock cover. They behave the same with or without `AOM_MEDIA_URL`, and no fetch is made; test 8 |
| 404 names the slug and the media service; unreachable is retryable | `LibraryFetchError` messages; `missing` maps to `final`, `unreachable` to `retry`; tests 3 and 4 |
| No temp file left after success or failure | `release()` in `finally`, `.part` removed on error, `cleanupLibraryTemps` for crashes; tests 1, 3, 4, 6, 7 |
| Rendered posts unaffected | `artifactFile` takes the old `artifactPath` line for anything that is not a marker; no other consumer changes; test 10 |
| New tests: fetch, unset fallback, 404, unreachable | tests 1 to 4 (plus 5 to 9) |

## Risks

- **Media image behind the app**: a help video imported from the app's manifest that the media image does not have yet
  gets a 404 and a final failure that names it. The owner retries after the media image is updated. That is acceptable
  and clearer than today's "the video file was not found".
- **Precedence on an `all` worker**: if someone sets `AOM_MEDIA_URL` on a worker that also has the folder, publishing
  uses the media service. This is documented, and the default compose files do not set it.
- **Merge with the sibling Reels-retry change**: both edit `sweep.ts`, in different functions (`runUpload` and
  `cleanupVideos` here, `runDestination` there). Merge them one after the other. Expect at most an import-line
  conflict.

## Release order

1. This change (GuildwiseHQ) ships in a core release.
2. The cloud publisher image change (drop `/opt/media-videos`, about 157 MB, and set `AOM_MEDIA_URL=http://media:80` on
   the publish worker) follows only after the cloud repository pins a core version that contains this change. It should
   also confirm that `dist/video-library.json` is in the publisher image (needed for the render-row repair) and keep
   `AOM_MEDIA_VIDEOS_DIR` unset or pointing at an absent folder.
