# GWP-453: false "DevOps changed a card worktree" alerts for design checkouts the runner removed

## Question

On 2026-12-20 the owner got five "DevOps changed a card worktree: check it by hand" alerts (the `-design` folders of
GWP-430, 422, 405, 406 and 432). Each read `HEAD moved from <sha> to undefined; 1 file(s) changed: (status failed)
(NOT fully reverted)`. In every case the runner's own design clean-up had removed the folder while a DevOps shift was
running. How should the card fence tell a worktree the runner removed from one DevOps changed, without weakening it?

## Findings

### How the fence works today (`apps/runner/src/devops/card-fence.ts`)

- `snapshotCardWorktrees(root)` lists `<root>/<KEY>-<project>/<folder>` entries that hold a `.git` entry
  (`listCardWorktrees`) and records `stateOf()` for each: branch, HEAD, porcelain status, a content tree and ignored
  entries.
- `enforceCardFence()` lists the folders again **at the end** and compares only those. A worktree that is in the start
  snapshot but no longer listed is never looked at.
- A worktree some shift or the runner itself worked in since the fence started is skipped: `usedByOthers(path)`, which
  every caller wires to `usedSince(path, fence.startedAtMs)` (`adapters/sandbox-placeholders.ts`). The runner marks its
  own work with `withWorktreeHeld(path, what, fn)` (REVIEW B1): `ensureWorktree`, `ensureReadOnlyCheckout` and
  `rebaseOntoBase` all hold the path. The record is an in-memory map in the runner process. The DevOps agent cannot
  write it.
- `stateOf()` turns a failed `git status` into `dirty: ['(status failed)']` and a failed `rev-parse HEAD` into
  `head: null`. `revert()` then prints `HEAD moved from ${before.head?.slice(0, 7)} to ${now.head?.slice(0, 7)}`, which
  gives `to undefined`.
- The server (`apps/server/src/commands/devops.ts`, `cardFenceNotice`) raises the Desk alert when a
  `devops_card_worktree` violation contains `NOT fully reverted`.

### Root cause

1. The `-design` folder is the architect's read-only checkout. `ShiftSupervisor` creates it at
   `${paths.worktreePath(...)}-design` with `ensureReadOnlyCheckout` (supervisor.ts ~2198). That call is held, but only
   while the checkout is being made. The design shift never holds this folder: `holdWorktree` is called only for the
   card worktree (~2359).
2. When the design shift ends, its `finally` block calls `removeReadOnlyCheckout(repoPath, path)` (supervisor.ts ~1435).
   This runs `git worktree remove --force`, then `rm -rf`, then `git worktree prune` under the clone's repo lock. It does
   **not** hold the path, so `usedSince` returns false for it.
3. A DevOps fence that is open at that moment lists the `-design` folder while it still has its `.git` file. `git worktree
   remove` deletes the files first and the admin directory last, and the order of `readdir` decides when `.git` goes.
   `stateOf()` then runs while the removal is happening, so its git calls fail: `head: null` and `dirty:
   ['(status failed)']`. `sameTracked` is false, so `revert()` runs, fails, and reports `HEAD moved from X to undefined;
   1 file(s) changed: (status failed)` with `reverted: false`. The server turns that into the alert.

   The same thing happens if the end check runs after a removal that only partly succeeded (the `.git` file is left but
   its admin directory is gone). The worktree is then readable at neither moment, and the text is the same.

### Two more gaps found while reading

- **A worktree that is fully gone is not detected.** `enforceCardFence` iterates only the folders that still exist. So
  "DevOps deleted a card worktree" goes unnoticed today. Acceptance criterion 2 needs this case to raise the alert. Once
  it is added, every runner removal path must be marked as the runner's own work, or the false alert comes back in a
  new form ("gone").
- **The fence start is stamped after the snapshot.** In `prepareDevopsShift` (supervisor.ts ~3536) and in
  `ChatManager.fenceStart` (chat.ts ~949), `startedAtMs: Date.now()` is evaluated after `await
  snapshotCardWorktrees(...)`, and the snapshot can take seconds. Suppose a runner removal starts after the snapshot read
  a folder and finishes before `startedAtMs` is stamped. Its hold then ends before the window opens, so `usedSince` is
  false, and the end check would report the folder as gone. The window must be stamped **before** the snapshot. The
  existing tests already do this (`startedAt = Date.now()` before `snapshotCardWorktrees`).

### All fence entry points go through one function

`ShiftSupervisor.checkCardFence` (used by `endCardFence`, the report check in `submitOnce` ~7174 and the `finally` at
~1430), `applyConflictFf` (it only re-snapshots `before` after the runner's own move) and `ChatManager.fenceEnd` all call
`enforceCardFence` with `usedByOthers: (p) => usedSince(p, startedAtMs)`. A fix inside `enforceCardFence`, plus runner
holds in the removal functions, covers every path (requirement 6) without new parameters at the call sites.

## Options

| | A. Hold the path during every runner removal (reuse `withWorktreeHeld` / `usedSince`) | B. A separate "runner removals" record (new map + `removedByRunnerSince`, passed as a new `FenceInput` field) |
|---|---|---|
| Evidence | Positive: the runner registers the path in its in-process map before it touches the folder, and stamps it when done | Positive, the same kind |
| DevOps can forge it | No (in-memory, runner process only) | No |
| Window scoping | `lastUse >= startedAtMs` or a removal still running; an earlier fence's removal is older than a later fence's start | Needs its own clearing at fence end; several fences can be open at once (chat + shift), so clearing per fence is fiddly |
| Covers removal in progress | Yes (`worktreeUsers` holds the path for the whole removal, lock wait included) | Only if it also tracks "in progress" |
| Call sites to change | None (all already pass `usedSince`) | Three (supervisor ×2, chat) plus tests |
| Fits existing design | Yes: it is exactly REVIEW B1's "the runner's own work is never taken for DevOps's" | A second mechanism next to the first |

**Recommendation: A.** The record is the existing runner-only `holdWorktree` map. It is time-scoped to the fence window,
which meets "cannot exempt a later shift" without a clearing step that would race when fences overlap. It also covers a
removal that is still running when the end check reads the folder.

## Design

### 1. `apps/runner/src/git/worktrees.ts`: the runner marks its removals

- `removeWorktree`: wrap the whole body after `confineAny` in `withWorktreeHeld(path, 'remove', ...)`, so the hold is
  taken **before** `repoOf()` and before waiting for the repo lock:

  ```ts
  const path = confineAny(input.roots, input.path);
  return withWorktreeHeld(path, 'remove', async () => {
    const clone = await repoOf();
    return clone ? withRepoLock(clone, () => removeWorktreeLocked(input, path)) : removeWorktreeLocked(input, path);
  });
  ```
  This covers `sweepWorktrees` (sweep.ts 96, 185), `RunManager.teardown` (manager.ts 781), `Runner.runCommand`
  `worktree.remove` (runner.ts 6112) and integration (integration.ts 32, another root, harmless).
- `removeReadOnlyCheckout(repoPath, path)`: wrap in `withWorktreeHeld(path, 'remove-readonly', ...)` around the existing
  `withRepoLock` block. **This is the `-design` clean-up and the direct cause of the five alerts.**
- `apps/runner/src/git/release-prep-task.ts` `removePrepTaskWorktree`: wrap in `withWorktreeHeld(wt.path,
  'remove-prep', ...)` as well. It lives under the worktrees root as `release-prep-<id>`. Without a hold it could
  produce a "gone" finding once item 2 below exists.
- The removals inside `ensureWorktreeLocked` and `readOnlyCheckoutHeld` are already held by their callers. Nothing to
  change there.

`withWorktreeHeld` is in `adapters/sandbox-placeholders.ts`, which `worktrees.ts` already imports. There is no import
cycle and no new dependency.

### 2. `apps/runner/src/devops/card-fence.ts`: readable state, gone detection, plain text

- `CardWorktreeState` gets `readable: boolean`. `stateOf(path)`:
  - Run `statusLinesWithoutStubs(path)` first. When `!status.ok` (or `.git` no longer exists at `path`), return early
    with `{ readable: false, branch: null, head: null, dirty: [], content: null, ignored: {} }`. Run no further git in a
    folder that is going away, and never produce `'(status failed)'` again.
  - Otherwise `readable: true` and the same fields as today.
- `enforceCardFence(o)`:
  1. `const listed = listCardWorktrees(o.root)`. For each `path`:
     - `before` missing: unchanged (new worktree, unless `usedByOthers`).
     - `if (o.usedByOthers(path)) continue;`: move this check **before** `stateOf(path)`, so a held folder is not even
       read.
     - `now = await stateOf(path)`.
     - `!now.readable`: if `before.readable`, push `gone(path)` (below); `continue`. Never call `revert()` on an
       unreadable worktree.
     - `!before.readable && now.readable`: push `{ path, changed: 'the worktree could not be read when the shift started
       and can be read now, so it was not compared: check it', reverted: false, keptAt: [] }`; `continue`.
     - Otherwise: today's logic, unchanged.
  2. Then, for each `path` in `o.before` that is **not** in `listed`: skip it if `!before.readable` (it was already
     broken at the start) or `o.usedByOthers(path)` (the runner removed it, or a shift used it). Otherwise push
     `gone(path)`.
  3. Each path is judged on its own, as today, so an exempt folder never hides a finding in another one
     (requirement 4).
- `gone(path)`: `{ path, changed: WORKTREE_GONE, reverted: false, keptAt: [] }` with an exported constant:

  ```ts
  /** A card worktree that is missing, or cannot be read, at the end of the shift and that the runner did not remove. */
  export const WORKTREE_GONE = 'the worktree is gone or unreadable at the end of the shift; nothing could be put back';
  ```
  `fenceViolation` already prefixes `${f.path}: ` and appends ` (NOT fully reverted: check it)`, so the owner reads
  `<path>: the worktree is gone or unreadable at the end of the shift; ... (NOT fully reverted: check it)` and the server
  raises its alert exactly as for other unreverted findings. Do not recreate the worktree: the next shift of the card
  does that through `ensureWorktree` (reuse).
- `revert()`: stop printing `undefined`. Add a helper `const sha = (h: string | null) => (h ? h.slice(0, 7) : 'no
  commit')` and use it in the `HEAD moved` line. Once readable/unreadable is handled this is only reached for an unborn
  HEAD, but no path should be able to print `undefined`.

### 3. Fence start stamped before the snapshot

- `ShiftSupervisor.prepareDevopsShift` (supervisor.ts ~3536):
  ```ts
  const startedAtMs = Date.now();
  const before = await snapshotCardWorktrees(this.deps.paths.worktrees);
  s.cardFence = { before, startedAtMs };
  ```
- `ChatManager.fenceStart` (chat.ts ~949): the same reordering.
- `checkCardFence` and `applyConflictFf` re-snapshot `before` but keep `startedAtMs`. Leave them as they are.

### 4. Server

No change. `cardFenceNotice` keys on `devops_card_worktree` and `NOT fully reverted`. A runner removal now produces no
finding, so no violation and no notice. A real "gone" produces a finding with `reverted: false`, which raises the alert
with plain text. The shared API shape is unchanged.

## Risks

- **Hold scope.** `usedSince` skips any folder the runner or another shift touched during the fence. This is the
  existing, documented rule ("a worktree another shift used meanwhile is not judged"). The change only adds the runner's
  removals to it. A DevOps removal of a folder the runner did **not** remove still alerts.
- **Timing in tests.** `usedSince` compares milliseconds with `>=`. The window-scoping test must leave at least a few
  milliseconds between the first fence's runner removal and the second fence's `startedAt`, for example with
  `await new Promise((r) => setTimeout(r, 5))`. Otherwise both stamps can be equal.
- **Gone detection is new behaviour.** A folder that disappears through a runner path that is not held would now alert.
  All removals under the worktrees root are listed above (`removeWorktree`, `removeReadOnlyCheckout`,
  `removePrepTaskWorktree`, and the held `ensure*` paths). The conflict checks worktree lives under
  `<root>/conflict-checks`, outside the worktrees root. The conflict scratch worktree is removed inside
  `applyConflictResolution` only when the branch moved, and `applyConflictFf` then re-snapshots `before`.
- **`CardWorktreeState` gains a field.** Snapshots are kept only in memory (`ActiveShift.cardFence`,
  `ActiveChat.cardFence`). Nothing is persisted, so there is no migration.

## Acceptance criteria → design

| AC | Covered by | Test (vitest, real temporary repos like `devops-card-fence-rework.test.ts`) |
|---|---|---|
| 1. A runner-removed `-design` checkout raises no alert or revert | §1 hold in `removeReadOnlyCheckout`/`removeWorktree`; §2 gone loop skips `usedByOthers` | `startedAt = Date.now()`; `ensureReadOnlyCheckout` a `<root>/TOY-x/TOY-1-design`; snapshot; `removeReadOnlyCheckout`; `fence(...)` → `[]`. Repeat with `removeWorktree` on a card worktree. Also run the end check **while** the removal runs (start `removeReadOnlyCheckout` without awaiting it, then `fence`, then await both) → `[]` |
| 2. A removal the runner did not make still alerts | §2 gone loop | Snapshot; `rmSync(path, {recursive, force})` (and a variant with `git worktree remove --force` run directly by `sh`) → one finding with `changed === WORKTREE_GONE` and `reverted === false`; `fenceViolation` text contains `NOT fully reverted` |
| 3. Real changes are reverted and alerted as today | §2 keeps today's branch for readable states | Existing `devops-card-fence.test.ts`, `devops-card-fence-rework.test.ts` and `chat-card-fence.test.ts` pass unchanged |
| 4. Mixed shift: exactly one alert | Per-path judgement in §2 | Two worktrees plus one `-design` checkout; runner removes the checkout and the test commits a file in worktree B → exactly one finding, for B, reverted |
| 5. No `to undefined` or `(status failed)`; unreadable is described in plain words | §2 `readable`, `WORKTREE_GONE`, `sha()` helper | Make a worktree unreadable (delete `<clone>/.git/worktrees/<name>` so its `.git` file dangles) → finding `WORKTREE_GONE`; assert `fenceViolation(findings).detail` matches neither `/undefined/` nor `/\(status failed\)/` |
| Window scoping (test plan 5) | `usedSince(p, startedAtMs)` | Fence 1: runner removes P. Recreate P (`ensureReadOnlyCheckout`). Wait 5 ms. Fence 2: `startedAt`, snapshot, `rmSync(P)` → one `WORKTREE_GONE` finding |
| Chat path (test plan 6) | Same `enforceCardFence`; §3 reorder in `fenceStart` | In `chat-card-fence.test.ts` style: during a DevOps chat turn the runner removes a `-design` checkout → no audit entry, no note in the reply |
| 6. Suites, typecheck, lint pass | n/a | `pnpm test` in apps/runner and apps/server, `pnpm typecheck`, `pnpm lint` |

## Files to change (summary)

- `apps/runner/src/git/worktrees.ts`: hold in `removeWorktree`, `removeReadOnlyCheckout`.
- `apps/runner/src/git/release-prep-task.ts`: hold in `removePrepTaskWorktree`.
- `apps/runner/src/devops/card-fence.ts`: `readable` state, gone detection for snapshot paths no longer listed,
  `usedByOthers` checked before reading, `WORKTREE_GONE`, no `undefined` in the HEAD line.
- `apps/runner/src/shifts/supervisor.ts` (`prepareDevopsShift`) and `apps/runner/src/chat/chat.ts` (`fenceStart`):
  stamp `startedAtMs` before the snapshot.
- Tests: new cases in `apps/runner/test/devops-card-fence-rework.test.ts` (or a new `devops-card-fence-removal.test.ts`)
  and one chat case in `apps/runner/test/chat-card-fence.test.ts`.
