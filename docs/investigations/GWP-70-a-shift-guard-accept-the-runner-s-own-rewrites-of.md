# Shift guard: accept the runner's own rewrites of a branch (sign-off, conflict merges)

Scope: `apps/runner` only. No server or API change.

## 1. Question

A shift whose role may not commit (reviewer, pre-reviewer, finalize and the other read-only roles) is rejected with
`reviewer_modified_code` / `readonly_role_modified_code` ("HEAD moved") whenever `HEAD !== startSha`
(`apps/runner/src/shifts/guard.ts:641-646`). The runner moves the card branch itself while such a shift runs, so the
shift gets blamed for a move it did not make. This happened on GWP-64, GWP-45 (twice) and GWP-68. How do we:

1. record the runner's own moves and let the guard accept a recorded, valid chain from `startSha` to `HEAD`;
2. stop a sign-off from running while a read-only shift on the same card is running;
3. keep every other HEAD move failing exactly as it does today;
4. say on the card thread when a runner move was accepted?

## 2. Findings

### 2.1 Where the runner moves a card branch

| move | code | how | card ref known there |
|---|---|---|---|
| sign-off at a handoff | `supervisor.ts:5351`, `:5383` -> `sealSignOff` -> `sealBranch` (`git/sign-off.ts:173`) -> `casUpdateRef(..., 'sign off commits')` (`:186`) | inside the committing shift, before its report goes to the server | `s.msg.brief.card.ref` |
| sign-off at shift end | `supervisor.ts:2621` (end path, after the process has exited, before the Rule D `recordTip`) | **after** the terminal report was accepted, so the server may already have started the next shift | `s.msg.brief.card.ref` |
| sign-off at landing | `git/completion.ts:276` (`sealBranch` safety net before merge/PR) | after finalize | completion payload |
| DevOps conflict merge | `devops/conflict-ff.ts:197` (`moveBranchAt`, branch checked out) or `:208` (`casUpdateRef`, not checked out), reason `conflict resolution fast-forward` | after the DevOps shift's "Resolved:" report | `t.ref` (card targets) |
| read-only rollback | `resetReadOnlyWorktree` (`guard.ts:494`), called at `supervisor.ts:2604` | `checkout -f` + `reset --hard startSha`; **not** through `casUpdateRef`, not logged | n/a |

`casUpdateRef` and `moveBranchAt` (`git/git.ts:293-387`) already call `noteMove`, which hands a `BranchMove`
(`repo` = cwd, `branch`, `from`, `to`, `why`) to the one listener `setBranchMoveLog` installs (`runner.ts:773`: an
INFO line). Nothing is persisted and nothing carries the card ref.

### 2.2 How the race happens

`startSha` is read at `supervisor.ts:1885`, after `ensureWorktree` and the pre-shift rebase. The committing shift's
end path (`supervisor.ts:2527-2630`) runs after the server accepted its terminal report, and the server does not wait
for `shift.ended` before it dispatches the next stage. So:

- **GWP-64**: the reviewer/finalize shift started at 23:43:02 (startSha `39ad39b9`). The build shift's end-of-shift
  `sealSignOff` ran at 23:43:09 and moved the branch to `26f78629` (same tree). Guard: "HEAD moved".
- **GWP-45, second refusal**: the ledger (f57b047a) says that "while preparing this shift, the runner checked out
  8907d11 and reset it to bad8aad". That is the *previous* read-only shift's end path. Its `resetReadOnlyWorktree`
  saw `HEAD (8907d11) !== startSha (bad8aad)` and ran `checkout -f <branch>` + `reset --hard bad8aad`. That undid the
  runner's own sign-off while the next finalize shift had already taken `startSha = 8907d11`. So the rollback is a
  second runner-made move. It also leaves the Rule D record (`shift-end`, signed tip) out of step with the branch.
  Planning asked whether this belongs in scope. It does: this design fixes it (section 4.5).
- **GWP-68**: a DevOps conflict fast-forward moved the card branch to the merge `071a2a17` between the pre-review
  shift's `startSha` and its `aom review approve`. With a merge, `changedPaths(startSha)` also lists every file the
  merge brought in. Accepting the HEAD move alone is not enough: the read-only check has to measure from the
  accepted tip.

### 2.3 Facts that shape the design

- Agents cannot write the runner's data dir (`RUNNER_PRIVATE`, `adapters/claude-policy.ts:325`, and the CEO turn
  deny list `ceo/turn-files.ts:25-50`). A record kept there is runner-authored by construction, like `conflicts.json`
  and `card-branches.json`.
- `ledgerRepoKey(path)` (`git/branch-ledger.ts:33`) maps a worktree and its main clone to the same key (normalized
  origin URL). `conflict-ff` moves from the main clone *or* from the worktree, so the record must use this key, not
  the cwd.
- `sealBranch` excludes `--remotes=origin` and `refs/heads/<base>`. The guard already knows the card's base as
  `input.baseBranch` (`s.worktree.baseBranch`, which is `development` for this project's cards, not the working
  branch `main`). The commit-count check must use that same base (via `baseTarget`, `git/rebase.ts:154`). This
  answers planning's open point 3.
- The existing `TipStore` (`pushable-tips.json`) keeps only the **latest** tip per ref, so it cannot hold a chain.
  `ConflictRecords` (`git/conflict-record.ts`) is the model to copy: atomic JSON, mode 600, age-limited, never
  throws.
- Persisted shifts do not keep `startSha`: a resumed shift reads it again at resume. So a record only needs to
  outlive a running shift. Seven days (the `conflicts.json` limit) is ample.
- GWP-83 section 3.3 is about `discardOutOfScope` for roles that **may** commit (the `head_moved` skip). This design
  only changes the read-only branch of `runGuard` and the read-only rollback, so the two do not overlap or disagree.

## 3. Options

### 3.1 Where the move record lives

| option | verdict |
|---|---|
| A. A new store `<dataDir>/branch-moves.json` (append, age-limited), written from `noteMove` through a second, async recorder hook that the runner installs next to `setBranchMoveLog` | **chosen.** Reuses the one hook every runner move already goes through. Persistent, runner-private, holds a chain. |
| B. Extend `TipStore` with history | TipStore's "latest only" semantics are load-bearing for Rule A/D (S11). Mixing a history in risks those rules. |
| C. Read the git reflog (`guildwise runner: ...` subjects) | An agent with git can write reflog entries (`update-ref -m`). Not trustworthy, and the constraint rules out acceptance by message alone. |
| D. Import the store directly inside `git.ts` | Would create an import cycle (`git.ts` -> store -> `branch-ledger.ts` -> `git.ts`). A setter avoids it, the same way `setBranchMoveLog` does. |

### 3.2 No sign-off during a read-only shift (requirement 3)

| option | verdict |
|---|---|
| A. **Per-card barrier at shift start.** Every committing shift with a card worktree holds a barrier from its start until its end path has written the Rule D record. A new shift for the same card waits for the others' barriers before `ensureWorktree`, the pre-shift rebase and `startSha`. The wait is bounded; on timeout it warns and proceeds, and the guard chain is the safety net. | **chosen.** No state to persist, and Rule D ordering is unchanged (seal, then record, in the same shift). It also stops the pre-shift rebase of finalize from racing the seal. |
| B. Defer: skip the shift-end seal when a read-only shift of the card is active, store a pending seal (identity, base), run it when that shift ends, then re-record the Rule D tip | More moving parts: a pending store across restarts, the identity of a shift that is gone, and a second Rule D write. Easy to get wrong. |
| C. Seal only at the handoff, drop the shift-end seal | Changes DCO coverage (commits made after the handoff, and leftovers, would land unsigned until completion). Out of scope. |

## 4. Design

### 4.1 New module `apps/runner/src/git/branch-moves.ts` (the record)

```ts
export const BRANCH_MOVES_FILE = 'branch-moves.json';
const MAX_AGE_MS = 7 * 24 * 3_600_000;
const MAX_ENTRIES = 2_000;

export type RunnerMoveKind = 'sign-off' | 'conflict-merge';
export interface RunnerMove {
  repo: string;      // ledgerRepoKey of the clone
  branch: string;    // short name
  cardRef: string;   // 'GWP-70' (upper case)
  from: string;      // full sha
  to: string;        // full sha
  kind: RunnerMoveKind;
  why: string;       // the casUpdateRef/moveBranchAt reason
  at: string;        // ISO time
}

export class BranchMoves {            // modelled on ConflictRecords: atomic write, 0o600, never throws
  static forRoot(root: string): BranchMoves;
  entries(now = Date.now()): RunnerMove[];  // validated shape, younger than MAX_AGE_MS
  record(m: Omit<RunnerMove, 'at'>): void;  // append (do NOT replace: a chain needs every link)
  forBranch(repo: string, branch: string, cardRef: string): RunnerMove[];
}
let current: BranchMoves | null = null;
export const setBranchMoves = (s: BranchMoves | null): void => { current = s; };
export const branchMoves = (): BranchMoves | null => current;

/** The recorder installed with setBranchMoveRecorder: persists a tagged move. Never throws. */
export async function recordBranchMove(m: BranchMove): Promise<void>; // needs m.cardRef && m.kind; repo = await ledgerRepoKey(m.repo)

/** The chain of valid recorded moves from `startSha` to `head` for this card and branch, or null. */
export async function runnerChain(o: {
  worktree: string; branchName: string; cardRef?: string; baseBranch?: string; startSha: string;
}, head: string): Promise<RunnerMove[] | null>;

/** "HEAD moved by the runner (sign-off): 39ad39b9 -> 26f78629, accepted" */
export function runnerMoveNote(from: string, to: string, links: readonly RunnerMove[]): string;
```

`runnerChain` works like this:

- It returns null when there is no store, no `cardRef`, `head === startSha`, or no chain.
- Candidates are `forBranch(await ledgerRepoKey(worktree), branchName, cardRef.toUpperCase())`. A move recorded for
  another card or another branch is never a candidate.
- It walks depth-first from `startSha`: at node `x`, it tries every candidate with `from === x` (newest first) whose
  `to` is not yet visited and whose link is valid. It succeeds when it reaches `head`. Depth is capped (16) and a
  visited set prevents cycles.
- A link is valid as follows (any git failure means invalid, fail closed):
  - `sign-off`: `rev-parse from^{tree} === rev-parse to^{tree}`, **and**
    `rev-list --count from --not <base>` equals `rev-list --count to --not <base>`. Here
    `<base> = await baseTarget(worktree, baseBranch)`; with no `baseBranch`, the link is invalid. This is the card's
    "same commits since the merge base with the base branch".
  - `conflict-merge`: `to` is a commit with at least 2 parents (`rev-list --parents -n 1 to`), and
    `merge-base --is-ancestor from to`. The recorded `to` is by construction the tip `conflict-ff` checked and moved
    to, so "new tip equals the recorded tip" is the link match itself.
- A gap means no candidate from some node. A wrong tree, a different count, or an unrecorded hop also returns null.

Note label map for `runnerMoveNote`: `sign-off` -> `sign-off`, `conflict-merge` -> `conflict merge`. Distinct kinds
are joined in chain order with ` + `. SHAs are cut to 8 characters (as in the existing `head_moved` note).

- One link: `HEAD moved by the runner (sign-off): 39ad39b9 -> 26f78629, accepted`
- A chain: `HEAD moved by the runner (conflict merge + sign-off): <startSha8> -> <head8>, accepted`

### 4.2 The hook in `apps/runner/src/git/git.ts` (reuse `noteMove`)

```ts
export interface BranchMove { repo; branch; from; to; why; cardRef?: string; kind?: RunnerMoveKind } // kind as a string union here, no import from branch-moves
export interface MoveTag { cardRef: string; kind: 'sign-off' | 'conflict-merge' }
type MoveRecorder = (m: BranchMove) => Promise<void>;
let moveRecorder: MoveRecorder | null = null;
export const setBranchMoveRecorder = (fn: MoveRecorder | null): void => { moveRecorder = fn; };

async function noteMove(cwd, branch, from, to, why, tag?: MoveTag): Promise<void> {
  const m: BranchMove = { repo: cwd, branch, from, to, why, ...(tag ?? {}) };
  if (moveLog) try { moveLog(m); } catch {}
  if (tag && moveRecorder) try { await moveRecorder(m); } catch {}   // awaited: the guard may read it next
}
```

- `casUpdateRef(cwd, ref, next, old, why, tag?: MoveTag)` and
  `moveBranchAt(worktree, branch, checked, why, op, onFail?, tag?: MoveTag)` pass `tag` through. Existing callers
  stay as they are: untagged moves are logged exactly as today and never recorded.
- `runner.ts:765-773`: `setBranchMoves(BranchMoves.forRoot(this.paths.root))` and
  `setBranchMoveRecorder(recordBranchMove)`, next to `setConflictRecords` / `setBranchMoveLog`.
- `branchMoveLine` stays the same (optionally append the card ref).

### 4.3 Tagging the two move kinds

- `git/sign-off.ts` `sealBranch(worktree, o: { branch; base; id; cardRef?: string })`: when given, line 186 calls
  `casUpdateRef(worktree, ref, r.tip, old, 'sign off commits', { cardRef: o.cardRef, kind: 'sign-off' })`.
- `supervisor.ts:3483` `sealSignOff` passes `cardRef: s.msg.brief.card.ref`.
- `git/completion.ts:276` passes the card ref if the completion payload has one (harmless otherwise: completion runs
  after finalize).
- `devops/conflict-ff.ts:197` and `:208`: for `t.kind === 'card'`, pass `{ cardRef: t.ref, kind: 'conflict-merge' }`.
  Working-branch targets stay untagged.
- `signOffRange` in the pre-shift rebase (`rebase.ts:435`) runs before `startSha` is read, so it needs no tag.

### 4.4 The guard (`apps/runner/src/shifts/guard.ts`, `runGuard`)

Only the branch for roles that may not commit changes. Roles that commit are untouched.

```ts
// GuardInput gains:
onRunnerMoveAccepted?: (m: { from: string; to: string; links: RunnerMove[] }) => void;

// runGuard, after `head` is read:
let since = input.startSha;
if (!input.permissions.mayCommit && head !== input.startSha) {
  const links = await runnerChain(input, head);      // input carries worktree, branchName, cardRef, baseBranch, startSha
  if (links) {
    since = head;                                     // the runner's moves are not this shift's changes
    input.onRunnerMoveAccepted?.({ from: input.startSha, to: head, links });
  }
}
const all = await changedPaths(input.worktree, since, exemptOpts(input));
...
if (!input.permissions.mayCommit && (head !== since || changed.length > 0)) { /* same rule, same detail text */ }
```

- With no valid chain, `since === startSha`, so the codes, the messages and the `changed` list are byte-identical to
  today (requirement 4).
- With a valid chain, a conflict merge's files are no longer counted, but anything dirty in the worktree still is
  (the dirty paths come from `git status`). An agent commit on top of an accepted tip makes `head` differ from the
  chain end, so the chain fails and today's violation follows.
- `mergeExemptions` inside `changedPaths` gets `since` as well. With `since === head` the committed range is empty,
  so this is a no-op.
- The other rules (`wrong_branch`, `commits_on_other_branch`, ...) are unchanged.

### 4.5 The read-only rollback (`supervisor.ts:2602-2611`)

Do not let the end of a read-only shift undo a runner move (the GWP-45 path). Before calling
`resetReadOnlyWorktree`:

```ts
const tip = await revParse(wt.path, `refs/heads/${wt.branchName}`);
const target = tip && tip !== s.startSha && (await runnerChain(chainInputOf(s), tip)) ? tip : s.startSha;
await resetReadOnlyWorktree({ worktree, branchName, startSha: target });
```

`resetReadOnlyWorktree` itself stays the same. When nothing but accepted runner moves happened, `head === target`, so
it returns early and moves nothing. When the agent itself changed something, the rollback goes to the accepted tip,
which keeps the signed-off commits and the Rule D record in step. Residual: if the agent committed on top of a runner
move, there is no chain to `tip`, so the rollback goes to `startSha` as today. With 4.6 in place, a sign-off can no
longer land during a read-only shift, so this case is narrow.

### 4.6 Sign-off ordering (requirement 3): a per-card barrier

New small helper, e.g. `apps/runner/src/shifts/card-barrier.ts` (pure, unit-testable):

```ts
export class CardBarrier {
  /** Registers shiftId as possibly rewriting the card branch; returns the release (idempotent). */
  hold(key: string, shiftId: string): () => void;
  /** Resolves when no other holder of `key` remains, or after `timeoutMs`. */
  waitOthers(key: string, shiftId: string, timeoutMs: number): Promise<'clear' | 'timeout'>;
}
export const SIGN_OFF_WAIT_MS = 120_000;
```

In `ShiftSupervisor`:

- Key: `${msg.brief.project.id}:${msg.brief.card.ref}`.
- **Hold**: in `run`, for a shift with `msg.worktree` (mode not `readonly`) and `permissions.mayCommit`, take
  `s.releaseCardBarrier = this.cardBarrier.hold(key, shiftId)` before the worktree is prepared. Release it right
  after the Rule D block (`supervisor.ts:2630`, i.e. after the last `sealSignOff` and `recordTip`), on every early
  return of the end path, and as a fallback in the `finally` at `:1091` (where `releaseWorktree` runs).
- **Wait**: in `run`, in the `else if (msg.worktree)` branch (`:1740`), before `syncMainIntoWorking` /
  `ensureWorktree` / `rebaseOntoBase` (finalize's pre-shift rebase moves the branch too), call
  `await this.cardBarrier.waitOthers(key, shiftId, SIGN_OFF_WAIT_MS)` for every new shift of the card. On `'timeout'`,
  log a WARN and add a progress note ("the previous shift of <card> was still ending; started anyway"), then go on.
  The guard chain (4.4) covers what follows.
- Why wait for every new shift, not only read-only ones: a committing successor (a tester after a build) would
  otherwise race the seal's compare-and-swap, and the seal would sign the successor's commits with the previous
  shift's identity. Read-only shifts take no hold, so parallel reviewers never wait for each other.
- Waiting happens before `holdWorktree` / `writerStart`, and the end path that resolves the barrier waits on nothing
  the new shift holds, so it cannot deadlock. After a runner restart the map is empty, so nothing waits (no process
  from before is still ending).

### 4.7 The card-thread note (requirement 5)

At `supervisor.ts:5333`:

```ts
let accepted: { from: string; to: string; links: RunnerMove[] } | undefined;
const violations = await runGuard({
  ...this.guardInput(s, s.worktree.path, s.startSha),
  onRunnerMoveAccepted: (m) => { accepted = m; },
});
if (accepted) await this.noteRunnerMove(s, accepted);   // before the violations check: the note is true either way
```

`noteRunnerMove`:

- Build the line with `runnerMoveNote`.
- Deduplicate per shift (`s.runnerMovesNoted: Set<string>` keyed `${from}>${to}`), since the guard runs on every
  report attempt.
- `this.log.info`, `this.addProgress(s, 'status', line)` and `await this.submit(s, { kind: 'comment', note: line })`.
  This is the same runner-to-server card thread path as the `head_moved` discard note (`:2560`) and the submodule
  note (`:5328`). No new endpoint.

### 4.8 Sandbox and privacy

Add `'branch-moves.json'` to `RUNNER_PRIVATE` (`adapters/claude-policy.ts:325`) and to the CEO turn deny list
(`ceo/turn-files.ts`, next to `conflicts.json`). Agents must not be able to forge a link. The file holds shas, branch
names and card refs only.

## 5. Files to change

| file | change |
|---|---|
| `apps/runner/src/git/branch-moves.ts` (new) | store, `recordBranchMove`, `runnerChain`, link validation, `runnerMoveNote` |
| `apps/runner/src/git/git.ts` | `MoveTag`, optional `tag` on `casUpdateRef` / `moveBranchAt` / `noteMove`, `setBranchMoveRecorder`, `BranchMove` gains `cardRef?`/`kind?` |
| `apps/runner/src/git/sign-off.ts` | `sealBranch` takes `cardRef?` and tags its move |
| `apps/runner/src/git/completion.ts` | pass the card ref to `sealBranch` when known |
| `apps/runner/src/devops/conflict-ff.ts` | tag the two card-branch moves `conflict-merge` |
| `apps/runner/src/shifts/guard.ts` | `onRunnerMoveAccepted` on `GuardInput`; read-only check measures from the accepted tip |
| `apps/runner/src/shifts/card-barrier.ts` (new) | `CardBarrier`, `SIGN_OFF_WAIT_MS` |
| `apps/runner/src/shifts/supervisor.ts` | `sealSignOff` passes the card ref; barrier hold/release/wait; rollback target (4.5); `noteRunnerMove` at the guard call |
| `apps/runner/src/runner.ts` | install `setBranchMoves` and `setBranchMoveRecorder` |
| `apps/runner/src/adapters/claude-policy.ts`, `apps/runner/src/ceo/turn-files.ts` | `branch-moves.json` is runner-private |
| tests (below) | new cases; existing suites unchanged |

## 6. Acceptance criteria -> design -> tests

Unit tests use `makeRepo` / `tmp` from `test/helpers.ts` and a `BranchMoves` set per test (`setBranchMoves` in
`beforeEach`, `null` in `afterEach`), the same way `conflict-ff.test.ts` sets its records. Suggested new file:
`apps/runner/test/guard-runner-moves.test.ts`.

| criterion | covered by | test |
|---|---|---|
| sign-off rewrite with the same tree and count during a reviewer shift: no violation, and the `(sign-off)` note | 4.1 sign-off link, 4.4, 4.7 | reviewer input with `startSha` = A; run `sealBranch(..., { cardRef })` (records through the recorder); `runGuard` returns `[]`; `onRunnerMoveAccepted` gets A -> A'; `runnerMoveNote` equals `HEAD moved by the runner (sign-off): <A8> -> <A'8>, accepted` |
| recorded DevOps conflict merge before a pre-review shift: no violation, and the `(conflict merge)` note | 4.1 conflict-merge link, 4.4 (`since = head`, so the merged files are not counted) | record `{kind:'conflict-merge', from: A, to: M}` (M = merge of base into A), move the branch to M, pre-review role (`mayCommit:false`, `roleKey:'pre-reviewer'`); `[]` and the note |
| chain conflict merge then sign-off | DFS chain | A -> M (conflict-merge), M -> M' (sign-off of M); `[]`, and the note reads `(conflict merge + sign-off)` with A -> M' |
| unrecorded move: violation exactly as today | no candidate, so `since = startSha` | `git commit --amend` / `update-ref` with no record: same `rule` and same `detail` string as today |
| recorded sign-off-like rewrite with a different tree: violation | tree check | record A -> B where B's tree differs: violation |
| recorded move that adds a commit: violation | count check (sign-off); and the head != chain end case | (a) record A -> B where B = A + 1 commit, same tip tree (empty commit): violation; (b) a valid sign-off A -> A', then an agent commit on top (HEAD = A' + 1): violation |
| move recorded for another card or branch: not accepted | `forBranch(repo, branch, cardRef)` | the same valid sign-off recorded with `cardRef:'GWP-99'`, and once with another branch: violation |
| supervisor: no sign-off while a read-only shift runs | 4.6 | (1) `CardBarrier` unit tests: `waitOthers` resolves on release, ignores the caller's own hold, times out. (2) A harness test (style of `test/sign-off-paths.test.ts`, `startHarness` + `ScriptedAdapter`): a build shift with sign-off on commits unsigned after its handoff, so the shift-end seal has work; start a reviewer shift for the same card meanwhile; assert the reviewer's start head (the `head <sha> at start` log line) is the signed tip and its report is not refused by the guard |
| existing readonly-dirty-start and guard tests pass unchanged | untagged moves and committing roles behave as before; with no store set, `runnerChain` returns null | run `readonly-dirty-start`, `guard`, `guard-hook`, `guard-internal-ref`, `architect-guard`, `tester-guard`, `base-merge-guard`, `sandbox-stubs-guard`, `review-symlink-guard`, `sign-off`, `sign-off-paths`, `conflict-ff`, `readonly-design`, `supervisor`, `gate-fixes-4/5/6-supervisor`, one file at a time |
| rollback keeps an accepted move (GWP-45 path) | 4.5 | read-only shift, valid recorded sign-off during it, no agent change: `resetReadOnlyWorktree` is not called with the old sha and the branch stays at the signed tip |
| UAT: a card with a sign-off between build and review reaches finalize; a pre-review after a conflict merge lets `aom review approve` through | 4.4 + 4.6 | manual, on UAT (the tester or owner); not a unit suite |

## 7. Risks and traps

- **Do not loosen the role.** The chain only changes the baseline for roles that may not commit, and only when
  every hop is a runner-recorded move of this card and branch. Dirty files, agent commits and branch switches are
  judged exactly as before.
- **Fail closed everywhere.** No store, an unreadable store, a missing `baseBranch`, or a git error in a link check
  all mean no chain and today's violation.
- **`noteMove` must await the recorder.** If the write is fire-and-forget, the guard can read before the record lands.
  A failing write must never fail the move (wrap it, as `noteMove` already does for the log).
- **Use the repo key, not the cwd.** `conflict-ff` moves from the main clone, the guard reads from the worktree. Both
  go through `ledgerRepoKey`.
- **Append, don't replace.** Unlike `ConflictRecords.record`, a newer record must not overwrite an older one for the
  same branch: the chain needs both.
- **Barrier release on every path.** The end path has early returns (re-check, leaving the box, usage limit). Release
  in the outer `finally` too, or the next shift waits the full timeout.
- **Review evidence binding is unchanged.** Accepting a conflict merge in the guard does not change what the review
  approved. The server's head binding (build evidence `headSha`) still decides whether the review covers the merge.
  Out of scope here.
- **Leftovers commit at shift end** (`supervisor.ts:2569`) can also add a commit after a handoff. With the barrier it
  no longer overlaps a successor. Without the barrier (timeout) it is an extra commit and still fails, by design.

## 8. Recommendation

Build sections 4.1-4.8. Keep requirement 1 (the guard chain) as the safety net even though the barrier removes the
normal race. Leave for the testers: UAT runs of one card through build, sign-off, review and finalize, and one card
through a DevOps conflict merge followed by pre-review and `aom review approve`.
