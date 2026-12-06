# GWP-111: Instagram Reels fallback (one strict transcode, then a Desk item for a manual post)

## Question

When a chunked Instagram upload (GWP-110) is still refused with `ProcessingFailedError`, how should the publisher:
make one strict Reels copy with its own CPU ffmpeg, send only Instagram that copy, record which file Instagram got, and,
if the copy is refused too, hand the owner a Desk item with a download for a manual post? Also: where does the copy
live so the download can reach it, and when is it removed?

Code read: the GuildwiseHQ `core` submodule of Guildwise-Cloud at release 1.10.0 (2026-11-29). The read-only checkout
listed for this card was not on disk. The Instagram upload code has not changed since 2026-10-29, so the line numbers
below match the working branch closely. The builder should re-check them after GWP-110 lands.

## Findings

1. **The trigger already exists.** `instagramError` (`apps/server/src/video/destinations.ts:302`) maps
   `debug_info.type === 'ProcessingFailedError'` to `DestinationError('file', …, 'ig_processing_failed')`. Only
   Instagram produces kind `file`. Auth (`auth`), rate limits and 5xx (`retry`), container `ERROR`/`EXPIRED` and other
   refusals (`final`) are all other kinds. So the fallback predicate is simply `err.kind === 'file'`.
2. **The failure handling lives in the sweep, not in the client.** `runDestination` (`apps/server/src/video/sweep.ts:792`)
   handles `kind === 'file' && ig` at `sweep.ts:1020`. Today it runs the Reels check and then does one of three things:
   - fails `needs_rerender` (the check found failed rules);
   - fails `check_failed` (the check could not run);
   - when the file passes every rule (`rejected_compliant`), sends **the same bytes once more** after 5 minutes
     (`FILE_RETRY_MS`), then fails for good.

   The refused shares of 2026-12-05/06 took that last route ("twice each"). Sending identical bytes again is pointless.
   **The fallback replaces this "one more attempt with the same file" step.**
3. **Pre-send guard and retry gate.** `sweep.ts:910` never sends a file again once its artifact was refused, and
   `retryShare` (`apps/server/src/commands/video-posts.ts:1450`) answers 409 `needs_rerender` for the same artifact.
   Share e7b8b8be already carries `fileRejection {kind:'rejected_compliant', rejections:2}`, so **both block the prod
   acceptance retry** unless they change (see the design, section 6).
4. **The publisher's ffmpeg is a minimal build** (Guildwise-Cloud `Dockerfile`, stage `ffmpeg-cpu`, decision GWP-7):
   - encoders: `libx264`, `aac`;
   - decoders: h264, hevc, aac;
   - demuxer `mov`, muxer `mp4`, protocol `file`;
   - filters: **only** `null, anull, testsrc2, sine, format, aformat, aresample, scale`;
   - no ffprobe, no `null` muxer, no `fps`, `apad`, `atrim`, `trim`, `setparams`, `amix` or `concat`.

   What that means for each requirement:
   - **CFR 30:** possible without the `fps` filter. In ffmpeg ≥ 6 the output `-r 30 -fps_mode cfr` frame sync is done in
     fftools, not by libavfilter.
   - **bt709 tags:** encoder options (`-color_primaries/-color_trc/-colorspace`) written into the x264 VUI. No filter.
   - **Trim audio to the video length:** `-t <video seconds>`. No filter.
   - **Pad audio:** not possible at the end of the track. `aresample=async=1:first_pts=0` fills gaps at the start and
     in the middle only. Renders already mux audio to the full length (`encodeArgs … -t seconds`), so a short tail is a
     few ms at most. The design measures the gap and records it as a warning. It does not change the image, as the card
     requires. **Report this limit on the card.**
   - **Measuring stream lengths:** without ffprobe or the `null` muxer they cannot come from ffmpeg. They can be read
     from the MP4 headers in TypeScript (`mp4-duration.ts` already walks `moov`/`mdhd`).
5. **`runFfmpeg` is synchronous** (`packages/video/src/ffmpeg.ts:161`, `execFileSync`). A 50 s 1080×1920 libx264
   encode takes about 1–2 minutes on the VPS. For that whole time the publisher process would be blocked, including the
   push endpoint it serves on :4610 and its heartbeats. The transcode needs an async runner.
6. **Storage.** Prod compose mounts the `video` volume read-write in the video worker (publisher) and **read-only** in
   the app (`/data/video:ro`). So:
   - a copy the worker writes under `AOM_VIDEO_DIR/<postId>/<revision>/` can be served by the app (existing pattern:
     `GET /api/platform/video/posts/:id/files/:name`, super admin, `sendRangedFile`);
   - only the **worker** can delete the copy, so cleanup must run in the publish tick.
7. **Desk.** `desk_items.org_id` is NOT NULL and video posts are platform-scoped (`adminScope`, orgId null). The existing
   way to raise a platform-level notice is `notifyPlatformDesk` (`apps/server/src/platform-team/desk.ts`). It writes to
   the platform org's Desk, coalesced per `subjectKey`, and returns `null` when no platform team is designated ("super
   admins have no desk"). The video alerts today are mails (`alertOnce`, `alertVideoOnce`).
8. **Share data.** Share progress and verdicts live in `social_shares.detail` (jsonb): `dest`, `fileRejection`,
   `rerender`, `retryAt`. The DTO maps them in `video-posts.ts:431`. New fields can live there too, with no migration.

## Options compared

| Topic | Option | Verdict |
|---|---|---|
| Where the fallback runs | (a) inside `postToInstagram` (destinations.ts) | No. The client would need ffmpeg, files and the DB; tests of the client would need ffmpeg. |
| | (b) in `runDestination`'s `kind==='file'` branch (sweep.ts), transcode injected via `SweepDeps` like `reelsCheck` | **Yes.** It keeps the destination client a pure HTTP client, other networks are untouched by construction, and it mocks the same way the existing tests do. |
| Retrying with the copy | (a) inline, in the same `catch` | No. It would double the posting time in one call, and the processing poll can return `{done:false}` anyway. |
| | (b) persist the copy, set the share `pending` with `next_attempt_at = now`, drop `detail.dest` | **Yes.** It uses the existing resumable state machine. The same tick picks it up again (`postNextDestination` loops up to 5 times). |
| Rate control | two-pass | No. Twice the CPU time, and it needs a writable passlog. |
| | single-pass ABR at 90 % of the budget, then a size check and **at most one** re-encode at a scaled bitrate | **Yes.** This is what the card asks for. |
| Colour | convert 601→709 with `scale` | No. Renders are untagged and players already show them as bt709, so converting would visibly shift colours compared with the other networks. |
| | **tag only** (bt709 primaries/transfer/matrix, tv range) | **Yes.** Matches the card ("colour tags"). |
| Copy location | tmp dir | No. The app cannot read it, and it is lost on restart. |
| | **`<videoDir>/<postId>/<revision>/instagram-reels.mp4`** (written as `.push-igcopy-<uuid>.tmp`, then renamed) | **Yes.** The app can read it, and a crash leaves a `.push-*.tmp` that the existing `cleanupPushTemps` removes after an hour. |
| Desk item | org Desk of some customer org | Impossible (no org). |
| | **platform Desk via `notifyPlatformDesk`**, falling back to `alertVideoOnce` mail when no platform team is designated | **Yes.** |
| Download | signed public URL in the Desk item | No. It expires (max 2 h). |
| | **super-admin route** `GET /api/platform/video/posts/:id/shares/instagram/reels-copy.mp4`, linked from the Desk item and the share row | **Yes.** |

## Recommendation and design

### 1. `packages/video`: the strict Reels copy (new `src/reels-copy.ts`, exported from `index.ts`)

```ts
export const REELS_COPY = {
  maxBytes: 11_000_000,      // "under 11 MB" (decimal: stricter than MiB; the largest accepted file was 11.1 MB)
  budget: 0.9,               // aim at 9.9 MB so single-pass ABR overshoot stays under the limit
  overhead: 0.02,            // MP4 container overhead
  audioKbps: 128, sampleRate: 48_000, channels: 2,
  fps: 30, gopFrames: 60,    // closed GOP of 2 s
  profile: 'high', level: '4.0',
  minVideoKbps: 300, maxVideoKbps: 8_000,
  box: { w: 1080, h: 1920 }, // L4.0 fits 1080x1920@30 (8160 MBs x 30 = 244 800 <= 245 760); scale down only if larger
  encodeTimeoutMs: 8 * 60_000,
} as const;

/** Pure: the video kbps so that (video + audio) * duration * (1 + overhead) <= maxBytes * budget. */
export function reelsCopyVideoKbps(durationS: number, c = REELS_COPY): number {
  const totalBps = (c.maxBytes * c.budget * 8) / Math.max(durationS, 1) / (1 + c.overhead);
  return Math.max(c.minVideoKbps, Math.min(c.maxVideoKbps, Math.floor(totalBps / 1000 - c.audioKbps)));
}
// 51.4 s -> ~1382 kbps; 49.8 s -> ~1431 kbps

/** Pure: the ffmpeg output arguments (runFfmpegAsync adds -hide_banner -loglevel error -y). */
export function reelsCopyArgs(o: {
  src: string; dest: string; videoKbps: number; durationS: number;
  width: number | null; height: number | null; threads?: number;
}): string[]
```

Arguments, in order (the unit test asserts each group):

```
-i <src> -map 0:v:0 -map 0:a:0?
-c:v libx264 -profile:v high -level:v 4.0 -pix_fmt yuv420p -preset medium
-b:v <k>k -maxrate <1.5k>k -bufsize <2k>k
-r 30 -fps_mode cfr
-g 60 -keyint_min 60 -sc_threshold 0 -bf 0 -flags +cgop
-threads <n> -x264-params threads=<n>:keyint=60:min-keyint=60:scenecut=0:bframes=0:open-gop=0
-color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv
[-vf scale=<w>:<h>:flags=lanczos,format=yuv420p]   only when the source is larger than the 1080x1920 box
                                                   (or 1920x1080 for landscape)
-c:a aac -profile:a aac_low -b:a 128k -ar 48000 -ac 2 -af aresample=async=1:first_pts=0
-t <durationS.toFixed(3)>
-movflags +faststart -use_editlist 0   (MP4_MUX_ARGS)
-f mp4 <dest>
```

Traps:
- **Build one `-x264-params` string.** A second `-x264-params` (for example from `x264ThreadArgs`) replaces the first,
  and the GOP settings would be lost.
- `-f mp4` is required because the temp name ends in `.tmp`.
- Use only the filters listed in finding 4. Do not add `fps`, `apad`, `setparams` or `trim`: the publisher build would
  fail with "No such filter".

```ts
export async function runFfmpegAsync(args: string[], o: { bin?: string; timeoutMs?: number; cwd?: string } = {}): Promise<void>
// in ffmpeg.ts: execFile (promisified) with timeout + maxBuffer, same "ffmpeg failed: <stderr tail>" error as runFfmpeg

export interface ReelsCopyResult {
  file: string; bytes: number; durationS: number; videoKbps: number; passes: 1 | 2;
  sizeOk: boolean;                    // bytes < maxBytes
  audioVideoDeltaS: number | null;    // |audio - video| from the mdhd headers
  warnings: string[];                 // "still 11.4 MB after 2 encodes", "audio 0.12 s shorter than video"
  check: ReelsCheck;                  // checkReelsFile on the copy
}
export async function makeReelsCopy(src: string, dest: string, o?: { bin?: string; run?: typeof runFfmpegAsync }): Promise<ReelsCopyResult>
```

What `makeReelsCopy` does, in order:
1. Probe the source: `ffmpegInfo` + `parseStreamInfo` for duration, width and height. Export `ffmpegInfo` from
   reels.ts or add a small `probeStreams`.
2. Encode to `<dir>/.push-igcopy-<uuid>.tmp`.
3. Stat the result. If `bytes >= maxBytes`, encode **once more** at `floor(k * maxBytes * budget / bytes)` (not below
   the floor). If it is still too big, set `sizeOk=false` and add a warning. The copy is still sent: the size is only a
   hypothesis.
4. Rename the temp file to `dest`.
5. Read the track lengths (new `mp4TrackDurations(file)` in `mp4-duration.ts`, reusing its bounded walker plus the
   `hdlr` type) and run `checkReelsFile(dest)`.
6. Throw on ffmpeg failure or timeout, removing the temp file.

### 2. `apps/server/src/video/sweep.ts`: trigger, retry, outcome

- `SweepDeps.reelsCopy?: (src: string, dest: string) => Promise<ReelsCopyResult>`. Default: lazy
  `import('@aom/video').makeReelsCopy`, the same pattern as `defaultReelsCheck`.
- New record in `social_shares.detail.igFallback`. Add a reader `readIgFallback` in `file-rejection.ts` next to
  `readFileRejection`:

```ts
interface IgFallback {
  artifact: ArtifactFingerprint;           // the original it was made from
  file: string | null;                     // relative to AOM_VIDEO_DIR; null once removed
  status: 'made' | 'accepted' | 'refused' | 'transcode_failed';
  at: string; bytes: number | null; videoKbps: number | null; passes: number; sizeOk: boolean;
  audioVideoDeltaS: number | null; warnings: string[]; check: ReelsCheck | null;
  original: { error: string; diagnosis: unknown | null };   // GWP-110 diagnosis of the refused original
  copy?: { error: string; diagnosis: unknown | null };      // GWP-110 diagnosis of the refused copy
  deskItemId?: string; removedAt?: string;
}
```

- **Pre-send (Instagram)**, replacing `sweep.ts:902-944`:
  - `fb` exists for the same artifact with `status==='made'` → send the copy: `payload.filePath` = the resolved copy
    path (resolved under `videoDir`, the same guard as `artifactPath`), `payload.bytes` = its size. If the copy is
    missing, fail with "the Instagram Reels copy is gone; retry".
  - Otherwise, a `rej` exists for the same artifact:
    - `fb` exists with status `refused`, or `rej.kind !== 'rejected_compliant'` → fail as today (never sent again);
    - otherwise (a `rejected_compliant` record from before this change and no fallback yet: e7b8b8be after the owner's
      retry) → **send the original** through GWP-110's chunked upload.
  - A new artifact after a rejection: the pre-flight check as today.
- **Catch, `kind==='file' && ig`**, replacing `sweep.ts:1020-1089`:
  - **The copy was sent** (`fb?.status==='made'` and same artifact) → set `fb.status='refused'`, fill `fb.copy` from
    the error and diagnosis, then `fail(msg, true, rej)`. `msg` is:
    "Instagram refused the original and the Reels copy: original: <e1>; copy: <e2>", cut to 480. Then
    `raiseManualPostItem` (section 4).
  - **The original was sent**: same-artifact second refusal as today. Otherwise run `reelsCheck`:
    - `null` → `check_failed` (unchanged);
    - `!passed` → `needs_rerender` (unchanged);
    - **passed** → emit `VideoFileChecked` with the new outcome `'reels_copy'`, `beatHeartbeat`, then
      `deps.reelsCopy(file, <videoDir>/<renderDir>/instagram-reels.mp4)`:
      - **it throws**, or `!result.check.passed` → `fb.status='transcode_failed'`,
        `fail("Instagram refused the file and the Reels copy could not be made: <reason>", true, rec)`. No Desk item:
        there is no new file to offer, and the original is already downloadable on the post page.
      - **it succeeds** → `fb.status='made'`. Save it together with `fileRejection {kind:'rejected_compliant', rejections:1}`,
        drop `detail.dest` (a new container), and set `status='pending', next_attempt_at=now`. Respect the deadline the
        same way the existing `FILE_RETRY_MS` branch does.
- **Success with the copy** → set `fb.status='accepted'`, `rm` the copy, `file=null`, `removedAt`. Add an optional
  `file: 'original' | 'reels_copy'` to the `SocialShareSucceeded` payload and log it.
- Other networks never read `igFallback`. Their `payload.filePath` stays `artifactPath(render, 'video')`.
- **`cleanupReelsCopies(ctx)`**, called in every publish tick after the destination loop. It is cheap: Instagram
  shares where `detail->'igFallback'->>'file' IS NOT NULL`. It removes the file and sets `file=null` when any of these
  holds:
  - the share is `sent`;
  - the Desk item is no longer `open` (`deskItemId`);
  - the artifact is not the post's current render (re-rendered or superseded), or that render is purged;
  - the post is not approved;
  - `fb.at` is older than 14 days.

  It never removes a copy whose `status` is `made` while the share is `pending` or `posting`.

### 3. Retry gate: `retryShare` (`video-posts.ts:1450`)

For an Instagram share whose `rej` is for the same artifact:
- **allow** the retry when `rej.kind==='rejected_compliant'` and either there is no `fb` for that artifact (this is the
  e7b8b8be case) or `fb.status==='transcode_failed'`. In the second case the retry SQL also drops `igFallback`, so the
  new attempt may make the copy again: one transcode per share attempt.
- **409 `needs_rerender`** otherwise. When `fb.status==='refused'` the message is: "Instagram refused this video and its
  Reels copy: post it by hand from the Desk item, or Render again and retry".

### 4. Desk item and download

- `raiseManualPostItem(ctx, post, fb)` in sweep.ts (or a small `video/manual-post.ts`) calls
  `notifyPlatformDesk(ctx, { … })` with:
  - `subjectKey: 'video-ig-manual:<postId>'`, `kind: 'alert'`, `subkind: 'video_manual_post'`;
  - `title`: `Instagram refused "<title>": post it by hand`;
  - `body`: both errors, the size and bitrate of the copy, and the steps (download, post in the Instagram app, resolve
    this item);
  - `data: { postId, network: 'instagram', title, downloadPath, postPath, originalError, copyError, bytes }`.

  Store the returned `deskItemId` in `fb`.
- When it returns `null` (no platform team designated), send
  `alertVideoOnce(ctx, 'ig-manual:<postId>:<renderId>', heading, reason-with-link)`. `fail(…, alert=true)` still sends
  the channel alert mail as today.
- Route (`routes/video-platform.ts`, super admin):
  `GET /api/platform/video/posts/:id/shares/instagram/reels-copy.mp4`. It reads the share's `fb.file`, resolves it under
  `videoDir` (refusing absolute paths and `..`), returns 404 when the file has been removed, and serves it with
  `sendRangedFile` plus `content-disposition: attachment; filename="<ref>-instagram.mp4"`.
- Web, Desk page (`apps/web/src/pages/Desk.tsx`): for `item.subkind === 'video_manual_post'`, show a small block with
  "Download the Reels copy" (`data.downloadPath`) and "Open the video post" (`data.postPath`). Resolving uses the
  standard alert actions.
- Never put the token anywhere. Errors come from `DestinationError.message` (GWP-110 redacts the diagnosis), and ffmpeg
  errors contain paths only.

### 5. Shared model and UI (`packages/shared/src/video/post.ts`, web)

```ts
export const VideoReelsCopySchema = z.object({
  status: z.enum(['made', 'accepted', 'refused', 'transcode_failed']),
  bytes: z.number().int().nullable(), videoKbps: z.number().int().nullable(),
  sizeOk: z.boolean(), passes: z.number().int(), downloadable: z.boolean(),
  originalError: z.string().nullable(), copyError: z.string().nullable(), warnings: z.array(z.string()),
});
// VideoShareSchema: reelsCopy: VideoReelsCopySchema.nullish()   (nullish like fileRejection: older clients stay valid)
```

- DTO (`video-posts.ts:431`): set `reelsCopy` from `readIgFallback(s.detail)` for Instagram, otherwise null.
  `downloadable` = the file is still there.
- `VideoFileChecked.outcome` (`packages/shared/src/events/video.ts:106`): add `'reels_copy'`. Keep
  `'one_more_attempt'` so old events stay valid.
- Web share row / `RerenderNotice.tsx`:
  - `accepted` → "Instagram got the Reels copy (9.6 MB, 1.38 Mbit/s)";
  - `made` → "Sending a Reels copy to Instagram";
  - `refused` → the notice shows both errors and a "Download the Reels copy" link, and keeps "Render again and retry".
    `needsRerender()` stays true for it.

### 6. Prod check

Retry share e7b8b8be:
1. The gate allows it (rule in section 3). If its MP4 has been purged, the same revision is rendered again first: a new
   artifact, so pre-flight, then the original.
2. The original goes chunked (GWP-110).
3. If it is refused, the copy is made and sent.
4. The share row shows which file Instagram got (`reelsCopy.status`, or no record = the original).

## Files to change

- `packages/video/src/reels-copy.ts` (new), `ffmpeg.ts` (`runFfmpegAsync`), `mp4-duration.ts`
  (`mp4TrackDurations`), `reels.ts` (export the probe), `index.ts`.
- `packages/video/test/reels-copy.test.ts` (new): args and bitrate. `mp4-duration.test.ts`: track durations.
- `apps/server/src/video/sweep.ts` (`SweepDeps.reelsCopy`, pre-send, catch, success, `cleanupReelsCopies`, Desk/mail),
  `file-rejection.ts` (`IgFallback` + reader).
- `apps/server/src/commands/video-posts.ts` (`retryShare` gate, DTO `reelsCopy`).
- `apps/server/src/routes/video-platform.ts` (download route).
- `packages/shared/src/video/post.ts` (schema), `packages/shared/src/events/video.ts` (outcome), and the
  `SocialShareSucceeded` payload (optional `file`).
- `apps/web/src/pages/Desk.tsx` (block), `apps/web/src/components/video/RerenderNotice.tsx` plus the share row, and the
  web unit test `video-panel.test.tsx`.
- Tests: `apps/server/test/video-destinations.test.ts`. Rewrite "a file that meets every rule gets one extra
  attempt…" (`:697`) to the new flow; the other Instagram tests stay. `video-destinations-client.test.ts` only if
  GWP-110's client needs a case for an arbitrary `filePath` (it should not).

Unchanged: `destinations.ts` client paths for Facebook, YouTube, X, LinkedIn, Bluesky and TikTok; the publisher image;
the render pipeline.

## Acceptance criteria → design

| AC | Where | Test |
|---|---|---|
| Mocked ProcessingFailedError → transcode exactly once, retry uses the copy | sweep catch `kind==='file'`, `SweepDeps.reelsCopy` | `video-destinations.test.ts`: `dest.script.instagram=['igfile','ok']`, `reels.next=passedCheck`, a counting fake `reelsCopy` that writes a small file; after the ticks: `copyCalls===1`, the last Instagram `payload.filePath` ends `/instagram-reels.mp4`, share `sent`, `reelsCopy.status==='accepted'`, copy removed |
| No fallback for other Meta errors | the predicate is `kind==='file'` only | script Instagram with auth (190), rate limit (4), `final`, and a container ERROR (no ProcessingFailedError) → `copyCalls===0` for each |
| ffmpeg args: High L4.0, 30 CFR, GOP 60 closed, no B, bt709, AAC LC 48k stereo 128k, faststart, bitrate for < 11 MB | `reelsCopyArgs`, `reelsCopyVideoKbps` | `packages/video/test/reels-copy.test.ts`: assert flag pairs, a single `-x264-params` containing `keyint=60:min-keyint=60:scenecut=0:bframes=0:open-gop=0`, `-movflags +faststart`; for durations 30/51.4/60 s: `(k+128)*1000/8*d*1.02 < 11e6`; floor and cap; scale only above the box |
| Copy refused → share failed with both diagnoses + Desk item with download | catch "copy was sent" branch + `raiseManualPostItem` | `dest.script.instagram=['igfile','igfile']` + a designated platform team: share `failed`, error contains both messages, `detail.igFallback.original/copy` set, a `desk_items` row `subkind='video_manual_post'` whose `data.downloadPath` points at the route; GET of the route as super admin → 200 `video/mp4`; with no platform team → `alertVideoOnce` mail instead |
| Other destinations get the original | `payload.filePath` only switched inside the Instagram branch | same test with `['instagram','bluesky','facebook']`: every non-Instagram `payload.filePath` = the render's `short.mp4` |
| Prod: e7b8b8be accepted, share shows the file | retry gate (section 3), DTO `reelsCopy` | manual after deploy (tester/owner); unit: a `rejected_compliant`/`rejections:2` record from before this change and no `igFallback` → retry 200, the original sent |

Also test: a second ProcessingFailedError on the copy never makes a third attempt; `cleanupReelsCopies` removes the copy
once the Desk item is resolved; retry after `transcode_failed` is allowed and makes the copy again.

## Assumptions about unlanded dependencies (GWP-110)

1. A ProcessingFailedError after the chunked upload is still `DestinationError` kind `'file'` (code
   `ig_processing_failed`), as GWP-110 requirement 6 says. If it is not, only the predicate `isReelsCopyTrigger(err)`
   changes.
2. GWP-110 attaches a token-free diagnosis to the error (for example `err.diagnosis`: HTTP status, type, message,
   debug_info, fbtrace_id, container status_code/status) and stores it on the share. The design copies it into
   `igFallback.original/copy.diagnosis`. If it lives elsewhere, adapt the reader; if there is none, store the message
   only.
3. `publish()` uploads whatever `payload.filePath`/`payload.bytes` it is given (chunked). Any upload progress it keeps
   lives in `io.state` (`detail.dest`), which the design drops before sending the copy.
4. GWP-110 still clears the container on an upload failure, as `postToInstagram` does today, so the copy goes into a new
   container. The design drops `dest` anyway.
5. GWP-110 does not itself change `retryShare` or the same-artifact pre-send guard. If it does (for its own e7b8b8be
   criterion), merge its rule with section 3: allow the retry when no fallback has been tried for that file.
6. GWP-110 leaves `FileRejection`/`VIDEO_FILE_REJECTIONS` and the `rejected_compliant` branch in place. The design
   replaces that branch's "send the same bytes again" with the copy.

Not a card dependency, but assumed: the publisher's ffmpeg is the GWP-7 `ffmpeg-cpu` build described in finding 4.

## Risks

- **The publisher build's capabilities are unverified for these exact arguments.** Mitigation: the arguments use only
  compiled filters and fftools options. An ffmpeg error becomes `transcode_failed` with the stderr tail (never a crash).
  The builder should run the arguments once with a local static ffmpeg on a sample, if one is available, and report on
  the card if any option needs a component the build lacks. **Missing `apad` means no end padding**: the gap is recorded
  as a warning.
- **The size hypothesis may be wrong.** If Meta refuses the copy too, the Desk item gives the owner a working manual
  path, and both diagnoses are kept for the next step.
- **CPU load on the VPS** (1–2 min, 4 threads): this is a rare path, encodes are async with an 8-minute timeout each,
  and the time stays inside `STALE_POSTING_MS` (30 min).
- **Desk visibility.** The item is on the platform org's Desk. A platform-org admin who is not a super admin sees it but
  cannot download. If no platform team is designated, a mail goes out instead.
