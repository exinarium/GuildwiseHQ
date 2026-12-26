# Instagram Reels: publish through the standard `video_url` route

## Question

A production test on 2026-12-10 published a 14.6 MB, 53 s nvenc Reel through the standard route (`POST /{ig-user}/media`
with `media_type=REELS` and `video_url=<signed link>`, `FINISHED` after about 5 minutes), while the same file hung on the
resumable route (`upload_type=resumable` + `rupload.facebook.com/ig-api-upload`: `ProcessingFailedError`, container stuck
`IN_PROGRESS`). How do we switch Instagram to the standard route while keeping the strict Reels copy fallback, the Desk
item, the cover rule and Facebook's chunked upload as they are, and how do we handle polling, `ERROR` and an expired link?

## Findings (base `69dbb502`)

### Instagram publisher today: `apps/server/src/video/destinations.ts`

- `instagramContainerForm` (l.577) sends `media_type=REELS`, `upload_type=resumable`, `caption`, `share_to_feed=true`,
  `access_token`, and `cover_url` when the Reel has a cover.
- `postToInstagram` (l.589) steps, each saved in `io.state` (`social_shares.detail.dest`):
  1. legacy clean-up of the 1.11.0 chunked upload (`igOffset`),
  2. container (`igContainer`),
  3. hosted-file upload: one `POST rupload.facebook.com/ig-api-upload/{v}/{container}` with the `file_url` header, then
     `igUploaded = true`. A refusal goes through `refuse()` (diagnosis stage `upload`), a lost answer drops the container,
  4. status poll: 12 × 10 s inside one call, then `{done:false, retryInMs: 60 s}`. `FINISHED` publishes, `PUBLISHED`
     looks up the media (lost answer), `ERROR` maps to `retry/ig_fetch_failed` (fetch words or subcodes
     2207052/2207003/2207020) or `file/ig_container_error`, `EXPIRED` maps to `final`; container state is dropped,
  5. `media_publish` through `finalCall` (`finalAttemptAt` marker), then the permalink.
- The planner noted that a container ERROR is `final`. That is out of date: since GWP-205 it is already `file`
  (`ig_container_error`), and the client test at l.236-252 already expects `file`. Nothing changes there.
- The `ERROR` diagnosis (`metaDiagnosis('processing', r, …)`) is built from the status response. It has no `error`
  object, so `errorCode` is always `null` today. Meta's container `status` text has the form `Error: Media upload has failed
  with error code 2207052`. Meta's IG Container reference says `status` carries the error subcode when
  `status_code` is `ERROR`.

### Worker: `apps/server/src/video/sweep.ts` `runDestination` (l.908)

- l.1180: the cover is decided only when `!state.igContainer`.
- l.1196: a new signed link (`issueShareMediaUrl`, grant stored as `state.igMedia` and saved before the publish call) is
  issued only when `!state.igUploaded`.
- l.1231: after a `done:false` outcome the grant is deleted unless `state.igUploaded`. l.1278: on an error it is kept
  only for `retry && igUploaded`. `fail()` always revokes it.
- **Consequence for this card:** with `video_url` Meta fetches the file asynchronously after the container exists. If
  `igUploaded` is not set at container creation, the worker revokes the grant after the first 2-minute poll window, and
  a Meta fetch that is still running, or a later Range request, gets a 403. So `igUploaded`, which means "Meta has the
  link", must be set in the same save as the container.
- l.1290 (GWP-149 cover rule): `file` + stage `processing` + cover sent counts as the cover being refused, and the share
  fails so that Retry posts without the cover. l.1414: the same applies for `final` or an exhausted retry at stage
  `container`/`processing`.
- l.1298-1406 (GWP-111): the first `file` error checks the file, makes the strict copy and drops `dest`. The next tick
  sends the copy with a new grant (`file: 'copy'`) and a new container. A second `file` error on the copy raises
  `raiseManualPostItem` (Desk item with `downloadPath`) and fails the share. **None of this depends on the upload route,
  so it stays as it is.**
- The overall bound is l.1068: a share with progress fails "still processing 12 hours after the slot". The publisher's
  own bound is 12 polls per call, then back again in 1 minute. Meta's 5 minutes fit easily.
- `io.sleep` in the worker is a real `setTimeout` (l.1226), so a sweep-level test of the real client would wait 10 s per
  poll.

### Signed link: `apps/server/src/video/media-url.ts`

- The link for this card is `issueShareMediaUrl` / `SHARE_MEDIA_TTL_S = 15 min` /
  `GET /api/public/video-media/s/:postId/:grant/:exp/:sig/video.mp4`. `render-io.ts`, named in the card, is the worker
  IO link and is not involved. The route answers 403 for an expired, wrong or revoked link and serves the stored grant's
  file (original or copy) only while the share is `pending`/`posting`.
- Meta fetches a `video_url` when the container is created and processes it afterwards. In prod, `FINISHED` came after
  about 5 minutes, so the fetch itself fell well inside 15 minutes. The link only expires if Meta queues the fetch for
  more than 15 minutes.

### Stuck containers 18151259479580330 / 18151260013580330

These ids can only live in `detail.dest.igContainer` of shares from the resumable route. An owner Retry already drops
`dest`. A share that is still `pending` across the deploy would keep polling such a container, because the code polls any
saved `igContainer`. So a container made by the old route must be recognised and dropped. The ids themselves must not
appear in code, fixtures or tests.

## Options

### 1. Route: `video_url` on the container (card) vs `file_url` on `ig-api-upload` (GWP-205 choice A)

GWP-205 chose A and listed B (`video_url`) as "the switch to make if `file_url` ever misbehaves in production". The prod
test shows that it does. GWP-205 had two objections to B:
- *"A container failure can no longer be told apart by stage."* The container call is still synchronous. Cover refusals,
  transient Graph 100, auth and rate limits still come back on `POST /media` (stage `container`), and file problems
  still come back as a container `ERROR` (stage `processing`), as they already could under A. The cover rule and the
  `ig_processing` retry work as they do today.
- *"Every container retry is a new fetch."* True. That is what requirement 6 asks for (a fresh container and link per
  attempt).

**Decision: B (`video_url`), as the card says.** The reversal is recorded in the GWP-205 doc (an update note at its top).

### 2. Keeping the link alive while Meta fetches

| | Option | Verdict |
|---|---|---|
| a | Set `igUploaded = true` together with `igContainer` (plus a route marker). The worker's existing grant rules keep the link until done/fail | **Chosen**: no change to the grant code, and the sweep tests for the link (`handed` step) keep their meaning |
| b | A new flag `igHanded` and changes to sweep l.1196/1231/1278 | Same effect with more change |

### 3. Detecting "link expired"

| | Option | Verdict |
|---|---|---|
| a | The publisher stores the link's expiry with the container. On an `ERROR` that is a fetch failure (`igFetchFailed` on the status text or the parsed subcode) and `io.now() >= expiry`, it raises `ig_link_expired` | **Chosen**: deterministic, no new storage beyond `dest`, and testable with the test clock |
| b | The public route writes "denied: expired" onto the share | The route would race with the worker's whole-`detail` writes, and an unauthenticated route would write to the DB. Rejected |

Known limit of (a): a fetch that fails for another reason, seen only after the expiry, is also reported as "link
expired". Both are fetch failures with the same retry, so only the wording differs.

### 4. What a link expiry does

`retry`, code `ig_link_expired`, `maxAttempts = IG_PROCESSING_ATTEMPTS` (4), like `ig_fetch_failed`. Each attempt gets a
new container and a new 15-minute link, so a Meta queue delay can recover. After 4 attempts the share fails with
"gave up after 4 attempts: Instagram could not fetch the video: the signed link expired …". The reason is in
`social_shares.error` at every stage and in the stored diagnosis. It is never reported as published. **TTL stays
15 minutes** (the card's "short-lived" rule and GWP-205's choice). Raising it is a one-constant change if prod shows a
need.

## Design

### A. `apps/server/src/video/destinations.ts` (Instagram only)

1. **Container form.** Drop `upload_type`. Add `video_url`. Keep every other field and its order:
   ```ts
   function instagramContainerForm(p: DestinationPayload, token: string, videoUrl: string): URLSearchParams {
     const form = new URLSearchParams({
       media_type: 'REELS',
       video_url: videoUrl,
       caption: p.text,
       share_to_feed: 'true',
       access_token: token,
     });
     if (p.instagramCoverUrl) form.set('cover_url', p.instagramCoverUrl);
     return form;
   }
   ```
2. **Payload.** Add `instagramVideoUrlExpiresAt?: number` (epoch ms) next to `instagramVideoUrl`. Update the doc comment
   of `instagramVideoUrl` (`video_url`, not `file_url`) and the comment above `META_CHUNK`.
3. **Route marker and legacy containers.** Export from destinations.ts:
   ```ts
   export const IG_ROUTE = 'video_url';
   /**
    * Drops a container made by an earlier route (the resumable upload, the 1.11.0 chunks): it is never polled or published;
    * the next call makes a new one. A container whose publish request may have gone out (finalAttemptAt) or was published
    * is kept, so nothing is posted twice. Returns true when the state changed.
    */
   export function dropLegacyInstagramContainer(s: Record<string, unknown>): boolean {
     let changed = false;
     if (s.igOffset !== undefined) { delete s.igOffset; changed = true; }
     if (str(s.igContainer) && s.igRoute !== IG_ROUTE && !s.finalAttemptAt && !s.igPublished) {
       delete s.igContainer; delete s.igUploaded; changed = true;
     }
     return changed;
   }
   ```
   `postToInstagram` calls it first (and saves when it returns true), replacing the current `igOffset` block.
4. **`postToInstagram` flow:**
   - No container: require `p.instagramVideoUrl`, else `final` "no address for Meta to fetch the video from", with no
     request sent (as today). Then `POST /{ig-user}/media` with the form above. On an error answer use
     `instagramError(r, 'Instagram container', token, p.instagramVideoUrl)` plus `metaDiagnosis('container', r, secrets, …)`
     (redact the URL as well). On success **save once**: `igContainer = id`, `igRoute = IG_ROUTE`, `igUploaded = true`,
     `igLinkExpiresAt = p.instagramVideoUrlExpiresAt` (when set) and `igContainerAt = ISO now`, which serves as evidence.
     A network error on the create call is `retry`. Nothing is saved, so the next attempt makes a new container and link
     (the orphan container is never published).
   - **Delete the whole `ig-api-upload` block** (`refuse()`, the `file_url` POST, the lost-answer branch). After this
     change `RUPLOAD` is used by Facebook only.
   - Status poll: keep the loop shape and policy (12 × 10 s, then `{done:false, retryInMs: MIN}`). Any `status_code`
     other than `FINISHED`, `PUBLISHED`, `ERROR` or `EXPIRED` (`IN_PROGRESS`, empty, unknown) means keep polling. Do not
     publish early and do not fail. An HTTP error on the poll keeps `graphError` (5xx is `retry` and keeps the container
     and the link).
   - `ERROR` / `EXPIRED`: drop `igContainer`, `igUploaded`, `igRoute`, `igLinkExpiresAt`, `igContainerAt`, then save.
     Build the diagnosis as today and then fill `diagnosis.errorCode ??= igStatusSubcode(j.status)`:
     ```ts
     /** The Meta subcode in a container status text ("Error: Media upload has failed with error code 2207052"). */
     export const igStatusSubcode = (t: string | undefined): number | null => {
       const m = /\b(2207\d{3})\b/.exec(t ?? '');
       return m ? Number(m[1]) : null;
     };
     ```
     Kind and code:
     - `EXPIRED` maps to `final` (unchanged),
     - a fetch failure (`igFetchFailed(status)` or the subcode in {2207052, 2207003, 2207020}) where
       `s.igLinkExpiresAt` is set and `io.now() >= s.igLinkExpiresAt` maps to
       `retry`, `ig_link_expired`, `IG_PROCESSING_ATTEMPTS`. Message: `Instagram could not fetch the video: the signed link
       expired before Meta fetched it (ERROR <status>)`. Set `diagnosis.errorType = 'link_expired'`. Read the expiry
       **before** the state is dropped,
     - any other fetch failure maps to `retry`, `ig_fetch_failed`, `IG_PROCESSING_ATTEMPTS` (unchanged),
     - anything else maps to `file`, `ig_container_error` (unchanged; the sweep then runs the GWP-111 fallback).
   - `FINISHED` leads to `media_publish` once via `finalCall`. `PUBLISHED` uses the lookup branch. Both are unchanged.
5. **Redaction.** `secrets = [token, p.instagramVideoUrl]`. On later calls the URL is not in the payload, so also add a
   generic rule to `redact()` that replaces `https?://…/api/public/video-media/…` paths with `[redacted]`. This only
   removes text and is harmless for the other networks.
6. `instagramError` / `instagramErrorRaw`: keep them for the container call (the ProcessingFailedError branch stays
   harmless). Update the doc comments that describe the hosted-file upload.
7. Facebook (`postToFacebook`, `ruploadChunked`, `fbBytesReported`) and `createVideoDestinationClient`: no change.

### B. `apps/server/src/video/sweep.ts` (small)

1. `SweepDeps.sleep?: (ms: number) => Promise<void>`, used for `io.sleep` (default: today's `setTimeout`). This lets the
   new end-to-end test poll without real 10-second waits.
2. In the Instagram branch, before the cover decision (l.1177): `if (dropLegacyInstagramContainer(state)) await save();`.
   The cover rule (`!state.igContainer`) and the link issue (`!state.igUploaded`) then see the same "new container"
   state that the publisher will act on. Without this, a legacy `igUploaded` share would get no link and fail "no
   address".
3. Link issue (l.1196): pass `instagramVideoUrlExpiresAt: issued.grant.exp * 1000` in the payload.
4. Cover rule on exhaustion (l.1414): exclude `code === 'ig_link_expired'`. An expired link is never the cover's fault,
   so it must not mark the cover refused. Everything else in the catch (the GWP-111 fallback, the Desk item, the cover
   rule for `file`) stays.
5. No change to grant revocation (l.1231/1278). It stays correct because `igUploaded` is now set at container creation.

### C. Data model

No migration and no schema change. New keys in `social_shares.detail.dest`: `igRoute`, `igLinkExpiresAt`, `igContainerAt`
(cleared with the container). `MetaDiagnosis` is unchanged. `errorCode` is now filled from the status text, and
`errorType` can be `link_expired`. The web `MetaDiagnosis.tsx` already shows both rows, so `apps/web` needs no change.

### D. Docs (builder, with the code)

- `docs/BLOG-API.md`, *Setup and scopes › Instagram* and *Instagram processing failures*: the new flow (`video_url` on
  the container, no `ig-api-upload`), the 15-minute link kept while Meta processes, `ig_link_expired`, and the subcode
  shown in the diagnosis.
- `CHANGELOG.md` entry, if the repo keeps one for server changes.
- The GWP-205 doc already has the reversal note (this commit).

## Tests (unit/integration, mock Meta only, no network)

### 1. `apps/server/test/video-destinations-client.test.ts` (scripted `fetch`)

Replace the tests that assert removed behaviour:
- l.150 "resumable container, binary upload…": make it the happy path. One `POST /ig-1/media` with
  `media_type=REELS`, `video_url=IG_VIDEO_URL`, no `upload_type`, then polls `IN_PROGRESS` ×3 and `FINISHED`, then
  `media_publish` once, then done with `m1`. Assert that `media_publish` is the call right after the first `FINISHED`
  poll, that no call URL starts with `https://rupload.facebook.com`, that no body contains `upload_type`, and that the
  state holds `igRoute: 'video_url'` and `igUploaded: true`.
- l.173 cover test: the exact form becomes
  `[media_type, REELS], [video_url, …], [caption, …], [share_to_feed, true], [access_token, …] (+ [cover_url, …])`.
  Drop the rupload assertion.
- l.236-252: the poll stays `done:false` with `igContainer` kept and **no second container** on the next call while
  `IN_PROGRESS`. The ERROR expectation stays `file`/`ig_container_error`.
- l.254-276: keep it, with the state seeded as `{igContainer:'c1', igUploaded:true, igRoute:'video_url'}`. Add the
  status `Error: Media upload has failed with error code 2207052` and assert `diagnosis.errorCode === 2207052`.
- l.278-304 (ProcessingFailedError on the upload), l.354-361 (non-PFE 400 on rupload), l.978-1061 and l.1090-1146 (the
  hosted-file tests and the one-request checker): delete them or rewrite them to the new route. Keep "no signed address
  means nothing is sent to Meta" (now: no `/media` call at all).
- New tests:
  - link expired: state with `igLinkExpiresAt` in the past and status `ERROR` 2207052 gives `retry`, `ig_link_expired`,
    `maxAttempts 4`, `diagnosis.errorType 'link_expired'`, and the state is dropped. The same status before the expiry
    gives `ig_fetch_failed`,
  - legacy containers: `{igContainer:'legacy-1', igUploaded:true}` (no `igRoute`) creates a new container, and no call
    URL contains `legacy-1`. `{igContainer:'legacy-1', igUploaded:true, finalAttemptAt}` is still resolved through the
    status check (no double post). `{igContainer:'old', igOffset}` behaves as today,
  - redaction: an ERROR status text that contains the signed URL is redacted in the message and the diagnosis, also on
    a call whose payload has no `instagramVideoUrl`,
  - a lost answer on the create call is `retry` and nothing is saved, and the next call creates a new container.
- **Facebook tests (l.96-147, 364, 765, 1063, the Facebook half of 1090) stay unchanged** and must pass as they are.

### 2. New `apps/server/test/instagram-reels-video-url.test.ts` (end to end against a mock Meta)

Set up like `video-destinations.test.ts` (`createTestApp`, an Instagram channel, a fake render, no cover image so that
the GWP-149 rule does not apply), but with `t.app.ctx.videoDestinations = createVideoDestinationClient()` (the real
client) and `vi.stubGlobal('fetch', mockMeta)`. The mock records every request. It answers `graph.facebook.com` paths
(`/media`, the status poll, `/media_publish`, the permalink) from a per-test script and returns 599 for any other host.
Assert that no recorded request goes to `rupload.facebook.com` or `ig-api-upload` and that none carries `upload_type`.
Meta's fetch is simulated by the mock calling `t.req('GET', new URL(video_url).pathname)` (app.inject, so the server's
real `verifyShareMediaSignature` and grant check run) on the first status poll. Tick with
`videoTick(ctx, {…, sleep: async () => {}})`.
- **Happy path (AC1-AC4):** the mock fetches through the link (200, the original's bytes), answers `IN_PROGRESS` ×3 then
  `FINISHED`, and `media_publish` returns `ig-media-1`. Assert the share is `sent` with `external_id = 'ig-media-1'`, that
  exactly one `/media` POST carries `video_url` equal to the issued link, that `media_publish` came after `FINISHED`,
  and that after `sent` the link answers 403.
- **Polling across calls:** `IN_PROGRESS` for more than 12 polls gives `pending` ("still processing"). Make it due and
  tick again, then `FINISHED` publishes. Assert one container only and no second link issued.
- **Never leaves IN_PROGRESS:** advance the clock beyond the 12-hour bound and tick. Assert the share is `failed` ("still
  processing 12 hours after the slot"), not sent, and that `media_publish` was never called. Reset the clock afterwards.
- **ERROR → fallback → Desk (AC5):** `reelsCheck` passes, and the mock answers `ERROR` with `Error: Media upload has
  failed with error code 2207026` for every container. Tick 1: the share's stored diagnosis has
  `container.status` and `errorCode 2207026`, and the copy is made once. Tick 2: a new container whose `video_url` is a
  new link that serves the copy (500 bytes), then `ERROR` again. The share is `failed`, `igFallback.status = 'refused'`
  with both diagnoses, a Desk item (designate a platform team) or a mail with the download path is created, and
  `media_publish` was never called. Container ids are all different.
- **Link expired (AC6):** on the first poll the mock advances `t.clock` by 16 minutes, fetches (gets 403), and answers
  `ERROR` 2207052. Assert `error` matches `/link expired/`, `metaDiagnosis.errorType = 'link_expired'`, and the share
  is not sent. Run it out (set `attempts` to 3 or tick 4 times with `due`) and assert `failed`, "gave up after 4
  attempts … link expired". Each attempt has a new container and a new link.
- **Fresh containers (AC8):** seed a pending share whose `detail.dest` is `{igContainer:'legacy-c', igUploaded:true}`
  (a made-up id, never the two prod ids). Tick and assert that no request URL or body contains `legacy-c`, that one new
  `/media` POST was made with a new link, and that the share was published.

### 3. Existing suites

`video-destinations.test.ts` (fake client, `handed` step), `render-fallback.test.ts`, `video-youtube.test.ts` and the rest
of `apps/server` must pass unchanged. The fake `handed` step still sets only `igUploaded`. That is fine because the
legacy rule acts only when an `igContainer` exists without `igRoute`.

## Acceptance criteria → design

| AC | Where |
|---|---|
| End to end through the standard route, published with Meta's media id | A.1, A.4; test 2 happy path |
| No `upload_type=resumable`, no rupload / ig-api-upload | A.1, A.4 (block deleted); asserted on the mock's records in tests 1 and 2 |
| `video_url` is a valid signed short-lived link that the server accepts; the mock fetches through it | B.3 (unchanged issue), A.4; test 2 fetches through `app.inject` |
| IN_PROGRESS keeps polling, no early publish | A.4 poll rule; tests 1 and 2 (within and across calls, 12 h bound) |
| ERROR stores status text and code; fallback once via `video_url`; Desk item; not published | A.4 (`igStatusSubcode`, `file`), sweep GWP-111 path unchanged; test 2 ERROR |
| Expired link gives a stored "link expired" reason, not published | A.4 `ig_link_expired`, B.4; tests 1 and 2 link expired |
| Facebook unchanged | A.7; Facebook tests untouched |
| Stuck containers never reused | A.3 + B.2 legacy drop; a new container per attempt; tests 1 and 2 legacy |
| Prod test after deploy | Manual, owner: once Instagram is back on the list, publish one Reel and record `igContainer` / `igContainerAt` from `detail.dest`, the FINISHED poll (worker log) and `external_id` |

## Risks

- **Meta's exact ERROR wording for a 403 fetch** is not documented. Detection relies on the subcode set and the existing
  `igFetchFailed` words. An unrecognised wording ends as `file` and runs the copy once, which is safe.
- **Shares in flight at deploy** with a legacy container are restarted with a new container (B.2). Only a share whose
  publish request may already have gone out keeps its old container, so nothing is posted twice.
- **Status polls count against Meta's rate limit.** The policy is unchanged (about 4 per minute while processing).
  Meta's docs suggest once a minute. Revisit only if rate-limit errors appear.
- **Cover + ERROR:** under the GWP-149 rule a real file ERROR on a Reel that carries a cover first fails as "cover
  refused" (Retry without cover), and only then reaches the copy fallback. This is unchanged and was required by the card.
- Size: about 150 lines of product change plus a large test rewrite. It touches two modules of the publishing core
  (already recorded as large).

## Sources

- Meta, IG Container reference (`status` holds the error subcode when `status_code` is ERROR):
  https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-container
- Meta, Content Publishing (`media_type=REELS` with `video_url`; Meta fetches the file from a public server):
  https://developers.facebook.com/docs/instagram-platform/content-publishing/
- Meta, error codes: https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/error-codes
- Observed status format "Error: Media upload has failed with error code 2207052":
  https://community.make.com/t/media-upload-has-failed-with-error-code-2207052-instagram-reels/88655
