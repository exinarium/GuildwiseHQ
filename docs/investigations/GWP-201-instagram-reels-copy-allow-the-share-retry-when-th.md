# GWP-201: Instagram Reels copy: allow the share retry when the copy was made but the share failed

Backlog item: 01de605a-c921-4d03-a575-14a3db608c76 (GWP-111).

## Question

An Instagram share can fail after the strict Reels copy was made (`detail.igFallback.status = 'made'`). A manual
retry of that share answers `409 needs_rerender` ("it needs a new render"), but the sweep's own message for one of these
failures says "the Instagram Reels copy is gone; retry the share". Which states should the retry allow, how should a
retry go on when the copy file is gone, and what has to change in the web UI? A file Instagram really refused must still
never be sent again (the GWP-255 rule).

## Findings

### 1. Every `made` failure reaches the 409 today, not only some of them

The planning note asked whether the "deadline passed" and "non-file final error" cases reach the gate at all, since the
gate needs a `fileRejection` on the same file. They do, because of how the copy is saved:

- When Instagram refuses the original with `ProcessingFailedError` (kind `file`) and the file meets the Reels rules, the
  catch in `runDestination` (`apps/server/src/video/sweep.ts:1222-1281`) builds
  `rec = { kind: 'rejected_compliant', artifact: <original fp>, rejections: 1, check }`, makes the copy and saves
  `igFallback = record('made')` **together with** `fileRejection: rec`:
  - the normal path writes both at l.1276-1281 (share back to `pending`);
  - the "deadline right after the copy" path (l.1270-1272) calls `fail(..., rec)`, which writes `fileRejection: rec`
    and the `detail` that already holds the new `igFallback`.
- On every later run `detail` is read back whole (l.883), so `fileRejection` (same artifact, `rejected_compliant`) and
  `igFallback` (`made`) are still there whatever makes the copy's attempt fail:
  - the copy file is missing → `fail('the Instagram Reels copy is gone; retry the share', false)` (l.993);
  - a non-file `final` error, or a bounded `retry` that ran out (Graph 100 / transient) → l.1302-1311;
  - the backoff runs past the deadline (`gave up 6 hours after the slot`) → same lines;
  - "still processing 12 hours after the slot" (l.965-966);
  - Instagram refused the Reel because of its cover (l.1290-1300);
  - the deadline passed right after the copy was made (l.1270-1272).
- `retryShare` (`apps/server/src/commands/video-posts.ts:1537-1561`) then sees `rej` for the same file and `fb` with
  status `made`:
  `sameFileRetry = rej?.kind === 'rejected_compliant' && (!fb || fb.status === 'transcode_failed')` is `false`, so
  the second gate (l.1554) throws `409 needs_rerender`.

So **all** of these cases hit the 409 today, and all of them are cases where the copy was never refused as a file.

### 2. A real refusal of the copy is a different state

When Instagram refuses the copy with kind `file` (l.1148-1168), the sweep sets `igFallback.status = 'refused'`, raises
the manual-post Desk item and fails with `fileRejection { kind: 'rejected_compliant', rejections: 2 }`. `retryShare`
catches that in its **first** gate (l.1549, "Instagram refused this video and its Reels copy…"). This gate does not
depend on `sameFileRetry`, so it stays as it is if `made` is allowed. That gives AC 5 (the copy's file rejection still
answers 409) with no new code.

### 3. What a retry with `made` does in the sweep today

The retry SQL (l.1573-1585) for Instagram drops `dest` (the container progress), sets `retryAt` (a new 6-hour window)
and keeps `igFallback` (it drops it only for `transcode_failed`). On the next run the pre-send (l.989-995):

- **the copy file exists** → `sendFile` = the copy. The original is not sent. This is exactly what AC 1 wants, and it
  needs no change in the sweep;
- **the copy file is gone** → the same "copy is gone; retry the share" failure again. A retry can never get past it, so
  the share is stuck.

### 4. When can the copy be gone while the original is still there?

`cleanupReelsCopies` (l.1380-1425) keeps a `made` copy while the share is `pending`/`posting` and the render is current,
approved and not purged. Once the share has **failed** it removes the copy when the render is purged or superseded, the
post is not approved, or the copy is 14 days old. If the render was purged, the original is gone too: `retryShare` then
queues the same revision again (`!art.video`), which gives a new fingerprint, so neither `rej` nor `fb` matches and the
new file goes through the pre-flight check as today. That leaves two causes: the 14-day expiry and a file removed outside
the app (the volume). Both are rare, but the card requires them to work.

### 5. Web

`needsRerender()` (`apps/web/src/components/video/RerenderNotice.tsx:6-15`) is true for
`fileRejection === 'rejected_compliant'` with any `reelsCopy` except `transcode_failed`. That includes `made`, so the
queue (`QueueCalendar.tsx:288`, `if (refused) return null`) hides `retry-instagram` and shows "Instagram needs a new
render". `VideoReview.tsx:462-477` shows "needs re-render" and the notice in the same way. `useRetryShare`
(`apps/web/src/api/queries/video.ts:185`) only posts the request and needs no change.

`ReelsCopyLine` says "Sending a Reels copy to Instagram" for `made` even when the share has failed, which is misleading
on a failed row.

### 6. Audit

`retryShare` already calls `auditRetry(ctx, postId, 'upload', by)` for every accepted retry (l.1586). The new allowed
case goes through the same line, so AC 4 needs no change and no new `what` value.

## Options for "the copy is gone"

| | Mechanism | Effect | Verdict |
|---|---|---|---|
| A | `retryShare` drops `igFallback` when the copy is missing (the app checks `existsSync` as `reelsCopyOf` does) | The sweep has no `fb`, sees a `rejected_compliant` record and sends the **original** again. Instagram refuses it again, and only then is the copy made | Rejected: it sends a file Instagram already refused (against the GWP-255 constraint), wastes an upload and a refusal, and the app server's view of the worker's volume decides |
| B | `retryShare` sets `igFallback.file = null` as a "make it again" marker, and the sweep makes the copy | Same sweep change as C, plus one more write | Not needed: the sweep already treats `file = null` and a missing file the same way |
| **C** | **The sweep's pre-send makes the copy again from the original when `fb.status === 'made'` and the copy is missing, then sends it** | The retry is accepted. The next run makes the copy (one transcode) and sends it. The refused original is never sent again | **Recommended** |

Option C also covers a copy that goes missing while the share is still pending: it is made again instead of the share
failing. The worker owns the volume (the app's view of it is read-only), so the worker is the right place to decide that
the file is missing.

## Recommendation and design

### A. `apps/server/src/commands/video-posts.ts`: `retryShare` gate

Allow a same-file retry while the copy has only been made (not refused):

```ts
// a file that meets every rule may be tried again while its Reels copy was not refused: with no copy tried, or after a
// failed transcode, the retry makes the copy again (one transcode per attempt); with a copy made, the retry sends the copy
// (the worker makes it again first when it is gone)
const sameFileRetry =
  rej?.kind === 'rejected_compliant' &&
  (!fb || fb.status === 'transcode_failed' || fb.status === 'made');
```

- The `refused` gate (l.1549) stays above it and unchanged. `accepted` keeps answering 409 (it cannot occur on a failed
  share anyway).
- The retry SQL stays as it is: `igFallback` is dropped only for `transcode_failed` (`$5`). For `made` it is kept, so
  the sweep sends the copy. `dest` is dropped (a new container for the copy), `retryAt` opens a new window, and
  `fileRejection` is kept.
- `auditRetry(ctx, postId, 'upload', by)` stays as it is.
- Update the JSDoc above `retryShare` with one sentence: an Instagram share whose Reels copy was made is retried with the
  copy.
- Non-Instagram destinations: `rej`/`fbRaw` are `undefined` for them, so nothing changes.

### B. `apps/server/src/video/sweep.ts`: make the copy again in the pre-send

1. **Extract the copy step** from the catch (l.1228-1259) into a local helper inside `runDestination`, so the catch and
   the pre-send share it:

   ```ts
   /** Makes the strict Reels copy of `src` next to it; `why` is set when it could not be made or fails the check. */
   const makeCopy = async (
     src: string,
     fp: FileRejection['artifact'],
     original: IgFallback['original'],
   ): Promise<{ fb: IgFallback; why: string; copyFile: string }> => {
     const copyFile = join(dirname(src), REELS_COPY_NAME);
     await beatHeartbeat(ctx, 'publish', { busy: 'transcode' });
     let made: ReelsCopyResult | null = null;
     let why = '';
     const beat = setInterval(() => { void beatHeartbeat(ctx, 'publish', { busy: 'transcode' }).catch(() => undefined); }, 30_000);
     try {
       made = await reelsCopy(src, copyFile);
       if (!made.check.passed) why = made.check.failed.map((f) => f.message).join('; ');
     } catch (e) {
       why = (e instanceof Error ? e.message : String(e)).slice(0, 300);
     } finally {
       clearInterval(beat);
     }
     await beatHeartbeat(ctx, 'publish', { busy: 'post' });
     if (made && why) await rm(copyFile, { force: true });
     const status: IgFallback['status'] = made && !why ? 'made' : 'transcode_failed';
     return {
       why: status === 'made' ? '' : why || 'the Reels copy could not be made',
       copyFile,
       fb: {
         artifact: fp,
         file: status === 'made' ? relative(ctx.config.videoDir, copyFile) : null,
         status,
         at: now.toISOString(),
         bytes: made?.bytes ?? null,
         // … videoKbps, passes, sizeOk, audioVideoDeltaS, warnings, check: the same fields as record() today
         original,
       },
     };
   };
   ```

   The catch keeps its current behaviour and messages (`transcode_failed` → "Instagram refused the file and the Reels
   copy could not be made: …"; the deadline check; `made` → pending). This is a refactor only, and the existing tests
   (`video-destinations.test.ts` "a file that meets every rule…", "a copy that cannot be made…") must pass unchanged.

2. **Pre-send** (replace l.989-995):

   ```ts
   if (fb?.status === 'made') {
     // Instagram refused the original: it gets the strict Reels copy, and only Instagram
     let copy = fb.file ? artifactPath(ctx, { copy: fb.file }, 'copy') : null;
     let use = fb;
     if (!copy || !existsSync(copy)) {
       // the copy was removed (kept 14 days after a failure): make it again from the original, never send the original
       const again = await makeCopy(file, fp, fb.original);
       if (again.why) {
         detail.igFallback = again.fb; // transcode_failed: the owner's retry may try once more
         const text = `the Instagram Reels copy was gone and could not be made again: ${again.why}`.slice(0, 480);
         return void (await fail(text, true, rej ? { ...rej, error: text } : undefined));
       }
       use = again.fb;
       detail.igFallback = use;
       await save(); // the new copy is on record before it is sent, so the clean-up can always find it
       copy = again.copyFile;
       ctx.log.info({ postId: post.id, bytes: use.bytes }, 'made the Instagram Reels copy again');
     }
     sentCopy = use;
     sendFile = copy;
     ig.fb = use; // the catch must see the copy that was sent
   }
   ```

   Notes for the builder:
   - `ig = { file, fp, rej, fb }` is assigned just above. Update `ig.fb` (or build `ig` after this block) so the catch's
     `sentCopy` path (copy refused → `refused` + Desk item) uses the new record. `sentCopy` is what the catch reads, so
     setting it to `use` is the important part.
   - `fail(text, alert, rejection)` writes `detail` only when a `rejection` is passed. Pass the existing `rej` so the
     `transcode_failed` record is saved. `rej` always exists in this state (see Finding 1), but guard it anyway. If it
     is missing, write `detail` with `setShare('detail=$4::jsonb', …)` first.
   - After a `transcode_failed` here, the existing rule applies: the gate allows the retry and drops `igFallback`. The
     next attempt then sends the original, as the transcode_failed path already does (GWP-111 design, section 3). This
     card does not change that.
   - Remove the "the Instagram Reels copy is gone; retry the share" message. It can no longer happen. Rows that already
     failed with it are handled by the retry (gate A plus this re-make).
   - Keep `existsSync`/`artifactPath` for the copy exactly as today (resolved under `videoDir`).

3. No change to `cleanupReelsCopies`: a re-made copy is `made` on a pending share, so it is kept. Once the share is sent
   or failed, it follows the same rules as before.

### C. `apps/web`

- `apps/web/src/components/video/RerenderNotice.tsx` `needsRerender`: use the same rule as the server. A
  `rejected_compliant` file needs a re-render only when its copy was refused (or accepted):

  ```ts
  (s.fileRejection === 'rejected_compliant' &&
    !!s.reelsCopy &&
    (s.reelsCopy.status === 'refused' || s.reelsCopy.status === 'accepted')) ||
  ```

  Update the comment: "a file that meets the rules can be retried while its Reels copy was not refused (the retry makes
  or sends the copy)". With this change `QueueCalendar` shows `retry-instagram` (and `rerender-instagram`) for a `made`
  failure, and `VideoReview` shows the status and error instead of "needs re-render". No change to
  `QueueCalendar.tsx` or `useRetryShare` is needed beyond this function.
- `ReelsCopyLine`: for `made` on a **failed** share, say "A Reels copy is ready; Retry sends it to Instagram" (or, when
  `!downloadable`, "Retry makes the Reels copy again and sends it"). Keep "Sending a Reels copy to Instagram" for
  pending/posting. It is a small wording change. The point is that no text on a `made` failure should say a new render
  is needed.

### D. Docs

`docs/BLOG-API.md` (paragraph "Instagram refusing the file", about l.581-592): add one sentence. A share that failed
after the strict Reels copy was made (deadline, a non-file error, cover refusal) can be retried with Retry: the copy is
sent, and it is made again first if it was removed. Only a copy that Instagram refused too (or a file that fails the
rules) answers `409 needs_rerender`.

## Acceptance criteria → design → tests

The server tests go in `apps/server/test/video-destinations.test.ts`, next to the existing Reels copy tests
(l.759-1020). It already has `setup`, `tick`, `copy.calls`, `igFiles()`, `dest.script.instagram`, `reels.next`, `share()`
and `api()`. These are DB-backed integration tests (the testers run them). The web test goes in
`apps/web/src/test/reels-copy-ui.test.tsx`.

| AC | Design | Test |
|---|---|---|
| 1 `made`, copy present: retry 200, next send uses the copy | Gate A. The sweep already sends the copy | Script `['igfile', 'final', 'ok']`, `reels.next = passedCheck`: first tick → the copy is made, the copy is sent → `final` → failed. `POST …/shares/instagram/retry` → 200. Tick → `sent`, `igFiles().at(-1)` matches `/instagram-reels\.mp4$/`, `copy.calls === 1`, `igFallback.status === 'accepted'` |
| 2 `made`, copy gone: retry 200, the copy is made again before sending | Gate A + sweep B.2 | As above, then `rmSync(join(videoDir, igFallback.file))` before the retry (or set the share by SQL to `failed` with the "copy is gone" error). Retry → 200. Tick → `copy.calls === 2`, the last Instagram payload is the copy (no payload of `short.mp4` after the retry), `sent`. Plus: the copy cannot be made again (`copy.fail = true`) → failed with "could not be made again", `igFallback.status === 'transcode_failed'` |
| 3 deadline right after the copy: retry allowed | Gate A | Make the copy step pass the deadline (advance `t.clock` inside the `copy` stub, or set `slot_at` so that `now + 60s > deadline`): failed "gave up 6 hours after the slot", `igFallback.status === 'made'`. Retry → 200. Tick → sent with the copy |
| 4 non-file final error on the copy upload: retry allowed | Gate A | Covered by test 1 (`final` on the copy). Add an `igtransient` ×4 (exhausted) variant if it is cheap |
| 5 the copy's file refused: still 409 | `refused` gate unchanged | The existing test "when Instagram refuses the copy too…" (l.780-811) must stay green: 409 `needs_rerender`, message matches `/Reels copy/` |
| 6 none / `transcode_failed` unchanged | Gate A keeps both | The existing tests "a copy that cannot be made…" (l.939) and "a file refused twice before the copy existed…" (l.958) and "retrying a failed Instagram share that was not a file rejection…" (l.1013) must stay green. Non-Instagram: the existing Bluesky/X retry tests |
| 7 audit + UI | `auditRetry` unchanged; `needsRerender` C | Server: after the accepted retry in test 1, the post stream has a `VideoRetryRequested` `{ what: 'upload' }` event. Web: in `reels-copy-ui.test.tsx`, `needsRerender(share({ fileRejection: 'rejected_compliant', reelsCopy: copy('made') }))` is `false`, `refused` is still `true`, `accepted` is `true`; and the `ReelsCopyLine` wording for `made` + `failed` |

If the shared test DB is slow or contended, the builder runs the web unit test and `tsc`, and leaves
`video-destinations.test.ts` to the tester with the list above.

## Risks and traps

- **GWP-255 rule.** The original is never sent again after a copy was made: the re-make in B.2 takes the place of
  sending the original, it does not happen as well. A test for AC 2 must assert there is no `short.mp4` payload after
  the retry.
- **Refactor of the copy step.** Moving the transcode into `makeCopy` must keep the catch's messages, the deadline
  check (l.1270), the `VideoFileChecked 'reels_copy'` event (it stays in the catch, not in the helper) and the heartbeat
  handling exactly as they are.
- **Persist before sending.** Without `save()` after the re-make, a crash during the upload would leave a copy file
  that `cleanupReelsCopies` cannot find (it finds copies through `igFallback.file`).
- **A non-file `final` that is really about the file.** Instagram's "invalid media" errors are `final`, not `file`
  (`destinations.ts:507-547`). A copy refused that way can now be retried with the same copy. This is the same rule
  that already applies to the original (a `final` on the original allows a retry), and the card asks for it. The retry
  is manual and each one costs only one attempt.
- **Merge order with GWP-199.** GWP-199 changes `artifactPath`/library resolution in the same files. The builder does
  GWP-199 first. Here, `makeCopy` must put the copy wherever the catch puts it after GWP-199 (today
  `join(dirname(ig.file), REELS_COPY_NAME)`). If GWP-199 makes a library `file` a temporary download, check that the
  copy for a library post still lands under `videoDir` (the clean-up and the download route resolve it there).
- **Web wording.** `needsRerender` is also used by `VideoReview` and `rerenderShares` in `QueueCalendar`. After the
  change, a `made` failure shows the plain Retry button plus "Render again and retry" (from `canRerender`). That is
  intended: both are valid.

## Files to change

- `apps/server/src/commands/video-posts.ts`: `sameFileRetry`, the `retryShare` JSDoc.
- `apps/server/src/video/sweep.ts`: the `makeCopy` helper, the pre-send re-make, removal of the "copy is gone" message.
- `apps/web/src/components/video/RerenderNotice.tsx`: `needsRerender`, `ReelsCopyLine` wording.
- `apps/server/test/video-destinations.test.ts`, `apps/web/src/test/reels-copy-ui.test.tsx`: tests above.
- `docs/BLOG-API.md`: one sentence.

No migration, no shared schema change, no route change (`routes/video-platform.ts` just calls `retryShare`).
