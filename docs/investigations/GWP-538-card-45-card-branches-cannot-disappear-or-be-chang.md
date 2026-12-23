# GWP-538: card branches cannot disappear or be changed by another session

Scope: `apps/runner` only (target branch `development`). This report covers three items:

- R1: the read-only rollback deletes refs that it did not change (the GWP-444 lead).
- R2: a session without the main-clone shield can leave another card's branch changed.
- R3: Codex with its own profile and without the shield can still plant empty files under `.git/refs`.

## 1. Questions

1. Can the read-only rollback (`shifts/repo-snapshot.ts`) delete or reset a branch that another session or the runner
   changed during the shift? If so, how can it tell its own shift's changes from other writers' changes, safely under races?
2. When the shield is not available, how do we stop a session from leaving another card's branch changed, without bringing
   back the per-command branch fence that plants empty files (GWP-480)?
3. Which path can still create an empty file under `.git/refs`, and how do we close it?

## 2. Findings

### 2.1 R1: the rollback attributes every unexplained ref change to the read-only shift

`compareRepo` (repo-snapshot.ts:483) compares every ref except `refs/remotes/*`, `refs/stash` and the card branch. A ref is
excused only in these cases:

- E1: the runner's journal (`ref-journal.ts`) says the runner wrote **exactly the current value**.
- E2: the branch is in `committingBranchesSince` (supervisor.ts:545). This list is in memory only: it holds the card
  branch of each committing shift whose window overlaps the read-only shift.
- E3: origin has exactly the current value, and the move is a fast-forward.

Every other difference becomes `readonly_ref_changed`. Then `restoreOnce` (repo-snapshot.ts:842) handles it like this:

- a ref that was not in the snapshot gets `delete <name> <now>`;
- a moved ref gets `update <name> <start> <now>`.

The guard (`readOnlyRepoViolations`) reports the same set as the shift's violation.

These gaps let a ref that another writer changed reach the restore and be deleted or reset. All of them happen in normal
operation:

| Gap | Example |
|---|---|
| E1 needs the exact final value | The runner creates `guildwise/gwp-444-…` for a Build shift (journal value X), and then the builder commits (Y). E1 fails. E2 is the only excuse left. |
| E2 is in memory and keyed by branch name | After a runner restart, a resumed read-only shift keeps its first snapshot, but the windows of shifts that ended before the restart are lost. A builder's second branch (`backup/x`, or a second card-named branch) is never in E2. |
| A sibling worktree's branch is not recognised | A branch checked out in another linked worktree of the clone (another card, a chat, DevOps or a person) is still treated as the read-only shift's change. |
| Another card's branch name is not used | `guildwise/gwp-444-…` names GWP-444. A reviewer of another card cannot have a legitimate reason to touch it, yet it is rolled back as that reviewer's change. |
| The packed-refs path has no compare-and-swap | repo-snapshot.ts:865-873 runs `update-ref -d <name>` with no old value, then `update-ref <name> <a>` with no old value. A ref that another writer moved in between is deleted or overwritten. |

The ref transaction itself is compare-and-swap (`update a b`, `delete b`, `create a`), so nothing is overwritten **between
the check and the write**. The defect is the attribution: an unexplained change is put back by default. The GWP-444 branch
disappeared during a Build shift. That matches "created or moved by its own session while a read-only shift of another card
on the same clone was running, and not excused": the rollback deleted it with `delete <name> <Y>`.

What a read-only session can physically do: with the sandbox on, a read-only role cannot write any ref. `commonDirFence(…,
mayCommit=false)` denies `refs`, `objects`, `logs` and `worktrees`, and Codex's table gives the common dir `read` only. The
rollback therefore matters for sandbox-off (or best-effort and unavailable) sessions. In those cases the runner cannot prove
who wrote a ref, so it needs positive evidence. The owner's constraint applies: "when in doubt, leave the ref and report it".

The earlier owner decision on GWP-358 (ledger 6c6defac) still holds: when a read-only shift is running, a move of **main**
that is not excused is put back, because no session can write main and the runner journals its own writes.

### 2.2 R2: without the shield nothing fences other branches, and nothing undoes a change

Since GWP-480 the volatile part of the ref fence (`branchRefFence`: every sibling file and folder under `refs/heads`) is bound
only by the shield (`mainCloneShieldArgs`, `--ro-bind-try`). This is the state per platform and runtime:

| Session | Other branches fenced? |
|---|---|
| Claude Code, Linux, shield on | yes (one-shot ro bind) |
| Claude Code, Linux, shield unavailable or off (`shieldCommand` fallback, bwrap < 0.9, WSL drvfs, `mainCloneShield: off`) | **no**: `denyWrite` gets `stableRefFence` only (claude-policy.ts:605) |
| Codex own profile, Linux, shield on | yes |
| Codex own profile, Linux, shield unavailable | yes, but it plants (see 2.3) |
| Harness box (opencode, Gemini, Codex in harness, boxed Claude) | yes (one-shot `refFence`, optional binds) |
| macOS (Seatbelt, macOS box) | yes (full `refFence`, no mount points) |
| sandbox `off` | no |

When the fence is missing, the guard is all that is left. `otherBranchViolation` (guard.ts:1278) has three gaps:

- It looks only at branches that exist **now** and whose value changed. A **deleted** branch is never a candidate.
- A move to a commit that this shift did not make (for example `git branch -f guildwise/gwp-444-… origin/development`) passes,
  because `madeByThisShift` is false.
- Even when it reports `commits_on_other_branch`, the branch stays changed.

The only signal today is the one-time WARN in `shieldCommand` ("the other branches are not OS-fenced"). This is also a
second, independent way a card branch can disappear: a builder without the shield cleans up "stale" branches with
`git branch -D`.

A real block is not possible without the per-command fence. To create or move its own branch, a session needs write access
to the folder that holds it (git writes `<name>.lock` and renames it). In that folder the session can also unlink a sibling's
file. Only a per-file bind stops that, and a per-command bind of a volatile path is exactly what plants empty files
(GWP-480). So R2 has to **detect and undo** at the end of the shift.

### 2.3 R3: Codex's fallback rebuilds the profile with the whole fence

`CodexAdapter.shieldedProfiled` (codex.ts:1253) builds the command with the stable fence. If `shieldCommand` does not wrap
it, the adapter returns `build(false)`. `codexFilesystem` (codex.ts:298) then puts the **whole** `refFence`, including every
sibling branch path, into the `[permissions.aom.filesystem]` table. On Linux, Codex builds a new bubblewrap per command from
that fixed table. A branch deleted during the session is then re-created on the host as an empty read-only file: the same
defect GWP-480 fixed for Claude. This is the only per-command list left that still carries `refs/heads` paths on Linux:

- Claude uses `stableRefFence` on Linux, shielded or not.
- The harness box and the DevOps outer box are one-shot and filter by `exists()`, with optional binds.
- Seatbelt creates no mount points.

The pre-fetch clean-up from GWP-480 (`git/empty-refs.ts`, called from `git()` before `fetch`/`pull`) removes a plant before
the runner's next fetch. However, the read-only snapshot and restore read refs with `for-each-ref`, and `readRefs` throws
`a ref is broken`. A plant during a read-only shift therefore quarantines the clone, and the empty file stays there until the
next fetch.

I checked the main clone on this workstation: there is no empty file and no dot-stub under `.git/refs`.

## 3. Options

### R1: how the rollback tells its own changes apart

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| A. Per-session reference-transaction journal (a hook for every session's git) | exact for git writes | needs hooks in every runtime's sandbox (today all sessions use `hooksPath=/dev/null` for security), and a writable journal per session; trivially bypassed with sandbox off | rejected: wide, fragile |
| B. A unique committer identity per read-only session, read from the reflogs | positive evidence of "own" | a deleted ref loses its reflog; identity env goes through every adapter; spoofable | rejected |
| C. Skip the ref rollback entirely when the session's sandbox was enforced | simple, and correct when sandboxed | does nothing for sandbox off, which is the case the rollback exists for; still needs D for that | partial, not enough alone |
| **D. Attribution by trusted runner facts: own evidence first, then evidence of another writer, then "another writer was live → leave and report", else own** | uses only what the runner knows (journal, worktree admin dirs, card names, writer windows, this checkout's HEAD reflog); stays inside repo-snapshot and the supervisor; when in doubt it leaves the ref and reports it | a sandbox-off read-only agent that writes a ref while another session runs is reported, not undone | **recommended** |

### R2: block or undo

| Option | Verdict |
|---|---|
| Put `branchRefFence` back into the per-command list when the shield is missing | rejected: it plants (GWP-480, constraint) |
| Claude/Codex deny rules (`git branch -D`, `update-ref`) | defence in depth only; bypassed by `git -C`, by a script or by writing the file directly; not a block |
| Refuse to start a committing session without the shield | breaks Debian 12, WSL and `mainCloneShield: off` hosts (the constraint says it must work there) |
| **Undo at the end of the shift: compare other cards' branches with the start, put back with compare-and-swap, report on the card** | **recommended** |

### R3

| Option | Verdict |
|---|---|
| **Codex Linux table always gets `stableRefFence` (shielded or not); the unshielded session is then covered by R2's undo** | **recommended**: the same split as Claude |
| Keep the full fence and clean up the plants afterwards | rejected: the plant breaks git while the session runs |

## 4. Design

### 4.1 R1: attribution in the read-only rollback (`apps/runner/src/shifts/repo-snapshot.ts`)

**Data model.**

```ts
export interface RepoChange {
  rule: ChangeRule; detail: string; kind: 'ref' | 'file' | 'packed' | 'head'; name: string;
  /** who the change is put on: 'shift' = restored + violation (today), 'other' = left as is and reported */
  by: 'shift' | 'other';
  /** for 'other': why (one short phrase, shown in the log and the card note) */
  why?: string;
}

export interface CompareOpts {            // existing fields unchanged, plus:
  /** refs/heads/<x> only the runner or the owner may move: main, the project working branch, the card's base */
  protectedBranches?: readonly string[];
  /** true for a branch that names another card (a card ref that is not this shift's, or the card prefix of another card) */
  otherCardBranch?: (branch: string) => boolean;
  /** another session with a git write scope ran on this clone during the shift, or that cannot be known (runner restart) */
  otherWriterLive?: () => boolean;
}
```

`RefState` gets an optional `checkedOut?: string[]`: the branches that are HEAD of another linked worktree of the clone. It
is read at the snapshot with file reads only: `<common>/worktrees/*/HEAD`, skipping `pin.adminDir`, `ref: refs/heads/<b>`
lines. It is optional so that `loadSnapshot` still accepts a stored snapshot from an older runner (a resumed shift). The
compare also reads the same list at the end and uses the union.

**Rules.** The rules run in `compareRepo` for `kind: 'ref'` changes, after E1–E3, in this order. File, `packed` and `head`
changes stay `by: 'shift'`.

1. **Own evidence → `shift`.** The new value is a commit that this checkout's HEAD pointed at through a commit-creating
   action since the snapshot. Read `<pin.adminDir>/logs/HEAD` directly with fs (the pinned admin dir, never through the
   worktree's `.git`). Take the entries with timestamp ≥ `takenAtMs/1000 - 2` and leave out `checkout:`, `reset:` and the
   rebase start/finish entries, as `shiftHeadShas` in guard.ts does.
2. **Protected → `shift`.** The ref is not under `refs/heads/` (tags, `refs/guildwise/*`, `refs/replace/*`, `refs/notes/*`,
   …), or it is in `protectedBranches`. No session can write these (fenced), and the runner journals its own writes. This is
   unchanged from today and keeps the GWP-358 decision for main.
3. **Evidence of another writer → `other`.** One of:
   - E4, sibling checkout: the branch is in `checkedOut` at the start or the end.
   - E5, runner-touched: the journal has **any** entry for that ref since the snapshot (the runner created, moved or
     deleted it, and a later change is by that card's session).
   - E6, another card's branch: `otherCardBranch(branch)` is true.
4. **Doubt → `other`.** When `otherWriterLive()` is true, the reason is "changed while another session ran on this clone".
5. **Otherwise → `shift`** (today's behaviour).

Then:

- `restoreOnce` builds the transaction from `by === 'shift'` changes only.
- `pendingAfter` keeps only `shift` items.
- The verification step (`left`) counts only `shift` changes, because `other` refs are expected to differ.
- `restoreRepo` returns `{ undone: RepoChange[]; left: RepoChange[] }`, or keeps the array return and adds a second exported
  function. The builder picks one and updates every caller (supervisor `restoreRepoAtEnd` is the only production caller;
  check the tests).

**Race safety.**

- Keep the compare-and-swap transaction.
- Fix the `packed` path (repo-snapshot.ts:865-873) the way `retryPending` already does it:
  `update-ref -d <name> <cur>` with the current value, then `update-ref <name> <a> ''` (create only).
- When the transaction fails, read the refs again once. An own ref whose value differs from the value the plan saw was
  moved during the restore. It becomes `other` ("moved during the rollback"), and the transaction runs again once for the
  rest. A second failure is a `RestoreError`, as today (quarantine).
- A ref that is `other` is never written. A ref that changes again after the check makes its compare-and-swap line fail. It
  is never overwritten.

**Guard (`guard.ts`).**

- `readOnlyRepoViolations` turns only `by === 'shift'` changes into violations (`violationsOf`).
- It sends `other` changes to `input.onWarn`, one line each: `<ref> <what> during this shift: left as is (<why>)`.
- `repoCompareOpts` fills the new options:
  - `protectedBranches` from `input.protectedBranches` plus `input.baseBranch`;
  - `otherCardBranch` from `cardRefOfBranch(b, projectKey, ownTicket)`, where the result is non-null and not equal to
    `cardRef`, or the branch starts with `cardBranchPrefix`/`CARD_BRANCH_PREFIXES` and does not carry this card's ref;
  - `otherWriterLive` from a new GuardInput callback.
- `GuardInput` needs `cardRef`, `projectKey`, `ownTicketBranchPart`, `cardBranchPrefix` and `protectedBranches` in the
  `Pick` of `readOnlyRepoViolations`/`repoCompareOpts`.
- Keep `cardRefOfBranch` in guard.ts. repo-snapshot gets only the function, so there is no import cycle (guard.ts imports
  repo-snapshot.ts).

**Supervisor (`shifts/supervisor.ts`).**

- `committingWindows` gets `clone: string`, the resolved common dir. It is filled where `noteCommittingShift` is called
  (supervisor.ts:2503); `cloneRootOf`/the pinned common dir is fine.
- New `otherWriterLiveSince(sinceMs, except, clone)`: true when a window of another shift on the same clone overlaps, **or**
  when `sinceMs` is earlier than this runner process's start time. In that case the windows before the restart are unknown,
  so the answer is "doubt" and the ref is left.
- `repoGuardInput(s)` passes `cardRef`, `projectKey`, `ownTicketBranchPart`, `cardBranchPrefix`, `protectedBranches`
  (`protectedBranchesOf(s)`) and `otherWriterLive`.
- `restoreRepoAtEnd`: after the restore, when `left` is not empty:
  - log a WARN;
  - add a sentence to the card comment: "Left as is (changed by another writer during this shift): <list>. Check them if
    they look wrong."
  - These are not guard violations.

The existing comment and violation for `undone` stay as they are.

**What stays the same.** The snapshot still leaves out `refs/remotes`, `refs/stash` and the card branch. Config, hooks, info
and the pointer are unchanged. The quarantine and `retryPending` are unchanged; retryPending already uses compare-and-swap
and already refuses a third value.

### 4.2 R2: undo another card's branch change at the end of an unfenced committing shift

New module `apps/runner/src/shifts/other-branches.ts`. Keep it pure where possible and reuse guard helpers:

```ts
export interface OtherBranchChange { branch: string; from?: string; to?: string; own: boolean; why: string }
/** Other cards' branches that differ from the start and are not excused. */
export async function otherBranchChanges(input: GuardInput & {
  refJournal?: () => JournalEntry[]; committingBranches?: () => ReadonlySet<string>;
}): Promise<OtherBranchChange[]>
/** Puts them back in one compare-and-swap `update-ref --stdin` through the runner's git (so it is journaled). */
export async function restoreOtherBranches(repo: string, changes: OtherBranchChange[]):
  Promise<{ restored: OtherBranchChange[]; raced: OtherBranchChange[] }>
```

**Candidates.** Branches in `branchesAtStart ∪ now` (this already exists in GuardInput, taken at the start) whose value
differs (moved, created or **deleted**), excluding:

- the card's own branch (`branchName`);
- `isRunnerOwnedBranch`;
- protected branches (main, working and base keep today's `commits_on_other_branch` rules and the read-only rollback).

A candidate counts only when it is **another card's branch**: `cardRefOfBranch` gives a different card, or it is under the
card prefix with another card's ref, or it is checked out in a sibling worktree (`siblingWorktreeBranches`). Other non-card
branches keep today's provenance rules and WARN (card 9).

**Classification.**

- Own evidence first. The new tip is one of this worktree's HEAD reflog shas since the start (`shiftHeadShas`), or
  `madeByThisShift` is true. The change is `own: true` and is restored. The existing `commits_on_other_branch` violation
  still names it.
- Excused, left as is:
  - the runner's journal since `startedAtMs` touched the ref;
  - the branch is in `committingBranchesSince(startedAtMs, shiftId)` (that card's session is live);
  - `isSyncOnly` (origin's tip).
- Otherwise it is restored (`own: false`), and a card comment is posted (not a violation, because it is not proven to be this
  session's change):

  "The runner put back <branch> (<moved a→b | deleted, was a | created at b>): it changed during this shift, which ran
  without the other-branch fence (main-clone shield unavailable). To keep the change, run `git update-ref refs/heads/<branch>
  <b>` in <clone>."

  The comment always names the value that was removed, so nothing is lost: the commits stay in the object store.

**When it runs.** In the supervisor's end-of-shift path for a **committing worktree shift whose session ran without the
other-branch fence**, after `runGuard` and before the report is submitted. Put it next to where `restoreRepoAtEnd` is called
for read-only shifts (supervisor.ts ~1533, ~3445, ~3473), so that stop, crash and normal end are all covered. Read-only
shifts are already covered by R1.

**Knowing "without the fence".** Add `otherBranchesFenced?: boolean` to `RuntimeSession` (adapters/types.ts). Set it in each
adapter:

| Adapter | `otherBranchesFenced` |
|---|---|
| Claude Code | `shielded.wrapped === true`, or the platform is `darwin` |
| Codex own profile | `cmd.wrapped === true`, or `darwin` |
| Harness box | `true` |
| sandbox `off` | `false` |

Undefined means unfenced (fail safe). A resumed shift whose session record does not have the flag is treated as unfenced.

**Other changes.**

- Fix `otherBranchViolation` so that a **deleted** other-card branch is a candidate. It has no own evidence, so the result is
  the notice above, not a violation.
- WARN text in `shieldCommand`: "…the other branches are not OS-fenced; changes to them are put back at the end of each
  shift".
- The own card branch is never a candidate, so it stays writable with and without the shield.
- The restore goes through the runner's `git()`, which carries the journal hook. A concurrent read-only shift's rollback
  therefore sees it as the runner's change (E1/E5) and leaves it.

### 4.3 R3: no per-command list carries `refs/heads` on Linux

- `adapters/codex.ts` `codexFilesystem`: on any platform other than `darwin`, always `stableRefFence(i.cwd)`, whatever the
  value of `shielded`. On `darwin`, the full `refFence`, which is safe because Seatbelt creates no mount points. After that
  `shielded` no longer changes the table. Remove the parameter, or leave a comment that it only matters for documentation,
  and simplify `shieldedProfiled` (`build(false)` and `build(true)` now give the same table on Linux). The unshielded Codex
  session reports `otherBranchesFenced: false`, so R2 covers it.
- Self-repair where a plant would otherwise break the runner. Call `removeEmptyLooseRefs(pin.commonDir, log)` (git/empty-refs.ts,
  unchanged) in these places:
  - before `snapshotRepo` and before `restoreRepo`/`pendingAfter` read refs, because `readRefs` throws on a broken ref and
    quarantines the clone;
  - once at the end of every shift on a linked worktree.
  It removes only 0-byte regular files, never folders, and keeps its own skip rules.
- Do not bring back any placeholder file. `commonDirFence`'s existing `info/`, `packed-refs` and `objects/info` creation is
  valid git state and is not under `refs`.

### 4.4 Files to change

| File | Change |
|---|---|
| `src/shifts/repo-snapshot.ts` | `by`/`why` on RepoChange; new CompareOpts fields; `checkedOut` in RefState; own-evidence reader for `<adminDir>/logs/HEAD`; attribution rules; restore, pending and verify use only `shift`; packed path made compare-and-swap; one re-plan after a failed transaction; return the `left` list |
| `src/shifts/guard.ts` | `readOnlyRepoViolations` filters `shift` and warns `other`; `repoCompareOpts` fills the new options; `otherBranchViolation` handles deleted branches; exports shared by other-branches.ts (`shiftHeadShas`, `madeByThisShift` if needed) |
| `src/shifts/other-branches.ts` (new) | R2 detection and compare-and-swap restore |
| `src/shifts/supervisor.ts` | `committingWindows.clone`, `otherWriterLiveSince`, runner start time; `repoGuardInput` additions; `restoreRepoAtEnd` card note for `left`; end-of-shift R2 call for unfenced committing shifts; `removeEmptyLooseRefs` before the snapshot/restore and at shift end |
| `src/adapters/types.ts` | `RuntimeSession.otherBranchesFenced?` |
| `src/adapters/claude-code.ts`, `src/adapters/codex.ts`, harness adapter | set `otherBranchesFenced` |
| `src/adapters/codex.ts` | `codexFilesystem`: Linux always the stable fence |
| `src/sandbox/main-clone-shield.ts` | WARN text and module comment |
| `docs/RUNNER.md` | one paragraph: the read-only rollback leaves other writers' refs, and unfenced sessions' changes to other cards' branches are put back at the end of the shift |

`adapters/sandbox-placeholders.ts` is **not** changed (wide blast radius, nothing needed there).

## 5. Tests (builder; real-sandbox suites go to the tester or devbox QA)

**Test first (AC1).** Commit this test on its own first and record its failing output on the card. Then change the code.
New `test/readonly-rollback-other-writers.test.ts`, or a new `describe` in `repo-snapshot.test.ts`, with real git in a temp
dir, using the setup of `repo-snapshot.test.ts`.

Setup: a main clone with `main`, a read-only linked worktree (the pin), and a sibling linked worktree on
`guildwise/gwp-2-x`. Take `snapshotRepo`. Then:

1. `git branch guildwise/gwp-3-new main` in the main clone (another card's branch created, not journaled, no window).
2. A commit in the sibling worktree, which moves `guildwise/gwp-2-x`.
3. Runner-touched: create `guildwise/gwp-4-y` at X and add a journal entry `{ref, old: 0…, new: X}` to `opts.journal`; then
   a commit on top (Y).

Call `restoreRepo` with the same options the supervisor passes today. Expected after the fix: all three refs are unchanged.
Before the fix, 1 and 3 are deleted and 2 is reset, so the test fails.

**AC2.** The same file covers these cases:

- a non-card branch `tmp` created while `otherWriterLive: () => true` survives;
- a deleted other-card branch is not re-created;
- a runner move that is journaled with the exact value is kept, as today.

**AC3.**

- In the same run as the AC1 test, the "own" changes are `update-ref refs/heads/main <other>` and `git tag v-x`. Both are
  restored, and `readOnlyRepoViolations` reports both as `readonly_ref_changed`. The other writers' refs are not in its
  output.
- A commit made in the read-only checkout on a new branch (own evidence through `logs/HEAD`) is restored even while
  `otherWriterLive` is true.
- With `otherWriterLive: () => false`, a `tmp` branch is restored as today.
- Race test: an injected `isAncestor`/hook that moves a planned ref between the plan and the transaction gives `left`, not
  a quarantine, and the ref keeps the value of the other writer.
- Packed compare-and-swap test: a packed own ref that another writer moved during the restore is not overwritten.

**AC4 and AC5.** New `test/other-branches.test.ts` (real git, unit level):

- Setup: a card worktree on `guildwise/gwp-1-a`, branches `guildwise/gwp-2-b` and `guildwise/gwp-3-c` at the start. The
  session moves `gwp-2-b` (a commit made in the card worktree and `branch -f`), deletes `gwp-3-c` and creates
  `guildwise/gwp-4-d`. Expected: all three are put back, the moved one is reported as a violation, and the others as card
  notices with the removed values.
- Excused cases are left: the journal touched the ref, the branch is in `committingBranches`, or the move is sync-only.
- The own card branch was created and moved during the shift: it is untouched and there is no finding.
- Supervisor-level test (follow `guard-runner-moves`/`readonly-dirty-start`): with `otherBranchesFenced: false` the undo
  runs, and with `true` it does not.
- The shield is forced off (`mainCloneShield: 'off'`), and the probe returns `bwrap too old for --tmp-overlay (0.8.0)`
  (Debian 12). For both:
  - `ClaudeCodeAdapter` reports `otherBranchesFenced: false`, and so does Codex;
  - `shieldCommand` returns the command unwrapped.

**AC6.** These are unit tests on the generated lists and args:

- Claude Linux `denyWrite`, shielded and unshielded: no path under `<common>/refs/heads`.
- Codex `codexFilesystem` Linux, `shielded` true and false: no key under `<common>/refs/heads`. This one fails before the
  R3 fix.
- `mainCloneShieldArgs`: the branch paths appear only as `--ro-bind-try`.
- `harnessBwrapArgs`: the fence binds are optional.
- darwin lists: unchanged.
- `removeEmptyLooseRefs` is called before `snapshotRepo`: a 0-byte `refs/heads/x` placed by the test does not quarantine
  a read-only shift.

For the tester and devbox QA, extend `gate-fixes-6-git-common-real` and `claude-sandbox-real` with an **unshielded** variant
and a Codex own-profile variant: delete a sibling branch after the settings or profile are written, run one shell command,
and assert that nothing exists at that path and that no dot-file was created under `.git/refs`.

**AC7.** grep and a unit test: no code writes an empty file under `refs` (`sandbox-placeholders.ts` is unchanged).

**AC8.** Run `repo-snapshot`, `guard*`, `guard-runner-moves`, `guard-forged-refs`, `readonly-dirty-start`,
`main-clone-shield`, `codex-shield`, `codex-hardening`, `ref-fence-binds`, `git-harden`, `harness-sandbox` and `empty-refs`.
Expect churn where tests assert the Codex Linux table holds sibling branches when unshielded. That change is intended.

## 6. Acceptance criteria → design

| Acceptance criterion | Design | Test |
|---|---|---|
| A reproduction test fails first | 4.1; test committed alone first | AC1 test (cases 1–3) |
| Another session's created or moved branch survives; the runner's changes are kept | 4.1 rules 3–4 (E4/E5/E6, doubt) | AC1 test after the fix, AC2 cases |
| Own-session changes are restored and reported | 4.1 rules 1, 2 and 5; guard filters `shift` | AC3 cases |
| Without the shield, another card's branch is not left changed and the change is reported on the card | 4.2 undo plus violation or card comment | other-branches tests, shield-off and bwrap 0.8 tests |
| The own card branch can be created and moved, with and without the shield | 4.2 excludes the own branch; no fence change for it | other-branches own-branch case; the existing `main-clone-shield`/`ref-fence-binds` tests |
| No empty file or directory under `.git/refs` on any path | 4.3 (Codex stable fence on Linux); Claude already stable; the harness box is optional; Seatbelt has no mounts; the shield uses `-try` | AC6 unit tests and the real-sandbox variants (tester) |
| GWP-480 placeholders are not brought back | nothing creates files under `refs`; `sandbox-placeholders.ts` is untouched | AC7 |
| Existing tests pass | — | AC8 list |

## 7. Risks and residual gaps

- **Sandbox-off read-only agent while another session runs.** A ref it creates or moves under `refs/heads` (not protected,
  not this checkout's commit) is left and reported, not undone. This follows the owner's "when in doubt, leave and report".
  Main, the working and base branches, tags and runner refs are still put back.
- **Blame when two unfenced sessions run at once.** The first session to end puts back the other's change to a third card's
  branch, and the card comment lands on the first card. The comment does not blame the session. A violation is raised only
  with own evidence.
- **Runner restart.** Windows before the restart are unknown, so `otherWriterLive` is true and the doubt rule applies to a
  resumed read-only shift. This is safe, not strict.
- **Conflicts with GWP-537,** which also edits `supervisor.ts` (submit and verdict head; different functions). Expect merge
  conflicts only.
- **Real-sandbox tests** cannot run in the builder's sandbox. List them in the handoff for the tester.
- **Size.** This is a large change across shifts, guard, supervisor and adapters, about 400–600 lines with tests. The card
  is already at risk tier large.
