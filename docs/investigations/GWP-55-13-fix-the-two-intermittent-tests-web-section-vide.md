# Fix the two intermittent tests: web section-videos and runner storage-service-scan

## Question

`apps/web/src/test/section-videos.test.tsx` and `apps/runner/test/storage-service-scan.test.ts` fail CI by chance
and pass on a re-run (1.10.2 Known issues). Why do they fail, and how do we make them deterministic without
retries, longer timeouts or weaker assertions?

## Reproduction (design stage, on the base commit `fc34815a`)

Each test file ran alone, as many parallel `vitest run <file>` processes (a 16-CPU workstation that already had a
load average of about 10). The parallel processes are the CPU load. An idle single run passes every time.

| Test file | Runs | Load | Failed | Failure |
|---|---|---|---|---|
| runner `storage-service-scan.test.ts` | 48 | 16 parallel | 2 (4%) | see R1 |
| runner `storage-service-scan.test.ts` | 72 | 24 parallel | 1 (1.4%) | see R1 |
| web `section-videos.test.tsx` | 32 | 16 parallel | 1 (3%) | see W1 |
| both, single idle run | 1 each | none | 0 | |

Every failure in a file had the same message, so each file has one dominant cause. The builder still records the
full numbers the card asks for: 200 runs alone, 200 under load and one run in the workspace suite, for each file.

### R1: runner failure message

```
FAIL  test/storage-service-scan.test.ts > upload scan on > scan failure >
      fails closed: nothing written, nothing quarantined, scan_unavailable, error logged
AssertionError: expected [ Array(1) ] to deeply equal []
 ❯ test/storage-service-scan.test.ts:243:59
```

Line 243 is `expect(readdirSync(join(t.root, 'tmp', 'storage'))).toEqual([]); // spool is gone`.

### W1: web failure message

```
FAIL  src/test/section-videos.test.tsx > a video in a tour card >
      shows only a published section video, and tells the card when it appears
AssertionError: expected last "vi.fn()" call to have been called with [ true ]
- Expected  true
+ Received  false
 ❯ src/test/section-videos.test.tsx:354:19
```

## Findings

### Runner: the result goes out before the spool file is deleted (R1)

`StorageService.reject()` in `apps/runner/src/storage/service.ts` (about lines 1001–1053) ends like this:

```ts
this.answer(t, { error: storageError('scan_unavailable', ...) }); // sends storage.write.result now
this.log(...);
await this.cleanup(t);   // transfers.delete(id), then `await rm(t.file)`: the spool file goes later
```

The test's `send()` helper polls `t.frames` every 10 ms until a `storage.write.result` appears. Then the test checks
at once that the spool folder is empty. The `rm` runs on the libuv thread pool. On an idle machine it is done
before the poll's next 10 ms tick, so the test passes. Under load it is not done yet, so the `<id>.part` file is
still there: `[Array(1)]`.

- This is a test-ordering race, not a product bug. The product sends the answer and then cleans up, in every path
  (`end` success, `fail`, `reject`), and the spool is always deleted. Making the answer wait for the `rm` would
  change runtime behaviour: a slower answer, and no answer at all if `rm` threw. The constraints forbid that.
- The infected test (line 220) makes the same check but does not race. `quarantine()` *renames* the spool file into
  the quarantine folder before `answer()` is called.

There are two more latent races in the same `send()` helper. They did not show up in 120 runs, but they are the
same kind of race and they live in the code the builder rewrites anyway:

1. **The 30 ms sleep between `storage.write.open` and `storage.write.chunk`.** `open()` is async: it awaits
   `fs.open(file, 'wx')`, and for OAuth kinds also a token. It puts the transfer in `this.transfers` only after
   that. `onMessage` silently drops a chunk or end for an unknown transfer id. If `open` takes longer than 30 ms,
   both messages are lost and no result ever comes. The real server does not sleep here: `storage-relay/hub.ts`
   (lines 237–241) waits for the first `storage.write.credit` ("open accepted") or an early result before it sends
   chunk 0. So the test should wait for the same signal.
2. **The capped poll (200 × 10 ms = 2 s) plus `.at(-1)`.** When the cap runs out, `send()` returns the *previous*
   transfer's result, or `undefined`. The test then fails with a misleading assertion or a `TypeError`, and in the
   worst case passes on the wrong result. It should take the result that matches this `transferId`, and wait on
   the event instead of a clock.

The other suspects from the planning note are not causes:
- The keys stub's `exp: Date.now() + 1000` only goes to `seen.claim`, and the stub always returns `true`.
- `mkdtempSync` gives every test its own root, so tests share no temp state.
- The `n` counter only keeps ids unique.
- `deadlineMs: 5000` bounds the scan and the put. A stubbed scan and a local or mocked S3 put are far below it.
- The "real client against nothing listening" case connects to `127.0.0.1:1`. That is an external wait that is
  refused at once, bounded by `timeoutMs: 5000`. Leave it as it is.

### Web: the effect that calls `onShown(true)` has not run when `findBy` returns (W1)

`TourVideo` reports its state from an effect:

```ts
const shown = info !== null && info !== 'none' && !broken;
useEffect(() => { onShown(shown); return () => onShown(false); }, [shown, onShown]);
```

The test does `expect(await screen.findByTestId('tour-video'))...; expect(shown).toHaveBeenLastCalledWith(true)`.

- `setInfo` runs in a promise callback outside `act()` (the stubbed `fetch` chain). React 19 renders that update
  through the Scheduler and runs the **passive effects in a later Scheduler task**, after the DOM commit.
- `findBy*` is `waitFor` plus a MutationObserver. It resolves as soon as the DOM shows `tour-video`. Testing
  Library's `asyncWrapper` (`@testing-library/react/dist/pure.js`, lines 84–104) then drains only one
  `setTimeout(0)`.
- On an idle machine the Scheduler task runs first and the last call is `true`. Under load the timer fires first,
  so the last call is still the `onShown(false)` from the `info === null` render, and the assertion fails.

`tour.test.tsx:374` already handles the same kind of effect-driven callback the right way:
`await waitFor(() => expect(onDrawer).toHaveBeenLastCalledWith(true))`.

The other suspects are not causes:
- `SECTION_VIDEOS` is snapshotted in `beforeEach` and restored in `afterEach`. Vitest isolates modules per file, so
  nothing leaks between files.
- `resetVideoManifest()` clears both `cached` and `failedAt`.
- `vi.unstubAllGlobals()` runs in `afterEach`.
- All other assertions that follow a `findBy` look at render output, not at effects. User-event clicks are wrapped
  in `act`.

The large loop test ("every published video on its three places", 2 s idle) depends on Testing Library's default
1 s `findBy` timeout. It did not fail in these runs, because each `findBy` takes about 20 ms. See Risks.

## Options

| | Runner R1 + latent races | Web W1 |
|---|---|---|
| A. Retry or longer timeout | Forbidden by the card | Forbidden by the card |
| B. Poll for the end state (`vi.waitFor` until the spool is empty) | Condition-based, but still a clock: default 1 s cap. Rejected | |
| C. Reorder the product (cleanup before answer) | Changes runtime behaviour. Rejected | |
| D. Await the real event: a frame waiter for credit/result, plus a test seam that returns a transfer's queued work | **Chosen.** Deterministic, no clock, and it mirrors the server protocol | |
| E. `await waitFor(() => expect(shown).toHaveBeenLastCalledWith(true))` | | **Chosen.** The same assertion, now awaited. Idiomatic and has a precedent in tour.test.tsx |
| F. Wrap in `act()` and flush | | Fragile across React versions. Rejected |

## Recommendation and design

### 1. Runner: `apps/runner/src/storage/service.ts` (test seam only)

Add one public method next to `activeTransfers()`:

```ts
/**
 * The queued steps of one transfer (its end and cleanup included); resolves at once for an id that is not in
 * progress. Tests await it after `storage.write.end` to see the spool cleaned up without polling.
 */
settled(transferId: string): Promise<void> {
  return this.transfers.get(transferId)?.chain ?? Promise.resolve();
}
```

- `t.chain` is what `onMessage` already builds: `t.chain = t.chain.then(() => this.end(t, msg))`. `end()` awaits
  `cleanup()`, and with it the `rm`, on every path: success, `fail`, `reject`, and the early `t.finished` return.
- Call `settled()` **synchronously, right after** `onMessage({ type: 'storage.write.end' })`. At that point the
  transfer is still in the map, because the chained `end` has not started. Once `cleanup` has run, the id is gone
  from the map.
- Nothing calls it at runtime, so runtime behaviour does not change. Do not swallow rejections: an error in `end`
  should fail the test.

### 2. Runner: `apps/runner/test/storage-service-scan.test.ts`

- In `setup()`, add a frame waiter. The `send` dep pushes the frame and then resolves any waiter whose predicate
  matches:

  ```ts
  const waiters: Array<{ pred: (f: Frame) => boolean; done: (f: Frame) => void }> = [];
  const next = (pred: (f: Frame) => boolean) =>
    new Promise<Frame>((done) => {
      const hit = frames.find(pred);
      if (hit) return done(hit);
      waiters.push({ pred, done });
    });
  // send: (type, payload) => { const f = { type, payload }; frames.push(f);
  //   for (const w of waiters.splice(0)) (w.pred(f) ? w.done(f) : waiters.push(w)); }
  ```

  Return `next` from `setup()`. The `{ ...t, svc: t.make() }` restart case keeps working, because `frames` is shared.
- Rewrite `send()` without any sleep or poll:
  1. `onMessage(open)`.
  2. `await t.next((f) => f.payload.transferId === id && (f.type === 'storage.write.credit' || f.type === 'storage.write.result'))`.
     This is the relay's "open accepted or refused" wait. If the frame is a result, return its payload.
  3. `onMessage(chunk)`, `onMessage(end)`, then at once `const done = t.svc.settled(id)`, then `await done`.
  4. `const r = t.frames.find((f) => f.type === 'storage.write.result' && f.payload.transferId === id)?.payload;`
     `expect(r, 'a result for this transfer').toBeDefined(); return r;`

  This assertion is stronger than before: `.at(-1)` could return another transfer's result.
- Add a comment on `send()`. It must say that the helper waits for the credit frame the way the relay does, and
  awaits the transfer's queued steps through `settled()` so the spool checks see the cleanup. It must also say that
  no fixed sleep or poll is used, because the result is sent before the spool file is deleted.
- Do not touch any assertion. Line 243 and line 220 stay as they are; they now hold deterministically.
- Check that the neighbours `storage-scan.test.ts`, `storage-service.test.ts`, `storage-service-grant.test.ts` and
  `storage-service-pdf.test.ts` still pass. They do not use this helper. The `settled()` method is additive.

### 3. Web: `apps/web/src/test/section-videos.test.tsx`

Change line 354 from

```ts
expect(shown).toHaveBeenLastCalledWith(true);
```

to

```ts
// TourVideo tells the card from an effect, which React runs after the commit that findBy saw: wait for it.
await waitFor(() => expect(shown).toHaveBeenLastCalledWith(true));
```

`waitFor` is already imported. Keep the `findByTestId('tour-video')` and `getByTestId('desk-player')` lines.
Production code does not change.

## Acceptance criteria → design

| Criterion | How it is met |
|---|---|
| Failure rate and message before the fix recorded | The table above, plus the builder's 200-run measurements (alone, under load, workspace suite) in the commit message |
| section-videos 500 runs, incl. under load | W1 removed (§3). The builder runs 500 times, including a loaded loop |
| storage-service-scan 500 runs, incl. under load | R1 and the two latent races removed (§1, §2). The builder runs 500 times, including a loaded loop |
| Pass in the full apps/web and apps/runner suites | No shared state touched. The builder runs both workspace suites, unit only |
| 3 green CI runs in a row | After push (runner/owner) |
| Commit message names cause and fix per test | Use the R1 and W1 findings |
| No retry, no longer timeout | None added. The 30 ms sleep and the 2 s poll are *removed* |
| Every assertion kept or stronger; stubs and seams commented | All assertions kept. `send()` gets a stronger per-transfer result check. Comments in §2 and §3 |

## How to measure (for the builder)

Run each file in parallel batches from the repository root, with no `cd`. For example, 16 runs at a time:

```sh
out=$TMPDIR/scan; mkdir -p $out
for r in $(seq 1 13); do for p in $(seq 1 16); do
  pnpm --dir apps/runner exec vitest run test/storage-service-scan.test.ts > $out/r$r-p$p.log 2>&1 &
done; wait; done
grep -L "Tests  17 passed" $out/*.log | wc -l     # failures (section-videos: "Tests  23 passed")
```

Use one process at a time for the "alone" runs, and 16–24 at a time for the "under load" runs. A web batch of 16 at
a time takes a few minutes on this machine. Plan the 500 runs per file at that speed.

## Risks and follow-ups

- **The 1 s default `findBy` timeout in the large web loop test.** It did not fail here. On a much slower CI box it
  could, with `Unable to find an element by: [data-testid="<slug>-player"]`. Do not raise it in this card, because
  of the no-longer-timeout rule. If the 500-run loop shows that failure, report it with the rate and do not tune the
  timeout. A follow-up could set the CPU-bound wait once in `setup.ts` (`configure({ asyncUtilTimeout })`), next to
  the 30 s `testTimeout` that `vite.config.ts` already justifies.
- **Weak "shows nothing" checks.** Several web tests check "nothing rendered" after one or two
  `await Promise.resolve()`. These cannot fail by chance, but they can pass before the chain has settled. This card
  does not need them stronger. A later card could make them so.
- **Overlapping cards.** GWP-64/65/66 touch `storage/pdf.ts`, which `service.ts` imports, but not the write path.
  The `settled()` addition is a small, separate method, so a merge conflict is unlikely.
