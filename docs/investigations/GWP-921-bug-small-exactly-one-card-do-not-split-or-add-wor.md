# GWP-921: the DevOps card fence restart after a repair stamps its start time too late

## Question

During a DevOps shift the runner compares every card worktree with a snapshot and puts back what changed. A worktree
that another shift held since the fence start time (`cardFence.startedAtMs`) is skipped (`usedSince` in
`apps/runner/src/adapters/sandbox-placeholders.ts`). After a repair, `fenceRefresh` in
`apps/runner/src/shifts/supervisor.ts` takes the new snapshot first and stamps the start time only after it. On a full
machine the snapshot takes 14 to 22 s. Another card's shift that moves its branch and releases its worktree in that time
is then judged as a DevOps change and put back (seen live: APP-18 moved from 8adb5b4 back to c916b92).

What must change, and do the other places that start or renew the fence have the same fault?

## Findings

### The fault (`supervisor.ts` ~4991)

```ts
fenceRefresh: async () => {
  if (!s.cardFence) return;
  s.cardFence.before = await snapshotCardWorktrees(this.deps.paths.worktrees);
  s.cardFence.startedAtMs = Date.now() + 1;
},
```

`snapshotCardWorktrees` reads the worktrees one after another (`card-fence.ts:126`). When worktree B is read early
(old tip), and another shift then holds B, moves its branch and releases it (`worktreeLastUse[B] = X`) before the
snapshot ends, the start time becomes `end + 1 > X`. `usedSince(B, start)` is false, the new tip differs from the
baseline, and `enforceCardFence` reverts it. A worktree that is still held at check time is always skipped
(`worktreeUsers.size > 0`); only a hold that was taken *and released* inside the snapshot is lost. That is exactly a
shift end, a commit under `withWorktreeHeld`, or the runner's sign-off.

### Why the `+ 1` exists

`runRepair` (`apps/runner/src/devops/repair/service.ts:278-309`) holds the card worktree with `withWorktreeHeld`; the
release stamps `worktreeLastUse[W] = R`. Only then, in the outer `finally`, does it call `fenceRefresh`. `usedSince`
compares with `>=`, so a start time equal to `R` (same millisecond) would count the repair's own expired hold as
"used since" and the fence would skip W, hiding later hand edits by DevOps in W. `+ 1` makes `start > R`.

With the new order the start time is read after the release (the refresh is called after the release), so `t >= R`;
`t + 1 > R` keeps the effect.

### The reference (`prepareDevopsShift`, ~4448-4452) is already correct

`const t1 = Date.now();` then the snapshot, then `startedAtMs: t1`. No `+ 1` is needed there: no runner hold of its
own ends right before it.

### The other places that start or renew the fence

| Place | What it does | Same fault? |
| --- | --- | --- |
| `checkCardFence` (supervisor.ts ~8482), renewal after a refusal | Renews `fence.before` only; `startedAtMs` stays the original, earlier time. | **No, already correct.** A hold released during the renewal snapshot is at or after the old start, so `usedSince` is true and the worktree is skipped. |
| `applyConflictFf` (supervisor.ts ~8705), renewal after the runner's conflict move | Renews `s.cardFence.before` only; `startedAtMs` untouched. | **No, already correct**, same reason. |
| `ChatManager.fenceStart` (chat.ts ~1038-1048) | `const startedAtMs = Date.now();` before the snapshot. | **No, already correct** (it was fixed in GWP-453 section 3). |
| `prepareDevopsShift` | Reference, start time before the snapshot. | Correct; do not touch. |

`fenceRefresh` is the only place that moves `startedAtMs` forward after a snapshot, so it is the only fix.

Out of scope, noted only: `checkCardFence` renews its baseline after a refusal while the DevOps agent may still be
running; a change DevOps makes during that renewal snapshot can land in the baseline. That is not the start-time fault
and the card forbids other fence changes; not touched.

## Options

1. **Inline reorder** in the supervisor closure (`const t = Date.now();` before the snapshot, `startedAtMs = t + 1`
   after). Smallest diff, but the closure sits inside `repairRpc`'s deps object; a test would need a full supervisor
   harness driving `aom repair` through a scripted agent, with a slow snapshot injected by `vi.mock`. Heavy and brittle.
2. **Reorder plus a tiny exported helper** `restartCardFence(fence, snapshot)` in `card-fence.ts`, called by the
   closure. Same behaviour, and the ordering becomes unit-testable with an injected slow snapshot, including through the
   real `runRepair` hold/release (`repair-actions.test.ts` fixture). No refactor of the fence.
3. **Drop the `+ 1` and wait one clock tick** before reading `t` (guarantees `t > R` with no blind millisecond). Adds a
   timer to every repair and makes fake-clock tests harder. The remaining blind spot of option 1/2 is a release by
   another shift in the very millisecond `t` was read, against a 14-22 s window today. Not worth it.

## Recommendation

Option 2.

## Design

### `apps/runner/src/devops/card-fence.ts`: new helper (next to `snapshotCardWorktrees`)

```ts
/**
 * Restarts a DevOps card fence (after a repair released its worktree hold). The start time is read before the snapshot,
 * as at the shift start: another shift that holds and releases a worktree while the snapshot runs counts as "used
 * since" and is not judged. The 1 ms keeps the repair's own hold, released before this call, from counting as "used
 * since" (usedSince compares with >=), so a later DevOps change in that worktree is still refused.
 */
export async function restartCardFence(
  fence: { before: CardWorktreeSnapshot; startedAtMs: number },
  snapshot: () => Promise<CardWorktreeSnapshot>,
): Promise<void> {
  const startedAtMs = Date.now() + 1;
  fence.before = await snapshot();
  fence.startedAtMs = startedAtMs;
}
```

Notes:
- `startedAtMs` is assigned only after the snapshot resolves, together with `before` (as today): a fence check that runs
  while the refresh is still snapshotting keeps the old, consistent pair. Do not assign it before the `await`.
- If the snapshot throws, neither field changes (today's behaviour; the caller already does `.catch(() => {})`).
- The snapshot is a parameter, so the supervisor passes its own imported `snapshotCardWorktrees` (the `vi.mock` seam in
  `devops-accept-early.test.ts` keeps working) and tests pass a slow one.

### `apps/runner/src/shifts/supervisor.ts` ~4991

```ts
fenceRefresh: async () => {
  if (!s.cardFence) return;
  await restartCardFence(s.cardFence, () => snapshotCardWorktrees(this.deps.paths.worktrees));
},
```

Add `restartCardFence` to the existing import from `../devops/card-fence.ts` (~line 209). Optionally update the doc
comment of `fenceRefresh` in `apps/runner/src/devops/repair/types.ts:126` ("start time taken before the snapshot, after
the hold is released").

No change to `checkCardFence`, `applyConflictFf`, `prepareDevopsShift`, `chat.ts`, `usedSince`, `enforceCardFence`.

### Tests (new file `apps/runner/test/devops-card-fence-refresh.test.ts`)

Use the layout of `repair-actions.test.ts` `fixture()` (two card worktrees `wtRoot/GWP-abc/GWP-1` and `GWP-2` from the
same clone) and `runRepair` with `worktree-reattach` (detached HEAD, as in the existing "restarts the fence after a done
repair" test). Build the fence like the supervisor does:

```ts
const fence = { before: await snapshotCardWorktrees(wtRoot), startedAtMs: Date.now() };
const check = () => enforceCardFence({ root: wtRoot, before: fence.before, shiftId: 'devops-1',
  usedByOthers: (p) => usedSince(p, fence.startedAtMs) });
f.deps.fenceCheck = async () => ((await check()).length ? 'refused' : null);
f.deps.fenceRefresh = () => restartCardFence(fence, slowSnapshot);
```

Deterministic clock: `vi.spyOn(Date, 'now').mockImplementation(() => clock)` with a `let clock` the test advances by
hand (`holdWorktree`/release and the helper both read `Date.now()`). Restore in `afterEach`. No real waits.

1. **Slow refresh, other shift (AC2, AC5).** `slowSnapshot` = take the real snapshot (it reads GWP-2 at its old tip),
   then, "while it still runs": `clock += 5`; `const rel = holdWorktree(gwp2, 'shift-other')`; commit in GWP-2;
   `rel()`; `clock += 5`; return the snapshot. Run the repair on GWP-1 (triggers the refresh). Then `check()`:
   expect `[]`, GWP-2 HEAD is the new commit (not moved back), GWP-2 clean. On the old order (snapshot then
   `Date.now() + 1`) the start is 10 ms after the release and GWP-2 is reverted: the test fails.
   Also a direct unit variant without `runRepair` (call `restartCardFence` with the slow snapshot) is fine as a second
   `it`, asserting `fence.startedAtMs` equals the clock at the call + 1.
2. **DevOps change after the refresh, in the repaired worktree (AC3, AC6).** Keep `clock` frozen through the repair and
   the refresh, so the repair's release time `R` equals the refresh's read time `t` (the worst case). After
   `runRepair` returns, `clock += 5`, commit (or write a tracked file) in GWP-1 without any hold, then `check()`: one
   finding for GWP-1, reverted, HEAD back at the post-repair tip. Without the `+ 1` (start = `t` = `R`),
   `usedSince(GWP-1)` is true and nothing is refused: the test fails, proving the effect is kept.
   Add the same assertion for the other worktree GWP-2 (a DevOps change there after the refresh is refused too).
3. Optionally (cheap) a supervisor-independent assertion that `restartCardFence` leaves `before`/`startedAtMs` unchanged
   when the snapshot rejects.

Existing tests to run (unit, in `apps/runner`): `devops-card-fence*.test.ts`, `repair-actions.test.ts`,
`devops-accept-early.test.ts`, and the chat tests; then the runner suite.

## Risks

- **Blind millisecond.** A release by another shift in the same millisecond as the read of `t` is still missed (as
  before, but the window shrinks from the whole snapshot to 1 ms). Accepted; see option 3.
- **Wider skip set.** Worktrees used by another shift during the refresh snapshot are now skipped until the next
  refresh, exactly as during the shift's first snapshot. That is the documented rule; no refusal changes for DevOps'
  own work outside such worktrees.
- **Fake clock.** Spy only on `Date.now` (not on timers), so git child processes and `runRepair`'s timers behave
  normally.

## Acceptance criteria → design

| Criterion | Covered by |
| --- | --- |
| `fenceRefresh` stamps from a time read before the snapshot | `restartCardFence` + supervisor call |
| Another shift's hold/release + branch move during the refresh is not reported or moved | Test 1 |
| The repair's expired hold does not hide a later DevOps change in that worktree | `+ 1` in the helper; Test 2 |
| checkCardFence, applyConflictFf, ChatManager.fenceStart checked and recorded | Findings table above; repeat it in the PR/completion note: all three already correct, not changed |
| Slow-snapshot test that fails on the old order | Test 1 (controllable clock) |
| Later DevOps change still refused, including in the repaired worktree | Test 2 |
| Existing runner tests pass, no other refusal change | Only the refresh closure changes; suites listed above |
| Branch from / merge into release/guildwise2.0 | Card branch is based on release/guildwise2.0 |
