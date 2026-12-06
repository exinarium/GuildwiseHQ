# Instagram/Facebook Reels: chunked, resumable upload and a full Meta diagnosis on failure

## Question

Instagram refused the shorts of 2026-12-05 and 2026-12-06 (12.0 MB and 14.8 MB) with
`HTTP 400 {"debug_info":{"retriable":false,"type":"ProcessingFailedError","message":"Request processing failed"}}`.
All 15 accepted shares were 11.1 MB or less. Duration, bitrate, encoder and upload code are ruled out. The remaining
difference is file size, and `postToInstagram` sends the whole file in one POST to
`rupload.facebook.com/ig-api-upload/<v>/<container>` with `offset: 0`.

The design has to cover three things:

1. Upload Instagram (and Facebook) reels in chunks of 4 MB, checking the offset Meta reports after each chunk.
2. When an Instagram upload fails, keep Meta's full answer and the container status, with no token in it.
3. Show that diagnosis on the share.

The transcode fallback is a separate card (GWP-111, same group) and is out of scope here.

## Findings

### Current code (`apps/server/src/video/destinations.ts`)

- `postToFacebook` (l. 212): `video_reels` start → **one** POST to `RUPLOAD/video-upload/<v>/<id>` (`offset: 0`,
  `file_size`, `authorization: OAuth <token>`) → sets `fbUploaded` → polls `GET /<id>?fields=status` up to 6× →
  `finish` via `finalCall`.
- `postToInstagram` (l. 332): container (`upload_type=resumable`) → **one** POST to `RUPLOAD/ig-api-upload/<v>/<c>` →
  on `>= 300` it **deletes `igContainer`/`igUploaded` first** and then throws `instagramError(r, 'Instagram upload')`.
  The status loop (`fields=status_code,status`) throws `final` on `ERROR`/`EXPIRED` with only `code status`, after
  deleting the container. A publish error goes through `graphError`, not `instagramError`.
- `instagramError` maps `debug_info.type === 'ProcessingFailedError'` to `DestinationError('file', …, 'ig_processing_failed')`
  and cuts the body to 300 characters. `graphError` and `classify` also cut to 300 characters.
- `http()` turns a thrown fetch (network error or timeout) into `DestinationError('retry')`. On Instagram that path
  keeps the container, and the next attempt uploads again from offset 0 into the same container.
- `chunks()` and `X_CHUNK` already exist for X. X is not touched.
- `createVideoDestinationClient()` takes no options. Its only callers are `app.ts:432` and the tests.

### Worker (`apps/server/src/video/sweep.ts` `runDestination`, catch at l. 1011)

- `message` (the `error` column) is cut to 480 characters, so the full diagnosis has to go into `detail` (jsonb).
- `detail` is a local mutable object. Every branch of the catch writes `{...detail, …}`:
  - the `kind === 'file' && ig` branch, through `fail(…, rejection)` → `{...detail, dest, fileRejection}`;
  - the `rejected_compliant` branch, through `rest` destructured from `detail`;
  - the final branch, at l. 1100;
  - the pending retry, at l. 1110;
  - the auth branch.

  So a single assignment `detail.metaDiagnosis = …` at the top of the catch survives every branch, including the
  `file` branch that rebuilds `fileRejection`.
- `fail()` without a rejection does not write `detail`. The final path writes `detail` itself just before (l. 1100).
- The catch logs nothing on the generic path. `ctx.log` is available.

### DTO and UI

- `packages/shared/src/video/post.ts` `VideoShareSchema` (l. 219) is a zod schema with `fileRejection` and
  `reelsCheck` already `nullish()`. The jsonb `detail` itself is **not** zod-validated: `readFileRejection` hand-parses it.
- `apps/server/src/commands/video-posts.ts` `toDtos` (l. 453) builds `VideoShare` and exposes `fileRejection` only
  while the share is `failed`.
- The owner's retry (`video-posts.ts` l. 1500) keeps `detail` minus `dest`, so an old diagnosis would survive a retry
  unless the worker or the DTO handles it (see below).
- Share errors show up in `apps/web/src/components/video/VideoReview.tsx` l. 424–460 (the `video-shares` list:
  `network: status (error)`, plus `RerenderNotice`) and in `QueueCalendar.tsx` l. 332 (`RerenderNotice` only).

### What Meta documents (checked 2026-12-06)

- **Instagram resumable upload** (developers.facebook.com, Instagram Platform › Content Publishing › Resumable uploads):
  - Request headers: `Authorization: OAuth <token>`, `offset` ("the first byte being uploaded, generally 0"), `file_size`.
  - Success body: `{"success":true,"message":"Upload successful."}`. The body carries **no offset**.
  - To resume: `GET graph.facebook.com/<v>/<container>?fields=id,status,status_code,video_status` returns
    `video_status.uploading_phase.{status, bytes_transferred}`, then POST again with `offset = bytes_transferred`.
  - Error sample: `{"debug_info":{"retriable":false,"type":"ProcessingFailedError","message":"{\"success\":false,\"error\":{\"message\":\"unauthorized user request\"}}"}}`.
    So `debug_info.message` can hold a **nested JSON string** with the real cause, which is worth parsing for the diagnosis.
- **Facebook Reels publishing** (Video API › Reels publishing): same headers, success body `{"success":true}`.
  To resume: `GET /<video-id>?fields=status` → `status.uploading_phase.bytes_transfered`. Meta's docs spell it with
  **one r**, so parse both spellings. On `OffsetInvalidError`, set `offset` to that value.
- **Neither page documents multi-request chunking.** Both describe one POST and resuming from the reported offset after
  an interruption. Sending a body shorter than `file_size` and continuing at the next offset is exactly the resume
  protocol, but nothing official confirms that Meta returns 2xx for a partial body. This is the main open risk (see Risks).

## Options

| | Option | For | Against |
|---|---|---|---|
| A | **Chunks of 4 MB; after each chunk read the offset from the body, else from the Graph status (`video_status` / `status`); resume from Meta's offset** | Follows Meta's documented resume protocol; one shared helper for both networks; bounded; matches the card | 1 extra GET per chunk; partial-body acceptance not confirmed by docs |
| B | Chunks, trusting `success:true` with no status query | Fewer calls | Does not meet "check the offset Meta reports"; a silent short write goes unnoticed until processing fails |
| C | Keep one POST, only add the diagnosis | No protocol risk | Does not address the size hypothesis; the card asks for chunking |

**Recommendation: A.** A failure of the status query never fails the upload: when Meta does not report an offset,
the `success` body is accepted as confirmation, and the status poll that follows catches a bad upload anyway.

## Design

### 1. Shared chunked upload helper (`destinations.ts`)

```ts
/** One constant for both Meta upload paths (Instagram ig-api-upload, Facebook video-upload). */
export const META_CHUNK = 4 * 1024 * 1024;
/** Resumes from Meta's reported offset allowed per chunk before the upload is given up. */
export const META_RESUMES_PER_CHUNK = 3;

interface RuploadOpts {
  url: string;                        // `${RUPLOAD}/ig-api-upload/${GRAPH_VERSION}/${container}` or video-upload
  token: string;
  buf: Buffer;
  chunk: number;                      // META_CHUNK, or the client option in tests
  startAt: number;                    // saved progress (0 for a fresh session)
  /** Meta's view of the bytes received; null when it cannot tell (the request failed or the field is missing). */
  reported(): Promise<number | null>;
  onProgress(offset: number): Promise<void>;   // saves s.igOffset / s.fbOffset
  fail(r: Res): Promise<never>;       // network-specific error mapping (Instagram: diagnosis + instagramError)
  what: string;                       // 'Instagram upload' | 'Facebook reel upload'
}

async function ruploadChunked(o: RuploadOpts): Promise<void> {
  const size = o.buf.length;
  let offset = o.startAt;
  if (offset > 0) offset = clamp((await o.reported()) ?? offset);   // a previous attempt stopped mid-way
  const resumes = new Map<number, number>();                        // keyed by the expected offset
  while (offset < size || size === 0) {
    const part = o.buf.subarray(offset, Math.min(offset + o.chunk, size));
    const expected = offset + part.length;
    const r = await http(o.url, { method: 'POST', headers: {
        authorization: `OAuth ${o.token}`, offset: String(offset), file_size: String(size),
        'content-type': 'application/octet-stream' }, body: part }, UPLOAD_TIMEOUT);
    const offsetError = r.status >= 300 && /Offset/i.test(debugType(r) ?? '');   // OffsetInvalidError
    if (r.status >= 300 && !offsetError) return o.fail(r);
    if (r.status < 300 && bodySuccess(r) === false) return o.fail(r);           // 2xx with success:false
    // Meta's offset: from the body (offset / file_offset / bytes_transferred, if ever present), else a status query;
    // a single-request upload of the whole file skips the query (unchanged behaviour for small files)
    let got = bodyOffset(r);
    if (got === null && (offsetError || !(o.startAt === 0 && offset === 0 && expected === size)))
      got = await o.reported();
    if (got === null) got = offsetError ? NaN : expected;           // not reported: trust success:true
    if (!Number.isInteger(got) || got < 0 || got > size)
      throw new DestinationError('final', `${o.what}: Meta reported an invalid offset (${got}) for ${size} bytes`, 'upload_offset');
    if (got !== expected) {
      const n = (resumes.get(expected) ?? 0) + 1;
      resumes.set(expected, n);
      if (n > META_RESUMES_PER_CHUNK)
        throw new DestinationError('final',
          `${o.what}: Meta kept reporting offset ${got} instead of ${expected} after ${META_RESUMES_PER_CHUNK} resumes`,
          'upload_offset');
    }
    offset = got;
    await o.onProgress(offset);
    if (size === 0) break;
  }
}
```

Notes for the builder:

- Keep it in `destinations.ts`, next to `chunks()`. Do not reuse or change `X_CHUNK` or `postToX`.
- Count resumes **per chunk** (keyed by the expected end offset): three times "Meta says X, we expected Y" for the same
  chunk ends the attempt. An offset ahead of `expected` (Meta already had the bytes) is accepted as is.
- A persistent mismatch gives `DestinationError('final', …, 'upload_offset')`. Three in-attempt resumes have already
  absorbed transient trouble, so a fourth points to a protocol disagreement, and the owner can retry. On Instagram this
  goes through the same failure path as an upload error (diagnosis, container dropped).
- `debugType(r)`, `bodySuccess(r)` and `bodyOffset(r)` are small tolerant JSON readers that return `null` on non-JSON.
- **Progress saving:** `onProgress` writes `s.igOffset` / `s.fbOffset` and calls `io.save()`, so a crash or network
  error between chunks resumes. `startAt > 0` triggers a status query first. Clear the offset key when the upload
  completes (`fbUploaded` / `igUploaded = true`) and when Instagram drops the container.
- **Chunk size override:** `createVideoDestinationClient(opts: { metaChunkBytes?: number } = {})`, threaded into
  `postToFacebook(p, io, chunk)` / `postToInstagram(p, io, chunk)`. `app.ts` stays as it is (default). Tests can use the
  real 4 MB constant: a 15 MB `Buffer` in memory is fine, and the acceptance criterion literally asks for 4+4+4+3 MB.

### 2. Status readers

```ts
// Instagram: GET /<container>?fields=status_code,status,video_status
async function igContainerStatus(container: string, token: string):
  Promise<{ statusCode?: string; status?: string; bytes?: number; raw?: string } | null>
// Facebook: GET /<id>?fields=status → status.uploading_phase.bytes_transfered ?? bytes_transferred
```

Both are `.catch(() => null)`. A non-2xx answer or a missing field gives `null`. Keep the `access_token` in the query
string as today, and never put the URL into an error or diagnosis.

`reported()` for Instagram is `igContainerStatus(...).bytes ?? null`. The same call feeds the diagnosis (§4), which
avoids a second request on the failure path.

### 3. `postToInstagram` / `postToFacebook` changes

- Facebook: replace the single POST (l. 229–246) with `ruploadChunked({ url: video-upload, …, fail: (r) => { throw graphError(r, 'Facebook reel upload') } })`.
  Error classification is unchanged, and `fbUploaded` keeps its meaning: the existing "resumes" test still never calls
  rupload. No diagnosis is required for Facebook. Optionally attach the same `metaDiagnosis` (it is cheap), but do not
  change the error kinds.
- Instagram upload block (l. 354–379):
  ```ts
  fail: async (r) => {
    const st = await igContainerStatus(container, token);             // BEFORE the container is dropped
    const err = instagramError(r, 'Instagram upload');
    err.diagnosis = metaDiagnosis('upload', r, token, container, st);
    delete s.igContainer; delete s.igUploaded; delete s.igOffset; await io.save();
    throw err;
  }
  ```
  The offset-mismatch `DestinationError` thrown by the helper must take the same path. Wrap the helper call in a
  try/catch that adds the diagnosis (container status, no HTTP body) and drops the container. **Do not** drop the
  container on an `http()` network error (kind `retry`): the next attempt resumes from `igOffset` through the status
  query.
- Status loop `ERROR` / `EXPIRED` (l. 391): attach `metaDiagnosis('processing', r, token, container, j)`, still
  `final`, same message.
- Publish error (l. 425): `const st = await igContainerStatus(...)`, then
  `err = graphError(r,'Instagram publish'); err.diagnosis = metaDiagnosis('publish', r, token, container, st)`.
- Container creation error (l. 347): `metaDiagnosis('container', r, token, null, null)`. This is cheap and helps.
- Keep `instagramError` as it is (`file` / `ig_processing_failed` / `retry` with `IG_PROCESSING_ATTEMPTS`). GWP-111 detects
  `kind === 'file'` and `code === 'ig_processing_failed'`. Only pass its message through `redact()`.

### 4. Diagnosis data model

On `DestinationError`, add an optional field (a settable public property, or a 5th constructor parameter, without
changing the existing argument order):

```ts
export interface MetaDiagnosis {
  at: string;                                   // ISO, from io.now()
  stage: 'container' | 'upload' | 'processing' | 'publish';
  httpStatus: number | null;
  errorType: string | null;                     // debug_info.type ?? error.type
  errorCode: number | null;                     // error.code
  message: string | null;                       // error.message ?? debug_info.message (nested JSON message unwrapped)
  debugInfo: Record<string, unknown> | null;    // debug_info as sent (retriable, type, message), redacted
  fbtraceId: string | null;                     // error.fbtrace_id ?? header x-fb-trace-id
  body: string | null;                          // the full response body, redacted, capped at 8000 chars
  container: { id: string; statusCode: string | null; status: string | null } | null;
}
```

- `metaDiagnosis(stage, r, token, containerId, st)` builds it. Every string goes through
  `redact(text, token)`:
  ```ts
  const redact = (t: string, token: string) =>
    (token ? t.split(token).join('[redacted]') : t)
      .replace(/(access_token=)[^&"'\s]+/gi, '$1[redacted]')
      .replace(/\b(OAuth|Bearer)\s+[A-Za-z0-9._\-|]+/g, '$1 [redacted]');
  ```
  Walk `debugInfo` recursively and redact every string in it. Never include request URLs, headers or the `Authorization`
  value in the diagnosis.
- If `debug_info.message` parses as JSON with `error.message`, put that inner text into `message` (it is the
  "unauthorized user request" style cause) and keep the raw string in `debugInfo`.
- Shared zod: add `MetaDiagnosisSchema` in `packages/shared/src/video/post.ts` with the same shape, all fields
  nullable, and `VideoShareSchema.metaDiagnosis: MetaDiagnosisSchema.nullish()`. Older clients and rows stay valid.
  Export the type from the shared package. The server builds the object, and the DTO passes it through a small
  `readMetaDiagnosis(detail)` that is as tolerant as `readFileRejection` (it returns `null` when the shape is not one).

### 5. Worker storage (`sweep.ts` `runDestination`)

- At the top of the catch:
  ```ts
  const diag = err instanceof DestinationError ? err.diagnosis : undefined;
  if (diag) detail.metaDiagnosis = diag; else delete detail.metaDiagnosis;
  if (diag) ctx.log.warn({ postId: post.id, network, kind, code: (err as DestinationError).code, diagnosis: diag },
    'Meta refused the video');
  ```
  Every branch (auth, `file` + ig with `fail(…, rejection)`, the `rejected_compliant` pending write through `rest`,
  final, pending retry) spreads `detail`, so the diagnosis survives the `fileRejection` rebuild without touching those
  branches.
- On success (`status='sent'`) and on `!out.done`: `delete detail.metaDiagnosis` before the write, so a stale diagnosis
  does not stay on a share that went through.
- The `error` column text keeps its 480-character cut. The diagnosis lives only in `detail.metaDiagnosis`.

### 6. DTO (`commands/video-posts.ts` `toDtos`)

```ts
metaDiagnosis: s.status === 'failed' || (s.status === 'pending' && s.error) ? readMetaDiagnosis(s.detail) : null,
```

This mirrors the `fileRejection` rule. After the owner's retry the share is `pending` with `error = NULL`, so an old
diagnosis is hidden until the next outcome. The retry SQL needs no change.

### 7. Web (`apps/web`)

- New `apps/web/src/components/video/MetaDiagnosis.tsx`: a `<details data-testid="meta-diagnosis">` with summary
  "Meta's answer" (the network label is fine). The body is a small definition list: stage, HTTP status, error type /
  code, message, fbtrace id, container status_code / status. Below it, the body in a `<pre class="whitespace-pre-wrap
  break-all text-xs">`. It is text only and needs no hover, so it works on touch (same principle as `RerenderNotice`).
- Render it in `VideoReview.tsx` inside the `video-shares` `<li>` (after the error / `RerenderNotice`, l. 429–443) when
  `s.metaDiagnosis` is set. Also render it under each `RerenderNotice` in `QueueCalendar.tsx` l. 332, or inside
  `RerenderNotice` itself, which covers both places at once. Pick one, but make sure a failed share without
  `fileRejection` (for example a `final` processing ERROR) shows it in `VideoReview`.
- Web unit test in `apps/web/src/test/video-panel.test.tsx` (or a new small test): a share with a diagnosis shows the
  type, the status_code and the body.

## Acceptance criteria → design

| Acceptance criterion | Where |
|---|---|
| 15 MB Instagram → 4 chunks, offsets 0/4/8/12 MB, `file_size` on each | §1 helper; client test with a 15 MB temp file, router answering `video_status.uploading_phase.bytes_transferred` = expected |
| Offset mismatch resumes; exceeding the limit gives `DestinationError` | §1 resume map; test (b): after chunk 2 report 6 MB once → next POST `offset: 6291456`, completes. Test (c): always report 4 MB → rejects `DestinationError` `code: 'upload_offset'` |
| Facebook 15 MB chunked | §3; router answers `status.uploading_phase.bytes_transfered` (one-r spelling, to cover the parser) |
| Mocked ProcessingFailedError: diagnosis has the body + container status_code/status, no token | §3/§4: client test asserts `err.diagnosis` has `errorType`, `debugInfo`, `container.statusCode/status`, and `JSON.stringify(err.diagnosis)` / `err.message` do not contain `the-token`. Put a URL with `access_token=the-token` in the mocked body to exercise redaction. Worker test in `apps/server/test/video-destinations.test.ts` (DB-backed): a `FakeDestinations` step `igfile` that throws with a diagnosis → `social_shares.detail.metaDiagnosis` stored next to `fileRejection`, and the DTO exposes it |
| Diagnosis visible in the video post UI | §6 DTO + §7 component + web test |
| < 4 MB → one request; existing tests pass | §1 skips the status query for a single whole-file request; status-query failures (the existing routers answer 599 or no field) are treated as "not reported". The existing 200 KB tests see exactly one rupload POST with `offset: '0'` |
| Prod: retry of e7b8b8be accepted, or failed with the full diagnosis shown | Tester or owner after deploy |

## Risks

1. **Meta may not accept a partial body.** Nothing official confirms a 2xx for a chunk shorter than `file_size`. If
   Instagram answers the first chunk with an error, the diagnosis captures it, and the prod criterion explicitly
   accepts "fails with the full Meta response". This is what GWP-111 needs. Facebook is the bigger regression risk,
   because it accepts 14.8 MB in one request today. **Watch the first Facebook short after deploy.** If it fails at the
   upload step, the quickest mitigation is to send Facebook as one chunk (pass `Infinity`). That is a one-line change,
   but leave it for the owner to decide: the card asks for chunking.
2. **Status lag:** `bytes_transferred` might lag right after a chunk. A lower value triggers a resume POST from that
   offset, which Meta accepts by protocol, and the per-chunk limit of 3 bounds it.
3. **Token leaks:** the status and publish URLs carry `access_token`, and the upload carries `OAuth <token>`. Only
   response bodies and selected fields go into the diagnosis, all through `redact()`. The test asserts the token is absent.
4. **Request count:** up to 4 extra Graph GETs per Instagram upload, plus one per failure. This is negligible against the
   rate limits.
5. **Existing worker tests** in `video-destinations.test.ts` assert `detail` shapes in a few places. The additive
   `metaDiagnosis` key should not break `toEqual` assertions unless a test asserts the full `detail`. Check
   l. 540–640.

## Assumption the builder must report

What Meta returns for a partial ig-api-upload chunk is not documented. The design assumes `2xx` with
`{"success":true,…}` and no offset in the body, and confirms the offset with `video_status.uploading_phase.bytes_transferred`.
Facebook's equivalent is `status.uploading_phase.bytes_transfered`. The prod retry of e7b8b8be settles it.

## Out of scope

- The transcode fallback and the Desk item (GWP-111).
- YouTube, X, LinkedIn, Bluesky and TikTok.
- The publisher image.
- New dependencies.
- No E2E spec mentions Instagram, so no E2E change is needed.
