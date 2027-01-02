# GWP-725: one read-only checkout per shift

## Question

A planning shift and the design shift of the same card both use the read-only checkout
`<worktrees>/<KEY>-<project>/<REF>-design`. The server starts the design shift 3 to 6 s before the planning shift has
ended on the runner. The planning shift's teardown then deletes the folder the design shift works in (seen on GWP-723
and GWP-710). How do we make two shifts never share a read-only checkout, still clean up crash leftovers, and keep the
GWP-511 snapshot/restore correct when two read-only shifts of one repository overlap?

## Findings

### F1. The path is keyed by card, so two shifts of one card share it

`ShiftSupervisor.run` (`apps/runner/src/shifts/supervisor.ts:2709-2712`) computes the path:

- consult shift: `join(paths.worktrees, 'consult-' + consultation.id.slice(0, 8))`
- every other read-only shift: `${paths.worktreePath(key, ref, projectId)}-design`

The path is the only key. Both ends of the overlap do damage:

1. **Start of the second shift.** `readOnlyCheckoutHeld` (`apps/runner/src/git/worktrees.ts:567-571`) treats an existing
   folder at the path as a crash leftover: `git worktree remove --force` and `rm -rf`, then a fresh `worktree add`. The
   design shift starting while planning still runs replaces the planning shift's checkout under it.
2. **End of the first shift.** `teardownShift` (`supervisor.ts:1770-1777`) first runs the GWP-511 restore of the planning
   shift's snapshot. `pointerProblem` sees the `.git` file changed (it is the design shift's new file), so the restore
   rewrites the design checkout's `.git`, `commondir` and `gitdir`. Then `removeReadOnlyCheckout` deletes the design
   shift's folder and its worktree entry. This is the reported bug.

The same applies to **consult shifts**: a group consultation sends one consult shift per expert
(`apps/server/src/dispatcher/consultations.ts`, "one consult shift per agent at a time"). Two experts of one consultation
on the same workstation share `consult-<id8>` and hit the same race.

### F2. Shift ids are unique, but their prefix is not

Server shift ids are `randomUUID()` (v4), but the test fixtures use `uuidv7()` (`apps/runner/test/fixtures.ts:106`).
The first 8 or 12 hex digits of a v7 id are a millisecond timestamp, so two shifts started close together share them. A
prefix of the shift id is not a safe key. The whole id (dashes removed) is: it is unique by construction and still short
(32 characters for a uuid).

### F3. Nothing else recognises a read-only checkout by its path

- `isReadOnlyWorktreeRole` (`apps/runner/src/adapters/claude-policy.ts:714`) checks permissions (`edit`, `mayCommit`),
  not paths.
- `resetReadOnlyWorktree` (`guard.ts:655`, called from `rollBack`) works only on a card worktree (`s.worktree`), never on
  a read-only checkout.
- The read folder given to the agent (`supervisor.ts:3155-3161`), `aom e2e-change` (`:5364`), `originNow` (`:5746`) and
  the snapshot (`:2728`) all use the stored `s.readOnlyCheckout.path` / `.repoPath`. None recomputes the path.
- Path confinement: `ensureReadOnlyCheckout` confines the path to `[paths.worktrees]` (`confineAny`). A new name inside
  the same parent folders stays confined.
- The DevOps card fence (`devops/card-fence.ts:222`) takes a removal for the runner's own when the path was held
  (`withWorktreeHeld`). `removeReadOnlyCheckout` holds the path, so any new removal must go through it.
- Tests: `readonly-design.test.ts:93` checks `git worktree list` does not contain `-design` (still true).
  `devops-card-fence-removal.test.ts:50` passes its own `${ref}-design` path to `ensureReadOnlyCheckout` (not affected).

### F4. Crash leftovers today

- The stale-worktree sweep (`git/sweep.ts`) lists `<worktrees>/<proj>/<entry>`. The server's `liveWorktreePaths` knows
  only card worktree paths, so `<REF>-design` (and any new `<REF>-design-<id>`) is "not live". It is removed through the
  removal guard unless it is busy. So **design leftovers, old and new names, are already removed at runner start**
  as long as the server answers and the outbox is empty.
- `worktreePaths()` (`supervisor.ts:1533`) protects a running read-only shift only after `s.readOnlyCheckout` is set,
  that is after `ensureReadOnlyCheckout` returns. `resumingWorktreePaths()` (`:2073`) never lists a read-only checkout:
  a persisted read-only shift waiting to resume is not protected from the startup sweep. Small gap, fixed below.
- Consult checkouts sit at the top level (`<worktrees>/consult-<id8>`). The sweep reads them as a project folder and
  their subfolders as candidates. A crashed one is only partly removed (subfolders as idle orphans after one hour; the
  `.git` file and the worktree entry stay). This is not fixed by the sweep; the leftover clean-up at the next read-only
  shift (below) removes it.
- Today the "next read-only shift" clean-up only replaces a leftover at the **same** path. With one path per shift that
  never happens again, so a real clean-up is needed.

### F5. GWP-511 snapshot and restore when two read-only shifts of one clone overlap

What the snapshot covers (`shifts/repo-snapshot.ts`): every ref except `refs/remotes/*`, `refs/stash` and the card
branch; `packed-refs`; the main checkout's `HEAD`; the checkout's own pointer (`<checkout>/.git`, `<admin>/commondir`,
`<admin>/gitdir`); config files; hooks; `info/`; and `config.worktree` / `info` in **sibling** admin folders
(`<common>/worktrees/*`).

Checked, case by case, for shift A (started first) and shift B (started later) on the same clone. It does not matter
whether they belong to one card or two.

| Item | With today's shared path | With one path per shift |
|---|---|---|
| Checkout pointer | **Broken.** A's restore rewrites B's `.git`/admin files, then A's teardown deletes B's checkout (F1). | Correct. Each pin has its own checkout and admin folder (`.git/worktrees/<unique basename>`). A's restore touches only its own. |
| Runner git around B's start (`fetch`, tag auto-follow, `ensureLocalBranch`, `worktree add`) | Journaled by the reference-transaction hook (E1); `refs/remotes` not watched; new admin folder has no `info`/`config.worktree`. Correct. | Same. Correct. |
| Refs A's agent changed illegally, A restores, B's snapshot holds the bad value | A's restore goes through the runner's git, so it is journaled. B's compare skips the ref (E1: now equals the runner's own write). Correct, no clobber. | Same. Correct. |
| Refs B's agent changed, A ends first | A's restore puts the ref back and records the violation on A. B sees no change. The repository ends correct (fail-closed), but **the violation is put on the wrong shift**. Read-only shifts are not "committing windows", so `otherWriterLive` does not count them. That is on purpose: if it counted them, neither shift would put the ref back. | Same. Attribution only; left as is (documented). |
| **Files** (hooks, config, `info/`, sibling `config.worktree`) A's agent changed illegally, B's snapshot holds the bad value | A's restore writes the file back with `atomicWrite`. **Nothing journals that write.** B's restore then sees "now differs from my snapshot" and **writes A's illegal content back.** | **Same defect.** It does not depend on the path scheme. Fixed below (D5). |
| Main checkout `HEAD` (symbolic ref) | Same as files: we cannot rely on the hook journaling `symbolic-ref` on every git version. | Fixed with the files (D5). |
| Sibling admin folder of a checkout removed during B's shift (A's teardown, or the new leftover clean-up) | If that folder had `info/` or `config.worktree` (normally not: `git worktree add` creates neither), B reports a "removed" change and recreates the files in a folder that no longer exists. | Hardened (D6): skipped when the whole sibling admin folder is gone. |
| Quarantine after two failed restores on one clone | `failRestore` keeps one pending list per clone (`quarantinedSnapshots`). A second shift's failure **replaces** the first shift's list. The retry at the next start puts back only the second list, then lifts the quarantine. **That fails open.** | Same defect. Fixed below (D7). |

Conclusion for requirement 4: the snapshot and restore is correct for refs and for the pointer once paths are per
shift. Two real overlap defects stay in the restore itself (files/HEAD re-clobber, and the pending list replaced). Both
are fixed in this card because the card asks that the snapshot/restore stay fail-closed when two read-only shifts
overlap. One attribution quirk (a ref violation can be put on the other shift) is documented and left as is.

## Options

**A. One path per shift (chosen).** Add the shift id to the checkout name. Ending a shift removes only its own path. No
shared state, nothing to count. A resumed shift keeps its id, so it gets the same path back.

**B. Reference count or owner check on a shared path.** Keep `<REF>-design` and remove it only when no other running
shift uses it. The second shift must then reuse the first shift's checkout, not replace it. Two pins would share one
pointer, so A's restore would still rewrite B's `.git`. The count must also survive a runner restart and a resume.
More state, more ways to get it wrong, and the GWP-511 pointer problem stays.

**C. Make read-only shifts wait for the card barrier** (as committing shifts do at `supervisor.ts:2750`). This does
not fix consult shifts (no card). It delays every design by the planning shift's teardown and still shares the pointer
if the wait times out ("started anyway").

A is the preferred option on the card, the simplest, and the only one that also fixes the pointer and consult cases.

## Design

### D1. Path helper (`apps/runner/src/shifts/supervisor.ts`, near `snapshotBranchOf`)

```ts
/** GWP-725: the shift id as a path part (lower case letters and digits only); null when it is not usable. */
const shiftPathTag = (shiftId: string): string | null => {
  const t = shiftId.toLowerCase().replace(/[^0-9a-z]/g, '');
  return t.length >= 8 && t.length <= 64 ? t : null;
};

/**
 * GWP-725: the read-only checkout of one shift. Never shared: a planning shift still ending and the design shift of the
 * same card overlap, and so do the consult shifts of one consultation. A resumed shift keeps its id, so it gets the same path.
 */
export const readOnlyCheckoutPath = (paths: RunnerPaths, msg: ShiftStartMsg): string | null => {
  const tag = shiftPathTag(msg.shiftId);
  if (!tag) return null;
  return msg.consultation
    ? join(paths.worktrees, `consult-${msg.consultation.id.slice(0, 8)}-${tag}`)
    : `${paths.worktreePath(msg.brief.project.key, msg.brief.card.ref, msg.brief.project.id)}-design-${tag}`;
};
```

- In `run` (readonly branch, `:2709-2712`), use the helper. When it returns null, `reject(msg.shiftId, 'worktree_failed',
  'the shift id cannot name a checkout folder')`. `confineAny` in `ensureReadOnlyCheckout` stays the last check.
- Consult checkouts stay at the top level (moving them into a sub-folder would be a separate change, see Follow-ups).

### D2. Busy lists know the planned path from the first moment

- `worktreePaths()` (`:1533`): for `s.msg.worktree?.mode === 'readonly'`, also push `readOnlyCheckoutPath(paths, s.msg)`
  (when not null). The shift is in `this.active` from `handleStart` (`:1729`), so its checkout is protected while it is
  still being created, before `s.readOnlyCheckout` is set.
- `resumingWorktreePaths()` (`:2073`): same for every persisted record with `rec.msg.worktree?.mode === 'readonly'`
  (fixes the gap in F4: a read-only shift waiting to resume is protected from the startup sweep).

### D3. Teardown removes only its own checkout (`teardownShift`, `:1776`)

No logic change is needed: the stored path is now unique to the shift. Add one belt: when `ensureReadOnlyCheckout` threw
after `git worktree add` (so `s.readOnlyCheckout` is unset), remove the shift's own planned path too:

```ts
const own = shift.readOnlyCheckout?.path ?? (msg.worktree?.mode === 'readonly' ? readOnlyCheckoutPath(paths, msg) : null);
const repoPath = shift.readOnlyCheckout?.repoPath ?? shift.readOnlyRepoPath; // set before ensureReadOnlyCheckout
if (own && repoPath) await removeReadOnlyCheckout(repoPath, own);
```

(`readOnlyRepoPath` is a new optional field on `ActiveShift`, set right after `findRepo`. If the builder prefers, keep
the current `if (shift.readOnlyCheckout)` and leave a half-made checkout to D4. It is optional.)

### D4. Leftover clean-up at the start of a read-only shift (`apps/runner/src/git/worktrees.ts`)

A new function, called in `run` right before `ensureReadOnlyCheckout` (after the quarantine check):

```ts
/** Old and new read-only checkout names: `<proj>/<REF>-design[-<tag>]`, `consult-<id8>[-<tag>]` (top level). */
export function isReadOnlyCheckoutPath(worktreesRoot: string, path: string): boolean {
  const rel = relative(resolve(worktreesRoot), resolve(path));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  if (parts.length === 1) return /^consult-[0-9a-z]{8}(-[0-9a-z]{8,64})?$/.test(parts[0] ?? '');
  return parts.length === 2 && /-design(-[0-9a-z]{8,64})?$/.test(parts[1] ?? '');
}

/**
 * GWP-725: removes read-only checkouts of this clone that no running or resuming shift uses (a crashed shift's leftover,
 * old `<REF>-design` names included). Only detached worktrees with a read-only checkout name inside the worktrees root.
 * `busy` is read again right before each removal. Never throws; returns the removed paths.
 */
export async function removeLeftoverReadOnlyCheckouts(input: {
  repoPath: string;
  worktreesRoot: string;
  busy: () => readonly string[] | null; // null: unknown (a persisted shift unreadable) -> remove nothing
}): Promise<string[]>
```

Steps:

1. Under `withRepoLock(repoPath)`, run `git worktree list --porcelain` and keep the blocks with `detached`, whose
   `worktree <path>` passes `isReadOnlyCheckoutPath`. Parse it as `sync-branch.ts:85` does, plus the `detached` line.
   Release the lock.
2. For each candidate, skip it when `busy()` is null, or `isHeldBy(path, busy())` (`git/sweep.ts:80`), or
   `worktreeHolders(path).length > 0` (a runner hold: being created or removed right now). Otherwise call
   `removeReadOnlyCheckout(repoPath, path)`. That function takes the path hold and the repo lock itself, so the DevOps
   card fence stays quiet. Do not call it while still holding the lock: `withRepoLock` is not re-entrant.
3. Log the removed paths at info level in the supervisor.

In the supervisor:

```ts
const removed = await removeLeftoverReadOnlyCheckouts({
  repoPath: repo.localPath,
  worktreesRoot: paths.worktrees,
  busy: () => {
    const r = this.resumingWorktreePaths();
    return r.complete ? [...this.worktreePaths(), ...r.paths] : null;
  },
}).catch(() => []);
```

This covers every read-only shift of the same repository, not only the same card. It also removes old
`<REF>-design` and `consult-<id8>` leftovers (requirement 3). The startup sweep (F4) still removes design leftovers at
runner start without any change.

Safety: the candidate must be a registered, detached worktree of this clone inside the worktrees root, with a
read-only name. A card worktree is never on a detached HEAD with such a name. The busy list covers every active shift
from its first moment (D2) and every persisted one, so a checkout in use is never taken.

### D5. Runner-restored files and HEAD count as the runner's own writes (`apps/runner/src/shifts/repo-snapshot.ts`)

A process-wide, in-memory record of what restores wrote, like the committing windows in the supervisor:

```ts
/** GWP-725: what a restore of this runner process wrote back, per file path ('HEAD:<commonDir>' for the main HEAD). */
const restoredByRunner = new Map<string, { at: number; entry?: FileEntry; head?: string }>();
export const noteRunnerRestore = (key: string, v: { entry?: FileEntry; head?: string }, now = Date.now()) => { ... cap 2000 entries ... };
const restoredSince = (key: string, sinceMs: number) => { const r = restoredByRunner.get(key); return r && r.at >= sinceMs - 2000 ? r : undefined; };
```

- Record after every write: `restoreFile` and `putFile` record `readEntry(path)` (the value now on disk). The `head`
  branches of `restoreOnce` and `retryPending` record the HEAD text.
- `compareRepo`, file loop: the **baseline** of a path is `restoredSince(p, snap.takenAtMs)?.entry ?? start.files[p]`.
  Compare `now` with that baseline, not with the snapshot. Same for `HEAD` with `.head`.
- The restore target of such a path is that same baseline, in `restoreOnce` file step, `pendingAfter` `expected` and
  the HEAD step. Write one helper `baselineFile(snap, p)` and use it in all three places, so compare and restore never
  disagree.

Effect: A's restore puts a hook back. B's snapshot held A's bad hook. B now takes A's restored value as its baseline:
it reports nothing and writes nothing. If B's own agent changes the hook again, B puts it back to the restored (good)
value, never to A's bad value. Refs need nothing: they already go through the journal (E1).

### D6. Ignore sibling admin folders that are gone (`compareRepo`)

In the file loop, skip a path under `<commonDir>/worktrees/<name>/` when `<name>` is not the pin's own admin folder and
`<commonDir>/worktrees/<name>` no longer exists. The worktree was removed (another shift's teardown, or D4). Putting its
`info`/`config.worktree` back into a folder that is gone repairs nothing. It would only flag the wrong shift and leave a
stray admin folder.

### D7. Two failed restores on one clone keep both pending lists (`failRestore`, `supervisor.ts:5980-5995`)

Today a pending list from another shift is replaced. New rule: when `prev` belongs to another shift, merge the lists
when both are defined and no item `(kind, name)` appears in both with a different `expected`. Otherwise set
`pending: undefined` (lifted by hand only). Keep `shiftId` of the latest failure. The retry (`retryPending`) is already
compare-and-swap per item, so a merged list is safe.

### D8. Docs

`docs/RUNNER.md`, "Stale-worktree sweep": add one paragraph. Read-only checkouts (design before dependencies, planning,
consult) are named per shift: `<KEY>-<project>/<REF>-design-<shift id>` and `consult-<id8>-<shift id>`. Each shift
removes only its own. Leftovers are removed at the next read-only shift of the same repository (any detached checkout
with such a name that no running or resuming shift uses) and, for design checkouts, by the sweep at runner start.

## Files and size

| File | Change |
|---|---|
| `apps/runner/src/shifts/supervisor.ts` | `shiftPathTag`, `readOnlyCheckoutPath`, path in `run`, leftover call, `worktreePaths`, `resumingWorktreePaths`, teardown belt (optional), `failRestore` merge |
| `apps/runner/src/git/worktrees.ts` | `isReadOnlyCheckoutPath`, `removeLeftoverReadOnlyCheckouts` |
| `apps/runner/src/shifts/repo-snapshot.ts` | restore record, baseline helper, sibling admin skip |
| `docs/RUNNER.md` | paragraph (D8) |
| tests (below) | new |

About 150 lines of product code and 300 or more lines of tests.

## Tests (acceptance criteria mapping)

| AC | Test (suggested file) | How |
|---|---|---|
| 1. Overlap: planning still ending while design starts; the design checkout survives. Fails today. | `apps/runner/test/readonly-checkout-overlap.test.ts` (harness, like `readonly-design.test.ts`) | Two `ScriptedAdapter` scripts: the first readonly shift (planning) waits on a promise, the second (same card, `mode: 'readonly'`) starts via `server.send('shift.start', makeShiftStart({...}))`, records its checkout, then releases the first and waits until `whenSettled(first)`. Then it asserts its checkout still exists, `README.md` is readable and `git status` works there, then reports. On today's code the second shift's checkout is gone (or the first one's was replaced at start). Also assert the two checkout paths differ. |
| 2. Clean end: nothing left. | same file | After both have ended: no `*-design*` folder under `<data>/worktrees/<proj>/`, and `git worktree list --porcelain` in `h.repo.clone` lists no read-only checkout. |
| 3. Crash leftovers removed (new and old names), a running checkout kept. | `worktrees.test.ts` (unit) and `sweep.test.ts` | Unit: `ensureReadOnlyCheckout` at `<proj>/TOY-1-design`, at `<proj>/TOY-1-design-<tag1>` and at `consult-abcdef12`, plus one at `<proj>/TOY-1-design-<tag2>` that is in `busy`. Then `removeLeftoverReadOnlyCheckouts`: the first three are gone (folder and worktree entry), the busy one is kept. A card worktree on a branch is kept. `busy: () => null` removes nothing. Sweep: `sweepWorktrees` with `liveOf` returning an empty set and `busyPaths` holding one checkout. Old and new design leftovers are removed, the busy one is kept. Supervisor: `worktreePaths()` lists the planned path of a readonly shift before its checkout exists, and `resumingWorktreePaths()` lists it for a persisted readonly record. |
| 4. GWP-511 overlap. | `repo-snapshot.test.ts` (unit) and supervisor-level in `readonly-checkout-overlap.test.ts` | Unit: two checkouts A and B of one clone, `pinRepo` and `snapshotRepo` for A. Write a bad hook (as A's agent), snapshot B, `restoreRepo(A)` (hook back), `restoreRepo(B)`: the hook stays good and B reports nothing undone. Variant: B's agent then changes the hook again, and `restoreRepo(B)` puts it back to the good value. Ref variant (already correct, regression): A's agent moves a tag, B snapshots, A restores, B restores, and the tag stays at the original. D6: remove A's checkout with `removeReadOnlyCheckout` after creating `<admin A>/info/x`, then `compareRepo` for B shows no change. D7: two `failRestore` with different shifts give a merged pending list, and a conflicting item gives `undefined` (test through the supervisor's quarantine, as `readonly-repo-guard-supervisor.test.ts` does). |
| 5. Ending one shift never removes another's checkout. | covered by AC1 and the unit test of `removeLeftoverReadOnlyCheckouts` | Also assert `readOnlyCheckoutPath` gives different paths for two shift ids of one card, and for two consult shifts of one consultation. |
| 6. Regression | existing | `worktrees.test.ts`, `sweep.test.ts`, `readonly-design.test.ts`, `readonly-checkout-repo-guard.test.ts`, `readonly-repo-guard-supervisor.test.ts`, `readonly-rollback-other-writers.test.ts`, `repo-snapshot.test.ts`, `devops-card-fence-removal.test.ts`, then `pnpm -C apps/runner typecheck` and lint. |

## Risks

- **Removing a live checkout in D4.** Mitigated by four conditions: read-only name, detached HEAD, inside the
  worktrees root, and not busy or held, with the busy list read again before each removal. When a persisted shift is
  unreadable, nothing is removed.
- **Re-entrant lock.** `removeReadOnlyCheckout` takes `withRepoLock`. Never call it inside the listing lock.
- **D5 record is in memory.** After a runner restart it is empty. A resumed shift is then compared with its stored
  snapshot, as today. `otherWriterLive` is already "doubt" before the process start for refs. For files the risk is the
  same as today, no worse.
- **Longer folder names** (`-design-` plus 32 characters). This is well within path limits. The admin folder name in
  `.git/worktrees/` follows the basename, so it is unique too.
- **Consult checkouts at the top level** are still read by the sweep as a project folder (pre-existing, F4). D4 cleans
  them up. Follow-up suggested below.

## Follow-ups (not in this card)

- Move consult checkouts into a sub-folder (for example `<worktrees>/consult/<id8>-<shift id>`). The stale-worktree
  sweep would then treat them as candidates and not descend into them.
- A read-only shift's ref violation can be put on another overlapping read-only shift (F5 table). It is attribution only.
