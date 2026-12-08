# GWP-159: accept a DevOps shift before its scratch clone is built

## Question

The server ends any shift whose `shift.accepted` has not arrived within 30 s of the claim
(`apps/server/src/dispatcher/reaper.ts`, `ACCEPT_TIMEOUT_MS = 30_000`, `releaseUnaccepted`). A DevOps conflict shift is
only accepted after the runner has made a full scratch clone of the repository (1.1 GB here, 35-80 s under load). The
result: 103 DevOps runs reaped and 7 finished in 24 hours. Where exactly is the accept sent today, what runs before it,
and how should the runner be reordered without a server change?

## Findings (read from the code at d5864668)

### Where things happen today

Gate in `apps/runner/src/runner.ts` `startShiftGated` (3777-3925). It runs synchronously before `handleStart`:

1. `refuseCancelledStart` (cancelled attempt -> `refuseStart(..., 'cancelled by ...')`)
2. `busyRequest` (one active shift per DevOps request)
3. `routeDevopsShift` (grant, ceiling, box missing or broken -> `refuseStart` / hold)

`apps/runner/src/shifts/supervisor.ts` `handleStart` (1093):

4. slot busy (`shiftCap`, reason `busy`). `shift.startedAt = new Date()` is set right after (1150). This is the
   "received" moment: everything before it is synchronous.

`ShiftSupervisor.run` (1651):

5. account gate, runtime available, login check (cheap; ms, or one probe near expiry)
6. `resolveCommitIdentity` (1773) and the no-identity refusal
7. DevOps only (1792-1808):
   - **`snapshotCardWorktrees(paths.worktrees)` (1794)**: for every card worktree on the machine, `rev-parse`,
     `status`, a temp-index `git add -A` plus `write-tree`, and `status --ignored`. That is 4-5 git processes per
     worktree, over all projects. **Seconds** with many worktrees under load.
   - `conflictTargetOf` + `conflictRefSnapshot` (1795-1796): `findRepo` plus one `for-each-ref`. **Milliseconds.**
   - `devopsRequestIdentity` (1797) -> `reject('internal', <text>)`
8. `ensureSandbox`, `holdAgentTmp`, box gap (`reject('internal', 'the DevOps safety box cannot start: ...')`), request
   id check, `mkdir` of the request folder
9. Conflict in the box (1844-1880):
   - `rm` of a leftover `clone/` (normally there is none: GWP-158 detaches it at every shift end)
   - `estimateScratchCloneBytes` + `scratchCloneSpaceProblem` -> `reject('worktree_failed', 'disk_full: ...')`.
     Measured on this repository: `count-objects -v` 28 ms, `ls-tree -r -l` 27 ms. **Cheap.**
   - `s.scratchCloneDir = cloneDir`, then **`makeScratchClone` (1866)**: `init` + full `fetch` of every branch and
     origin ref + `checkout`. **35-80 s.** On failure:
     `reject('internal', 'the scratch clone for the conflict could not be made: ' + String(err))`.
10. release-prep, read-only, card worktree and test environment blocks: none of them apply to `kind: 'devops'`
    (`worktree: null`, `needsTestEnvironment` is tester-only).
11. **`shift.accepted` (2159)**, `persist(s)` (2160), then `fillWorktreeSubmodules` for card shifts (2165): the
    precedent this card copies.
12. Texts, instructions (`scratchCloneNote` reads `s.scratchClone`, 2352), `devopsCloneDirs` (2536, a few `findRepo`
    calls, already after the accept), `adapter.start` (2555, the agent's first command), `shift.started` (2631).

So the accept waits for both the clone (main cost) and the card-worktree snapshot (secondary cost, grows with the number
of card worktrees).

### What the server does with a rejection after an accept

`markShiftAccepted` (`apps/server/src/commands/shifts.ts:1153`) only sets `accepted_at` (and resumes parked work of that
DevOps key, A20). The shift stays `starting`. `applyShiftRejected` (1566) handles any shift that is not `ended`,
accepted or not: for a DevOps shift it calls `endDevopsShift(tx, s, 'rejected', { finalText: msg.detail, ... })`, the
same as today. The runner already sends `shift.rejected` after the accept in one place (2548, "the DevOps guard could
not be configured"). So a clone failure after the accept, sent through the same `this.reject(...)` call, reaches the
server as the same reason and message and ends the shift the same way. **No server change is needed.**

### Clean-up after a failure

Everything is in `handleStart`'s `finally` (1198-1243) and does not depend on where the failure happened:
`detachClone` (needs `s.scratchCloneDir`, set before the clone), `removeDetachedClone`, `releaseTmp`,
`cleanAgentTmp`, `pruneScratch`, `active.delete` (slot released), `forget` (persisted record removed). The GWP-158
sweep skips agents in `activeAgentIds()` (preparing shifts included) and `persistedAgentIds()`. Moving the clone after
the accept keeps all of this as long as `s.scratchCloneDir` is still set before `makeScratchClone` is called.

### Tamper detection

`scratchTampered` runs only in `quarantineResolution` at the end of the shift (after the agent). This card does not
touch it. The test for it shows that the end-of-shift result and clean-up are unchanged.

## Options

| | Option | Accept latency | Risk |
|---|---|---|---|
| A | Move only `makeScratchClone` after the accept | removes the 35-80 s | the card-worktree snapshot still runs before the accept and grows with worktree count |
| **B** | **Move `makeScratchClone` and `snapshotCardWorktrees` after the accept, keep every refusal check and the cheap `conflictRefSnapshot` before it** | **only ms-scale work before the accept** | **small: the fence baseline is taken a few seconds later, still before the agent** |
| C | Send the accept at the very top of `run()` | minimal | breaks requirement 2: identity, box gap, disk refusals would be sent after an accept |
| D | Shallow or branch-only clone | smaller clone | out of scope (named follow-up). Alternates or hardlinks are forbidden by the tamper check |

**Recommendation: B.** It is the `fillWorktreeSubmodules` pattern: refusals first, accept, then slow preparation.

## Design

### Order after the change (DevOps shift, `run()`)

```
runner.ts gate: cancelled, busy request, routeDevopsShift      (unchanged, before handleStart)
handleStart: slot busy; shift.startedAt = now                  (unchanged)
run():
  account gate, runtime, login, commit identity                (unchanged)
  DevOps: conflictTargetOf + conflictRefSnapshot               (unchanged, cheap, stays here)
          devopsRequestIdentity refusal                        (unchanged)
  sandbox, box gap, request id, mkdir request folder           (unchanged)
  conflict in box: rm leftover clone, size estimate, disk_full refusal   (unchanged, cheap, stays here)
                   -> remember the planned clone dir, DO NOT clone yet
  (release_prep / worktree / env blocks: not DevOps)
  shift.accepted  + accept-latency log line                    (moved earlier for DevOps in effect)
  persist(s)
  NEW DevOps preparation (runs for resumed and re-check shifts too):
    1. scratch clone (if planned): s.scratchCloneDir = dir; makeScratchClone; on error
       reject('internal', 'the scratch clone for the conflict could not be made: ' + String(err)); return
    2. s.cardFence = { before: await snapshotCardWorktrees(paths.worktrees), startedAtMs: Date.now() }
    3. prepare log line (clone ms, snapshot ms)
  card shifts: fillWorktreeSubmodules ...                      (unchanged)
  texts, devopsCloneDirs, adapter.start (agent's first command), shift.started
```

### Code changes (all in `apps/runner`)

1. **`src/shifts/supervisor.ts`, `run()`**
   - At 1794: remove the `s.cardFence = ...` line from the pre-accept DevOps block. Keep `conflictTargetOf` and
     `conflictRefSnapshot` where they are. They are cheap, and `s.conflictFf.target` is needed by the disk check
     before the accept.
   - At 1844-1880: keep the `rm`, estimate and `disk_full` refusal. Replace `s.scratchCloneDir = ...` + the
     `makeScratchClone` try/catch with recording a local `let plannedClone: { dir: string; requestDir: string } | null`.
   - Directly after `this.persist(s)` (2160), before `fillWorktreeSubmodules`, call a new private method:

     ```ts
     if (msg.kind === 'devops' && msg.agent.isDevops) {
       if (!(await this.prepareDevopsShift(s, plannedClone))) return;
     }
     ```

     Put it **outside** the `if (!s.resumed && !s.recheckOnly)` that guards the accept send. A resumed or re-check
     shift sends no accept but still needs its clone and fence, as today.
   - New `private async prepareDevopsShift(s, planned): Promise<boolean>`:

     ```ts
     const t0 = Date.now();
     let cloneMs: number | null = null;
     if (planned && s.conflictFf) {
       s.scratchCloneDir = planned.dir;            // from here the shift end removes it (a partial clone included)
       const make = this.deps.makeScratchClone ?? makeScratchClone;
       try {
         s.scratchClone = await make({ mainRepo: s.conflictFf.target.repoPath, requestDir: planned.requestDir,
           branch: s.conflictFf.target.branch, identity: s.identity ?? null });
         cloneMs = Date.now() - t0;
       } catch (err) {
         this.log.warn(devopsPrepareLine(s, { cloneMs: Date.now() - t0, cloneFailed: true }));
         this.reject(s.msg.shiftId, 'internal',
           `the scratch clone for the conflict could not be made: ${String(err)}`);   // byte-identical to today
         return false;
       }
     }
     const t1 = Date.now();
     s.cardFence = { before: await snapshotCardWorktrees(this.deps.paths.worktrees), startedAtMs: Date.now() };
     this.log.info(devopsPrepareLine(s, { cloneMs, snapshotMs: Date.now() - t1 }));
     return true;
     ```

     Keep the `!s.scratchClone` guard semantics (the clone is planned only when `s.devopsMode === 'box' &&
     s.conflictFf && !s.scratchClone`, as today).
   - The accept send (2159) becomes:

     ```ts
     if (!s.resumed && !s.recheckOnly) {
       this.deps.transport.send('shift.accepted', { shiftId: msg.shiftId });
       if (msg.kind === 'devops') this.log.info(devopsAcceptLine(s, Date.now() - s.startedAt.getTime()));
     }
     ```
   - `SupervisorDeps`: add `makeScratchClone?: typeof makeScratchClone` next to `initWorktreeSubmodules?` (618). It
     is the test seam, the same precedent as `initWorktreeSubmodules`, and reaches tests through
     `RunnerOptions.supervisorOverrides`.
2. **Log helpers** (pure, unit-testable). Put them in a small new module, for example
   `src/devops/accept-log.ts`, or as module-level functions in supervisor.ts:

   ```
   devops accept: shift <shiftId> card <REF|-> conflict <yes|no>: accepted <ms> ms after it was received
   devops prepare: shift <shiftId> card <REF|-> conflict <yes|no>: scratch clone <ms> ms|none|failed after <ms> ms, card worktree snapshot <ms> ms
   ```

   - Use the full shift id (it matches the server log), card ref `msg.devops?.card?.ref ?? msg.devops?.conflictCard?.ref
     ?? '-'`, conflict `!!(msg.devops?.conflictCard || msg.devops?.conflictRepo)`.
   - ms are `Math.round` integers. The accept line is INFO in `logs/runner.log`, once per DevOps shift that sends an
     accept. No accept line for resumed or `recheckOnly` shifts: they send no accept.
   - The hygiene routine (`runHygieneShift`) does not send `shift.accepted` (its `shift.started` sets
     `accepted_at` at once) and is out of this path. Leave it as is.
3. **Optional safety net (recommended).** Before this change, a hung clone was cut off by the server's reaper. After
   the accept nothing bounds it: the shift timer starts only after `adapter.start`. Add an optional
   `timeoutMs` to `makeScratchClone` and pass it to the `fetch` call through the existing `GitOptions.timeoutMs`. The
   supervisor would pass `deps.scratchCloneTimeoutMs ?? 20 * 60_000`. A timeout surfaces as a thrown `git fetch failed:
   ...`, so the reason code (`internal`) and the message prefix stay the same. This is not a keep-alive and does not
   touch the accept window.
4. **`docs/RUNNER.md`**
   - "Before a shift starts" (around 1588): say that the scratch clone itself is made after the accept.
   - "DevOps request folders and scratch clones" (1992): add a bullet **Order at the start of a DevOps shift**:
     checks (cancelled, busy request, grant and box route, slot, account and login, commit identity, app identity, box,
     disk room for a clone) -> `shift.accepted` -> scratch clone -> card-worktree snapshot -> agent. Explain that the
     server releases a shift not accepted in 30 s, so nothing slow runs before the accept, and that a clone failure
     after the accept still ends the shift as `rejected` with the same reason and message, with full clean-up.
   - Extend the **Logs** bullet with the two lines above. How to read them: `accepted N ms` should stay well under
     30 000. `scratch clone N ms` is the time the clone took after the accept (tens of seconds is normal for a large
     repository). A large accept time with a small clone time points at the pre-accept checks.

### Things that do not change

- No change to `apps/server` or `packages/shared`. The message types and their order (`shift.accepted` ->
  `shift.rejected` | `shift.started`) already exist.
- Card, question, BA, CEO and release-prep shifts are unchanged. The new block is guarded by `msg.kind === 'devops' &&
  msg.agent.isDevops`, which is the same guard the fence uses today.
- The clone stays a full, non-shared `init` + `fetch`. No alternates, no hardlinks, no `--shared`.
- Refusal reasons and texts are unchanged. The `disk_full` refusal stays before the accept, so the GWP-158 test "refused
  before cloning" still holds unchanged.

## Risks

1. **Fence baseline taken later.** It is now taken after the accept and the clone, still before the agent. `startedAtMs`
   moves with it (same expression), so `usedSince` compares against the same moment as the snapshot. The clone writes
   only under the agent's `devops/<request>/` and fetches from the main clone. It does not touch card worktrees, so the
   order clone-then-snapshot does not affect the fence.
2. **No fence check on a pre-agent failure.** When the clone fails, `s.cardFence` is not set yet, so `handleStart`'s
   `finally` skips `endCardFence`. No agent ran, so there is nothing to check. Today it ran a no-op comparison.
3. **Stop during the clone.** `handleStop` sets `stopReason` with no session yet. After the clone the agent starts and
   is stopped at once (2700, "stop arrived while preparing"). This is the existing card-shift behaviour during
   submodule filling. The end path reports `stopped` and the clone is removed.
4. **Runner crash during the clone.** The shift is now persisted (2160) before the clone. On restart it resumes
   (`resumed`, no second accept). The existing `rm` of a leftover `clone/` runs, then a fresh clone. Before this
   change the server reaped it. GWP-158's sweep already skips persisted agents.
5. **Parked work resumes on accept (A20).** `markShiftAccepted` resumes parked DevOps work of that key when the accept
   arrives. The grant and box checks that justify it still run before the accept, so this is correct, only earlier.
6. **Leftover `rm` before the accept.** If an earlier detach failed and a stale `clone/` exists, `rm` of it can take
   seconds before the accept. This is rare after GWP-158, and the accept log line will show it if it matters.
7. **Hung clone.** Covered by the optional timeout in item 3 of the code changes.

## Acceptance criteria -> design and tests

New test file `apps/runner/test/devops-accept-early.test.ts`. Reuse the harness and conflict setup of
`devops-clone-cleanup.test.ts`: real repository, `BoxScripted`, `makeDevopsStart`, `supervisorOverrides`. Spy on the
snapshots with `vi.mock('../src/devops/card-fence.ts', async (orig) => ({ ...(await orig()), snapshotCardWorktrees:
vi.fn(...) }))` and the same for `../src/git/conflict-record.ts` `conflictRefSnapshot`. Each spy pushes into a shared
`events` array and calls the original.

| AC | Design | Test |
|---|---|---|
| Accept before clone (conflict and plain) | accept send stays at 2159; clone moved into `prepareDevopsShift` after it | conflict: the `makeScratchClone` override waits on a gate promise; `await h.server.waitFor('shift.accepted', id)` resolves while the clone is still held; then release; the shift runs to the end and the clone is gone. In the override, also assert `h.server.received` already holds `shift.accepted` for the id. Plain DevOps shift: `shift.accepted` arrives, the override is never called, the `events` order is `accepted` < `fence` < `agent` |
| Refusals before any accept, same reason | gate in runner.ts and slot, identity, box and disk checks are untouched and before the accept | one case each, asserting `h.server.of('shift.accepted')` has no entry for the id and the `shift.rejected` reason and detail are as today: cancelled (`devops.cancel` then start -> `cancelled by ...`, see `devops-cancel-start.test.ts`); gate refused (no grant -> refusal, see `devops-park.test.ts`); busy (slot cap reached -> `busy`; and a second shift of the same request); identity (app that cannot mint -> `internal` with the `devopsRequestIdentity` text, see `devops-app-ops.test.ts`); plus `disk_full` (GWP-158 test, add the no-accept assertion) |
| Clone failure: same reason and message, full clean-up | `reject('internal', 'the scratch clone for the conflict could not be made: ' + String(err))` after the accept; `s.scratchCloneDir` set before the clone | override writes a partial `clone/` then throws `new Error('boom')`. Expect `shift.accepted`, then `shift.rejected` with `reason: 'internal'`, `detail: 'the scratch clone for the conflict could not be made: Error: boom'`. After `whenSettled`: no `clone*` entry in the request folder (`expectCloneGone`), `supervisor.activeAgentIds()` no longer has the agent (slot released), the agent's `tmp` is empty, no persisted shift file is left, and the adapter never ran |
| Tamper detection unchanged | untouched (`quarantineResolution` at the end of the shift) | the script writes `clone/.git/objects/info/alternates`, then reports `Resolved: ...`. Expect the branch not moved, a progress line containing `the scratch clone was tampered with: a objects/info/alternates appeared in its .git`, and the clone gone |
| Both snapshots before the agent's first command | `conflictRefSnapshot` stays before the accept; `snapshotCardWorktrees` in `prepareDevopsShift` before `adapter.start` | `events`: `conflictRefs` < `accepted` < `clone` < `fence` < `agent` (the script pushes `agent` as its first action). Use `h.server.received` index or a `transport` spy for `accepted` |
| Accept latency and clone duration logged | `devopsAcceptLine` / `devopsPrepareLine` | log spy (the `logged()` helper of the GWP-158 test). Exactly one `devops accept: shift <id> card TOY-1 conflict yes: accepted \d+ ms` line and one `devops prepare: ... scratch clone \d+ ms, card worktree snapshot \d+ ms` line; plain shift: `conflict no`, `scratch clone none`. Pure-function unit tests for the two formatters |
| Existing tests pass | no behaviour change elsewhere | run the whole `apps/runner` vitest suite. Especially `devops-clone-cleanup`, `devops-card-fence`, `devops-card-fence-rework`, `conflict-ff`, `devops-request-folders`, `devops-box-runner-built`, `supervisor`, `devops`, `devops-cancel-start`, `devops-park`, `devops-app-ops` |
| Devbox: accepted in window, resolves first try | the result of the above | manual (tester or owner): deploy the runner, set off a conflict, read `devops accept:` (well under 30 000 ms) and `devops prepare:` (clone tens of seconds) in `logs/runner.log`, no "did not accept the DevOps shift within 30 seconds" for the card, and the 24 h stopped/finished ratio |
| RUNNER.md | item 4 of the code changes | review |

## Follow-up (not this card)

Copy only the card branch and its base branch into the scratch clone instead of every branch and origin ref. This would
shrink the clone time itself.
