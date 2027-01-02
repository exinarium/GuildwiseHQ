# Instagram Reels: let Meta fetch the video from a signed address instead of uploading it in chunks

> **Update 2026-12-20 (GWP-395): the method choice below is reversed from A to B.** A production test on 2026-12-10
> showed that the same 14.6 MB, 53 s file hangs on the resumable route (`upload_type=resumable` +
> `ig-api-upload` with `file_url`: `ProcessingFailedError`, container stuck `IN_PROGRESS`). On the standard route
> (`POST /{ig-user}/media` with `media_type=REELS` and `video_url=<signed link>`) it reached `FINISHED` after about
> 5 minutes. Instagram now creates the container with `video_url` and never calls `rupload.facebook.com` for
> Instagram. The signed share link of this document (section 1) is kept unchanged. The objection against B in the table
> below does not hold: container-call failures (cover, transient Graph 100) still come back on the container request,
> and file failures still come back as a container `ERROR`. See
> `docs/investigations/GWP-395-instagram-reels-publish-through-the-standard-video.md`.

## Question

1.11.0 sends Instagram Reels to `rupload.facebook.com/ig-api-upload` in 4 MiB pieces (GWP-110). Instagram treats the first
piece as the whole file, starts processing it, and keeps reporting offset 0, so every Reel over 4 MiB fails
(`upload_offset`). Going back to one request does not fix it either: Meta processed large files (about 11 MB and up)
unreliably that way. This document records:

1. which Meta method replaces the upload, checked against Meta's current documentation;
2. how the server gives Meta a signed, short-lived address for one file, reusing `media-url.ts`;
3. the smaller fallback file (under about 10 MB);
4. the design for the build, with Facebook left unchanged.

## Findings

### The code today (base `a905c7da`)

- `apps/server/src/video/destinations.ts`
  - `postToInstagram(p, io, chunk)` (l. 562) runs four steps. It creates the container (`instagramContainerForm`, l. 550:
    `media_type=REELS`, `upload_type=resumable`, caption, `share_to_feed`, optional `cover_url`) and stores
    `state.igContainer`. It uploads with `ruploadChunked` (l. 601) and stores `state.igOffset` and `state.igUploaded`. It
    polls `status_code` 12 times, 10 s apart (l. 627). It publishes with `finalCall` (`media_publish`) and stores
    `state.igPublished`.
  - When the upload is refused, `refuse()` reads `igContainerStatus`, attaches `metaDiagnosis('upload', ...)`, drops the
    container and throws. `instagramError` maps `ProcessingFailedError` to kind `file` (`ig_processing_failed`), and the
    transient Graph 100 to `retry` (bounded by `IG_PROCESSING_ATTEMPTS`).
  - A container `ERROR` or `EXPIRED` is thrown as kind **`final`** with `metaDiagnosis('processing', ...)` (l. 635). It does
    **not** start the GWP-111 fallback today.
  - `postToFacebook(p, io, chunk)` (l. 418) uses the same `ruploadChunked` (`video-upload`) with `fbBytesReported`.
    `createVideoDestinationClient({ metaChunkBytes })` (l. 1329) passes `chunk` to both.
- `apps/server/src/video/media-url.ts` provides `signedMediaUrl(ctx, renderId, ttl = 90 min)`, capped at
  `MEDIA_URL_MAX_TTL_S` (2 h). The signature is `HMAC(signingKey(ctx,'video-media'), "video-media|<renderId>|<exp>")`. The
  route is `GET /api/public/video-media/:renderId/:exp/:sig/video.mp4`. It answers **404** for a malformed link, a bad
  signature, an expired link, or a render that is not available. It serves only the render's `video` artifact
  (`sendRangedFile`, Range, `no-store`, `noindex`). It is stateless: a link cannot be revoked before `exp`. Today's only
  caller is TikTok (`sweep.ts` l. 1169, `PULL_FROM_URL`). Tests are in `video-destinations.test.ts` l. 1559-1614 (404
  semantics), `video-youtube.test.ts` l. 1585 and `video-destinations-client.test.ts` l. 529.
- `apps/server/src/video/sweep.ts`
  - `runDestination` (l. 908) builds the payload. For Instagram it chooses `sendFile`: the strict Reels copy when
    `detail.igFallback.status === 'made'`, otherwise the original.
  - Its catch handles kind `file` for Instagram (l. 1263). On the first refusal it runs the Reels check, then `makeCopy`,
    stores `igFallback = made`, drops `detail.dest` and re-queues at once. When the copy is refused as well, it calls
    `raiseManualPostItem` (Desk item with `downloadPath`, l. 1415) and fails.
  - The cover rule (l. 1378) applies only to `final`/exhausted errors at stage `container` or `processing` while
    `igCover.status === 'sent'`.
- The owner's Retry (`commands/video-posts.ts` l. 1580) drops `detail.dest` for every network except YouTube and TikTok.
  Anything stored in `dest` is therefore gone after a Retry.
- `packages/video/src/reels-copy.ts`: `REELS_COPY.maxBytes = 11_000_000` with `budget 0.9`. `reelsCopyVideoKbps`
  derives the video bitrate from the duration. `makeReelsCopy` re-encodes once when the first pass is too large.
- `artifactPath` (`commands/video-posts.ts` l. 390) refuses absolute paths and anything that resolves outside
  `videoDir`, so a stored relative name cannot escape the video volume.
- Caddy (`deploy/Caddyfile`) has no special rule for `/api/public/video-media/*`. TikTok already pulls from it, so Meta can
  reach the same origin with no change to Caddy, the firewall or the CSP. The CSP does not apply to a server-to-server
  fetch.

### What Meta documents (checked 2026-12-09)

- **Instagram Platform › Content Publishing › Resumable uploads**
  (`developers.facebook.com/docs/instagram-platform/content-publishing/resumable-uploads/`):
  - The container is created with `upload_type=resumable`. The docs say all `media_type` values, `REELS` included, use the
    same flow.
  - *Upload a hosted file* is one `POST https://rupload.facebook.com/ig-api-upload/<API_VERSION>/<IG_MEDIA_CONTAINER_ID>`
    with the headers `Authorization: OAuth <token>` and `file_url: <public URL of the video>`. It has **no body**, and the
    sample has **no `offset` or `file_size`** headers (those appear only in the local-file sample).
  - Success is `{"success":true,"message":"Upload successful."}`. Failure is `debug_info {retriable, type, message}`, for
    example `ProcessingFailedError`.
  - The docs describe the resumable flow as the way to upload large videos, and say it accepts a file on a public server
    (a CDN, for example) through `file_url`.
- **Instagram Platform › Content Publishing** (overview) documents `video_url` with `media_type=REELS` on container
  creation as the other way. It says "We cURL media used in publishing attempts, so the media must be hosted on a
  publicly accessible server at the time of the attempt". Container `status_code` values are `EXPIRED` (not published
  within 24 h), `ERROR`, `FINISHED`, `IN_PROGRESS` and `PUBLISHED`. The page recommends one status query per minute for at
  most 5 minutes. It does not prefer `video_url` over the resumable `file_url` for Reels.
- **Error codes** (`.../instagram-graph-api/reference/error-codes`) lists the subcodes that mean *Meta could not get our
  file*, not *Meta refused the file*:
  - `2207052` (code 9004): "media could not be fetched from the URI"
  - `2207003` (code -2): download timed out, retry
  - `2207020` (code -2): media expired, new container

  `2207026` (code 352) is an unsupported video format, which is the file's fault. `2207001` and `2207032` are server
  errors, retry.

## Options

### Meta method

| | Option | For | Against |
|---|---|---|---|
| A | **`file_url` header on `ig-api-upload` (container stays `upload_type=resumable`)** | Exactly the documented hosted-file form. It keeps today's state machine: container → upload → status → publish, `state.igUploaded`, the `upload` diagnosis stage and the cover rule. The address is issued just before Meta fetches. One request, no body, no offset. This is the card's requirement 1. | The upload answer may come before Meta has fetched the file, so a fetch failure can appear later as container `ERROR` (handled below). |
| B | `video_url` on container creation (no `upload_type`) | Documented. One request fewer. | Merges the container step with the fetch: a container failure (cover refused, transient Graph 100, bad file) can no longer be told apart by stage, which breaks the GWP-149 cover rule and the `ig_processing` retry. Every container retry is also a new fetch. It departs from requirement 1 with no gain. |
| C | Back to one local-file request (1.10.4) | No public address. | Failed in production for files of about 11 MB and up (3 of 4, 4-7 Dec). |
| D | Keep chunks with a different size | none | Instagram does not accept chunks (9 Dec). |

**Choice: A.** Meta's current docs do not prefer `video_url` for Reels, so requirement 1 stands as written. B is noted as
the switch to make if `file_url` ever misbehaves in production. It is a change to the container form only.
*(Superseded by GWP-395: B, `video_url`, after the 2026-12-10 production test.)*

### Signed address

| | Option | For | Against |
|---|---|---|---|
| 1 | Reuse `signedMediaUrl` with `ttl = 15 min` | No new code. | Serves the original only, never the Reels copy. Cannot be revoked after the share. Answers 404, not 403. Fails AC 3-5. |
| 2 | **A second, share-scoped link kind in `media-url.ts`: HMAC with the same key, a random per-issue grant id stored on the share (`detail.dest.igMedia`), and the file chosen server-side from the grant** | Single file. A 15-minute cap enforced on verify. Revoked by removing the grant or ending the share. Never reused (a new grant on every issue). Serves the original or the copy. TikTok's link is untouched. No migration (jsonb). | One more route in the same module. |
| 3 | A new table of single-use tokens | Explicit revocation. | A second mechanism. A migration. Meta fetches with Range and may fetch more than once, so "single use" would break it. |

**Choice: 2.** This answers the planner's open question: per-share revocation reuses the share's own state (`social_shares`
status and `detail.dest`), with no new table. The render and post approval checks of today's route still apply to the
original file.

## Design

### 1. `apps/server/src/video/media-url.ts`: share-scoped links (extend, do not replace)

The existing `signature`, `signedMediaUrl`, `verifyMediaSignature`, the TikTok route and its 404 behaviour stay
byte-for-byte as they are.

Add:

```ts
/** Instagram fetches the Reel itself (file_url): one file, about 15 minutes, revoked when the share ends. */
export const SHARE_MEDIA_TTL_S = 15 * 60;

export interface ShareMediaGrant {
  /** 16 random bytes, base64url (22 chars); new on every issue, so a link is never reused. */
  grant: string;
  exp: number;                    // unix seconds
  file: 'original' | 'copy';      // which file this grant serves; never taken from the URL
  renderId: string;
}

async function shareSignature(ctx: Ctx, postId: string, network: 'instagram', grant: string, exp: number) {
  // the "share" literal keeps it apart from the TikTok message "video-media|<uuid>|<exp>"
  return createHmac('sha256', await signingKey(ctx, PURPOSE))
    .update(`video-media|share|${postId}|${network}|${grant}|${exp}`)
    .digest('base64url');
}

export async function issueShareMediaUrl(
  ctx: Ctx, postId: string, network: 'instagram', renderId: string, file: 'original' | 'copy',
): Promise<{ url: string; grant: ShareMediaGrant }> {
  const grant = randomBytes(16).toString('base64url');
  const exp = Math.floor(ctx.clock.now().getTime() / 1000) + SHARE_MEDIA_TTL_S;
  const sig = await shareSignature(ctx, postId, network, grant, exp);
  return {
    url: `${ctx.config.publicOrigin}/api/public/video-media/s/${postId}/${grant}/${exp}/${sig}/video.mp4`,
    grant: { grant, exp, file, renderId },
  };
}

export async function verifyShareMediaSignature(ctx, postId, network, grant, exp, sig): Promise<boolean> {
  const now = Math.floor(ctx.clock.now().getTime() / 1000);
  if (!Number.isInteger(exp) || exp <= now || exp > now + SHARE_MEDIA_TTL_S) return false;
  // timingSafeEqual on equal lengths, as today
}
```

Add the route `GET /api/public/video-media/s/:postId/:grant/:exp/:sig/video.mp4` in the same `videoMediaRoutes` plugin.
`app.ts` needs no change. Its literal `s` segment and different depth cannot collide with the TikTok route. Steps, in
order:

1. Set `x-robots-tag: noindex, nofollow` and `cache-control: no-store`, as today.
2. Check the format: `postId` is a UUID, `grant` matches `^[A-Za-z0-9_-]{22}$`, `exp` matches `^\d{1,12}$`, `sig`
   matches `^[A-Za-z0-9_-]{43}$`. Otherwise **404** (malformed).
3. `verifyShareMediaSignature`: a wrong or tampered signature, an expired link, or an `exp` more than 15 min ahead gets
   **403** (`forbidden()`, generic body, no reason).
4. Load the share:

   ```sql
   SELECT s.status, s.detail, p.status AS post_status, p.revision AS post_revision, p.approved_render_id
     FROM social_shares s JOIN video_posts p ON p.id = s.post_id
    WHERE s.post_id=$1 AND s.network='instagram' AND s.source='video'
   ```

   If the row is missing, `s.status NOT IN ('pending','posting')`, `detail.dest.igMedia.grant !== grant`, or
   `igMedia.exp !== exp`, the answer is **403** (revoked: the share ended or a newer grant replaced this one).
5. Take the file from the stored grant only:
   - `original`: the render `igMedia.renderId`, with today's checks: `rendered`, not purged, not library, post
     `approved`, current render. The file is `artifactPath(..., 'video')`.
   - `copy`: `detail.igFallback.status === 'made'`, `igFallback.artifact.renderId === igMedia.renderId`, and
     `artifactPath(ctx, { copy: igFallback.file }, 'copy')`.

   A missing file or a failed check gets **404**.
6. Log at info when served (postId, grant, ip, ua, range; never the signature) and at debug when refused. Serve with
   `sendRangedFile(req, reply, file, 'video/mp4')`. HEAD works through Fastify's automatic HEAD routes, as today.

Scope follows from this. The URL names no file and no path. The file comes from a server-side record that only the worker
writes. The parameters are regex-anchored, `artifactPath` confines the file to `videoDir`, and no listing route exists.

### 2. `apps/server/src/video/destinations.ts`: Instagram hosted file, Facebook untouched

- `DestinationPayload`: add `instagramVideoUrl?: string`, documented as "Instagram: the signed address (about 15 min)
  Meta fetches the Reel from (`file_url`)".
- `postToInstagram(p, io)`: drop the `chunk` parameter. `createVideoDestinationClient` keeps passing `chunk` to
  `postToFacebook` only. Rename the `META_CHUNK` comment to "Facebook video-upload". `ruploadChunked`, `fbBytesReported`,
  `META_CHUNK` and `META_RESUMES_PER_CHUNK` keep their behaviour.
- Legacy state: at the start of `postToInstagram`, a share left mid-upload by 1.11.0 (`s.igOffset !== undefined` and not
  `s.igUploaded`) drops `igContainer` and `igOffset` and saves. That container holds a partial file and is never reused.
- The upload step replaces the `ruploadChunked` call:

  ```ts
  if (!s.igUploaded) {
    if (!p.instagramVideoUrl) throw new DestinationError('final', 'Instagram upload: no address for Meta to fetch the video from');
    let r: Res;
    try {
      r = await http(`${RUPLOAD}/ig-api-upload/${GRAPH_VERSION}/${container}`,
        { method: 'POST', headers: { authorization: `OAuth ${token}`, file_url: p.instagramVideoUrl } },
        UPLOAD_TIMEOUT);
    } catch (err) {               // lost answer: never POST into this container again; a new one next time
      delete s.igContainer; await io.save(); throw err;
    }
    if (r.status >= 300 || parseObj(r.body)?.success === false)
      return refuse(instagramError(r, 'Instagram upload', token), r);   // refuse(): unchanged (diagnosis 'upload', drops container)
    s.igUploaded = true;
    await io.save();
  }
  ```

  The request carries no body, no `offset`, no `file_size` and no `content-type`. It is one request per container.
  Remove the `upload_offset` catch around it, because that code can no longer come from Instagram.
- Fetch failures are not file failures. Add one helper:
  `const igFetchFailed = (t: string) => /\b2207052\b|\b2207003\b|\b2207020\b|could not be fetched|(?:download|fetch)\w*\s+(?:has\s+)?(?:failed|timed out)/i.test(t)`.
  - In `instagramErrorRaw`, a `ProcessingFailedError` whose `debug_info.message` matches is
    `DestinationError('retry', msg, 'ig_fetch_failed', IG_PROCESSING_ATTEMPTS)`. Every other `ProcessingFailedError`
    stays kind `file` / `ig_processing_failed`, as today.
- Container status after the upload (the poll at l. 627):
  - `ERROR` and `status` matches `igFetchFailed`: drop the container and throw
    `retry`/`ig_fetch_failed`/`IG_PROCESSING_ATTEMPTS`. A new container and a new address follow on the next attempt.
  - `ERROR` otherwise: drop the container and throw kind **`file`**, code `ig_container_error`, with the same message and
    `metaDiagnosis('processing', ...)` as today. This starts the GWP-111 fallback (requirement 3).
  - `EXPIRED`: unchanged (`final`). It means the container was not published in 24 h, which is not the file's fault.
- Redaction: also remove the signed address from Meta's echoed text. Make `redact(t, ...secrets)` take more than one
  secret and pass `p.instagramVideoUrl` alongside the token wherever `postToInstagram` builds an error or a diagnosis.
  The diagnosis stays redacted and holds no tokens (GWP-110). Keep the existing `access_token`/OAuth regexes.

### 3. `apps/server/src/video/sweep.ts`: issue, scope and revoke the address

In `runDestination`, Instagram only:

- Before `publish`, when `!state.igUploaded`, issue a new grant:
  `const { url, grant } = await issueShareMediaUrl(ctx, post.id, 'instagram', render.id, sendFile ? 'copy' : 'original')`.
  Then set `state.igMedia = grant`, `await save()`, and put `instagramVideoUrl: url` in the payload. Saving before the call
  matters: Meta may fetch while the upload POST is still open, and the route reads the grant from the database.
  - When `state.igUploaded` is already true, Meta is fetching or processing: keep the stored grant, issue nothing, and
    send no URL.
- Revoke the grant (`delete state.igMedia`) in each of these cases:
  - `out.done`, before the final `setShare` (`sent`);
  - `!out.done && !state.igUploaded` (nothing outstanding);
  - at the start of `fail()`;
  - in the catch, unless `kind === 'retry' && state.igUploaded` (Meta may still be fetching).

  The `file` fallback drops all of `detail.dest` (l. 1364), and so does the owner's Retry. The route's
  `status IN ('pending','posting')` check backs this up: a `sent` or `failed` share serves nothing even if a grant were
  left behind.
- Fallback (requirement 3): with `ERROR` mapped to kind `file`, the existing branch at l. 1263 runs unchanged: check,
  `makeCopy`, `igFallback = made`, drop `dest`, re-queue. The re-queued attempt sees `fb.status === 'made'`, so
  `sendFile = copy`, and issues a new grant (`file: 'copy'`). A second `file` refusal (`sentCopy`) raises the GWP-131 Desk
  item with the download link and both diagnoses, unchanged. It runs at most once per share: a `fb` already present goes
  to the "no second transcode" branch (l. 1290).
- Cover precedence: in the catch, when `kind === 'file' && diag?.stage === 'processing' && readIgCover(detail)?.status === 'sent'`,
  apply the existing cover rule (`coverRefusedMessage`, cover `refused`, fail; Retry posts without the cover) **before**
  the `file` branch. Today a container `ERROR` with a cover is a cover refusal, and the GWP-149 decision and its tests rely
  on that. A refusal at the `upload` stage (`ProcessingFailedError`) keeps going to the `file` branch, as today.
- TikTok keeps `signedMediaUrl(ctx, render.id)` as it is.

### 4. `packages/video/src/reels-copy.ts`: under about 10 MB

- Set `REELS_COPY.maxBytes` to `10_000_000` and update the comment to: Instagram processed files above about 11 MB
  unreliably (Dec 2026), so the copy aims under 10 MB. `budget 0.9` gives a target of about 9 MB.
  `reelsCopyVideoKbps(duration)` already caps the bitrate for the clip's length: 60 s gives 1,048 kbit/s video, 30 s gives
  2,225. `makeReelsCopy`'s second pass already re-targets when the first pass is too large. No other change.
- Known limit: Reels longer than about 2.5 min hit `minVideoKbps` (300) and may stay over 10 MB. `sizeOk:false` and the
  warning are kept, and the copy is still sent, as today. Shorts are at most 60 s.

### Data model

There is no migration. `social_shares.detail.dest.igMedia: ShareMediaGrant` is transient and lives inside `dest`, which
the worker already owns and which every Retry and fallback already clears. `detail.dest.igOffset` is retired, and legacy
values are cleaned up as described above.

## Tests (unit, mock Meta; no real network)

`apps/server/test/video-destinations-client.test.ts` (destinations, mocked `fetch` router):

- **Replace** the Instagram chunk tests (l. 914-996: "15 MB in four chunks", "a file under one chunk", the offset resume
  and mismatch tests). They test the behaviour this card removes.
- New: for payloads of 5 MB and 12 MB (`bytes` and `filePath`) with `instagramVideoUrl` set, assert:
  - exactly **one** request to `rupload.facebook.com/ig-api-upload/<v>/<container>`;
  - header `file_url` equal to the URL, `authorization: OAuth ...`;
  - no body, no `offset` header (or `'0'`), no `file_size`;
  - no `video-upload` request.

  Write it so it **fails if a second upload request or any non-zero `offset` is sent**, by counting all `rupload` calls
  and checking every call's `offset`.
- Legacy `igOffset` state: a new container, one hosted-file request.
- Lost answer on the upload POST: the container is dropped, and the next call makes a new container (still one upload
  request per container).
- `ERROR` with `2207052` or "could not be fetched": `retry`/`ig_fetch_failed`. `ERROR` "bad codec": kind `file` /
  `ig_container_error` with the `processing` diagnosis. Update the existing test at l. 232-244 from `final` to `file`.
- `ProcessingFailedError` (l. 246) is still `file`, with one `rupload` call. A fetch-type `ProcessingFailedError` is
  `retry`.
- The diagnosis and message contain neither the token nor the signed URL.
- **Facebook**: all existing Facebook tests unchanged and green (chunks, offsets, `bytes_transfered`).

`apps/server/test/video-destinations.test.ts` (sweep and route, fake client):

- Signed address (a new `describe`, next to "the signed media URL", which stays as it is). Use the payload's
  `instagramVideoUrl` captured by the fake client, or call `issueShareMediaUrl` after setting `dest.igMedia`. Cover:
  - a valid link serves the MP4 (Range, HEAD, `no-store`, `noindex`);
  - a tampered sig, another `exp`, or another `grant` gets 403;
  - `t.clock.advance(16 min)` gets 403;
  - a correctly signed link with `exp` 30 min ahead gets 403;
  - after the share is `sent`, and after it is `failed`, the same URL gets 403;
  - a second issue revokes the first URL (403);
  - a malformed or other path gets 404;
  - `/api/public/video-media/s/` and the directory paths list nothing (404);
  - a `copy` grant serves the copy and not the original.
- Fallback: the fake client throws `file` (`ig_processing_failed`), and in a second case `file` (`ig_container_error`).
  Assert one `reelsCopy` call, a retry whose `instagramVideoUrl` differs from the first (a new grant, `file: 'copy'`),
  and that a second refusal raises the Desk item with `downloadPath` and `igFallback.copy.diagnosis` / `original.diagnosis`.
- Cover plus processing `ERROR` (kind `file`, stage `processing`) still takes the cover rule. The existing cover tests
  (l. 1307-1342) stay green.
- Existing TikTok and YouTube signed-media tests (`video-destinations.test.ts` l. 1559-1614, `video-youtube.test.ts`
  l. 1585) are unchanged and green.

`packages/video/test/reels-copy.test.ts`: update the expected `reelsCopyVideoKbps` values and the size cap to
10,000,000.

## Docs

- `docs/BLOG-API.md`, "Short destinations" (operator): replace the description of the Instagram upload. Instagram is the
  hosted-file method: Meta fetches the MP4 from `/api/public/video-media/s/...`, a signed link for that one file, valid
  for about 15 minutes and revoked when the share is sent or fails. Facebook keeps the chunked resumable upload. Document
  `ig_fetch_failed` (retried with a new container and a new link, up to 4 attempts), that container `ERROR` now starts
  the Reels copy, and that the copy now aims under 10 MB. Correct the "one extra attempt after 5 minutes" sentence if it
  contradicts the GWP-111 flow.
- `docs/SELF-HOSTING.md`: one line saying that Instagram, like TikTok, needs the public origin reachable from the
  internet. No new port, Caddy or CSP rule.
- `apps/web/src/help/articles/blog-and-digest.md` (user guide): one or two sentences in the paragraph that starts with
  "**Where a Short goes.**". Instagram fetches the video from your server through a private link that works for about
  15 minutes. If Instagram refuses the video, a smaller copy (under 10 MB) is sent once. If that is refused too, the Desk
  asks you to post it by hand, with a download link.
- `docs/VIDEO-RENDERER.md` l. 82 area: the Reels copy targets under 10 MB.
- This document records the method choice (requirement 6).

## Risks

- **When Meta fetches** is not documented: during the POST or after it. Both cases are covered. The grant is saved before
  the POST and kept while `igUploaded` and the share is pending. A late fetch past 15 min ends as `ERROR`
  `2207052`/`2207003`, which becomes `ig_fetch_failed`, then a new container and a new link.
- **The exact text of a fetch-failure container status** is not documented. The regex matches the subcodes and the
  wording. An unmatched fetch failure would be treated as `file` and use up the one fallback. The diagnosis stores the
  exact text, so the regex can be tightened from the first real case.
- **Meta cannot reach the origin**, for example during a deploy: this becomes `ig_fetch_failed` and a bounded retry, never
  a silent post.
- **Signature in access logs**: Caddy and server logs may record the path. The link is valid for 15 minutes, works for one
  file and is revoked at the end of the share (TikTok's 90-minute link has the same property). No Caddy change, per the
  constraints.
- **Two link kinds in one module**: the `share` literal in the signed message separates them, and a test shows that a
  TikTok signature does not open a share path.

## Acceptance criteria → design

| AC | Where |
|---|---|
| Reels over 4 MiB and over 11 MB published through `file_url`, no chunks to Instagram | §2 upload step; client tests at 5 MB and 12 MB |
| A test fails on more than one upload request or a non-zero offset | §Tests, the counting test in `video-destinations-client.test.ts` |
| Serves exactly one video, no other paths or listings | §1 (file from the server-side grant, anchored params, `artifactPath`) and the route tests |
| 403 for a wrong, tampered or expired signature (about 15 min) | §1 step 3, `SHARE_MEDIA_TTL_S`, fake-clock test |
| Stops after the share, never reused | §1 step 4 (status and grant match), §3 revocation, a new grant per issue |
| No firewall, Caddy or CSP change; existing origin | §1 (same plugin and origin), no deploy changes |
| `ProcessingFailedError` or `ERROR` leads to one fallback under 10 MB and one retry with a new address; a second refusal raises the Desk item with the link and diagnosis | §2 `ERROR` → `file`, §3 fallback and new grant, §4 `maxBytes` |
| Facebook chunked, tests unchanged | §2 (`postToFacebook` untouched) |
| Existing signed-URL users keep working | §1 (TikTok path, signature and 404s unchanged) |
| Docs | §Docs |
