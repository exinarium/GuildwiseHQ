# GWP-511: Snapshot and restore the repository for shifts on a read-only checkout; symlink-safe `sameClone`

Part 1 of GWP-482. Repository: GuildwiseHQ, `apps/runner` only. Base: `ca800b065`.

## 1. Question

GWP-358 gives a read-only shift on a **card worktree** a snapshot of the shared repository at start (refs including
`main`, tags, `refs/replace`, `refs/notes`, the git config, `hooks/*`, `info/*`, `objects/info/alternates`, the worktree
pointer), a check at report time, a restore at shift end, a card comment, and a fail-closed quarantine. Do shifts that
run on a **read-only checkout** instead (a planning shift with no card worktree; an architect shift before the card's
dependencies have landed) get the same? If not, how should the same machinery be wired in, and what does
`ShiftSupervisor.sameClone` need so a quarantine reached through a symlink is not missed?

## 2. Findings

### 2.1 Which shifts run on a read-only checkout

`apps/server/src/dispatcher/claim.ts` ~241-250 sets `worktree.readOnly = true` in two cases:

1. `stage.id === 'planning'` with no card worktree yet (`path === null && !card.worktree_card_id`). The planning stage
   (`packages/shared/src/workflows/builtin/code-v6.ts` ~57) is claimed by the `planner` role (`allowedTools: read, shell`,
   `mayCommit: false`). When no planner is hired, the `architect` takes it as the fallback role (`edit`, `mayCommit: true`).
2. An `investigate*` stage card that is not investigation-only, has no worktree and has a dependency that has not landed
   (backlog #80). This is always the architect.

`brief.ts` ~1075 turns that into `msg.worktree.mode === 'readonly'`.

So the trigger is **the checkout mode, not the role**. The architect is not `isReadOnlyWorktreeRole` (it may edit and
commit), but on a read-only checkout it has no branch of its own, so nothing it does may change the shared repository.

### 2.2 What the runner does for that mode today (confirmed: no snapshot at all)

`supervisor.ts` `handleStart`, branch `else if (msg.worktree?.mode === 'readonly')` (~2260-2281):

- `findRepo` → `ensureReadOnlyCheckout` (`git/worktrees.ts` ~476): a **detached** linked worktree of the clone at
  `origin/<base>` in `<worktreePath>-design`. Along the way it runs `worktree prune`/`remove`, `ensureLocalBranch` and a
  `fetch origin <base>` with the runner's git.
- `s.readOnlyCheckout = { path, repoPath, baseBranch }`. `cwd` stays `sandbox.scratch`. The checkout is given to the
  agent as a read folder (~2711-2722).
- **No `quarantineBlock`** (that runs only in the card-worktree branch, ~2288).
- **No `pinRepo` / `snapshotRepo`.** The GWP-358 block (~2447-2499) lives inside the card-worktree branch and is gated
  on `isReadOnlyWorktreeRole`.

At report time (`submitOnce` ~7618): the guard runs only `if (s.worktree && s.startSha)`. A read-only checkout shift has
no `s.worktree`, so **no check**.

At shift end (`run` ~3381-3428): `restoreRepoAtEnd` is called only inside
`if (msg.worktree && s.worktree && !mayCommit && s.startSha)`, and `restoreRepoAtEnd` / `failRestore` themselves return
at once when `!s.worktree` (~4880, ~4918). **No restore, no comment, no quarantine.**

In `handleStart`'s `finally` (~1487) the checkout is removed by `removeReadOnlyCheckout`. Nothing else happens.

Result: with the sandbox off, a planner or a pre-dependency architect can move `main`, create, move or delete tags, set
`core.hooksPath` or an `includeIf`, drop a hook or add `objects/info/alternates`, and the runner neither sees nor undoes
it. This is the gap the card names. The planning note's warning ("the read-only path may not call snapshot at all") is
correct.

### 2.3 What can be reused unchanged

All of `shifts/repo-snapshot.ts` works on any linked worktree of the clone:

- `pinRepo(worktree, clonePath)` pins the common dir from the runner-owned clone and checks the worktree's `.git`
  file and admin folder. A detached `worktree add` checkout passes it (it has an ordinary `.git` file and an admin
  folder `<common>/worktrees/<name>`).
- `snapshotRepo(pin, cardBranch)` / `readRepoState` / `compareRepo` / `restoreRepo(snap, cardBranch, opts)` take a
  "card branch" that is excluded from the ref compare (`skipRef`). A read-only checkout has **no** card branch: passing
  `''` makes `cardRefName('') === 'refs/heads/'`, which no real ref equals, so **every** branch including `main` and
  the base branch is watched. That is exactly what the card wants.
- `RestoreError.pending`, `retryPending`, `Quarantine`, `quarantinedSnapshots`, `failRestore`: unchanged.
- E1 (runner journal), E2 (committing siblings) and E3 (fetch/pull to exactly origin's value, ledger 6c6defac) all
  come from `repoCompareOpts(this.repoGuardInput(s))`, which only needs `s.repoAtStart` and `s.msg`. The one exception
  is `originNow(s)` (below).
- Persistence: `persist` already stores `s.repoAtStart` for any shift, and `handleStart` already reloads it as
  `storedRepoAtStart` on resume.

### 2.4 What blocks reuse (the places to change)

| Place | Why it does not work for a read-only checkout today |
|---|---|
| `handleStart` readonly branch | no `quarantineBlock`, no pin, no snapshot |
| `submitOnce` (~7618) | the repository check runs only with `s.worktree` |
| `run` shift end (~3381) | `restoreRepoAtEnd` called only with `s.worktree` and `!mayCommit` |
| `restoreRepoAtEnd` / `failRestore` | `if (!snap \|\| !wt) return` and `wt.branchName` |
| `originNow` (~4848) | `const wt = s.worktree; if (!wt ...) return null`: **E3 never excuses anything**, so an owner `git pull` to origin's value during a planning shift would be refused and reverted (breaks AC5 / ledger 6c6defac) |
| `readOnlyRepoViolations(input: GuardInput)` | wants a full `GuardInput`; only `repoAtStart`, `branchName` and the compare options are used |
| `handleStart` `finally` | an unexpected throw in `run` skips the shift end; the checkout is then removed without a restore (not fail closed) |

### 2.5 `sameClone`

```ts
private sameClone(commonDir: string, clonePath: string): boolean {
  return commonDir === clonePath || commonDir === join(clonePath, '.git');
}
```

The quarantine record's `path` is `snap.pin.commonDir` or `RepoUnverifiable.commonDir`, which `pinRepo` has already
put through `realpathSync`. `clonePath` is `repo.localPath` from `findRepo`, which is the path as scanned under
`repoRoots` and is **not** resolved. A clone under a symlinked repo root (or a symlinked clone folder) gives
`/link/repo` against `/real/repo/.git`: no match, the quarantine is missed and a shift starts on a clone whose restore
was never proven. A record written by hand (the documented manual recovery) may hold a symlinked path too, so both
sides must be resolved.

## 3. Options compared

### 3.1 Where to take the snapshot for a read-only checkout

| Option | For | Against |
|---|---|---|
| **A. After `ensureReadOnlyCheckout`, pinned to the checkout (recommended)** | `pinRepo` needs a linked worktree, and this is one. The runner's own prune, local-branch create and fetch happen before the snapshot, so they are never mistaken for the agent's. Pointer, admin `config.worktree` and `info` of the checkout are covered as in GWP-358. Same code path as card worktrees. | The checkout's admin folder is removed after the shift, so pending items inside it are meaningless for a later retry (handled in 4.5). |
| B. Before the checkout, pinned on the main clone | No pointer to worry about. | `pinRepo` needs a linked worktree (it would need a second "no worktree" mode: a second mechanism, which the card forbids). The runner's own checkout writes would fall in the window and depend on the journal alone. |
| C. Snapshot only refs and config with a new light reader | Smaller. | A second mechanism; misses hooks, info, alternates, pointer. Rejected by the card's constraint. |

### 3.2 What gates the new path

| Option | Verdict |
|---|---|
| **`s.readOnlyCheckout` set (that is, `msg.worktree.mode === 'readonly'`) (recommended)** | Covers the planner, the architect as planning fallback, and the architect before dependencies, whatever their permissions. Card-worktree shifts and writing roles never take this path. |
| `isReadOnlyWorktreeRole(permissions)` | Misses the architect (it has `edit` and `mayCommit`), which is AC4. Rejected. |

### 3.3 Refuse the report, or only restore at the end?

GWP-358 does both for card worktrees: the report is refused by the guard (`readonly_*` rule names the change) and the
shift end restores and comments. The card asks for "the same check and restore" and AC1 says "refused/rolled back".
**Do both** (4.3 and 4.4). The report-time refusal goes through the existing `Report rejected by the post-shift guard.`
return shape.

## 4. Design

### 4.1 Start: quarantine check, pin and snapshot (`supervisor.ts` `handleStart`)

1. **Extract** the GWP-358 pin/snapshot block (~2447-2499) into one private method, used by both branches, so there is
   one mechanism. This is a pure move for the card-worktree path:

   ```ts
   /**
    * GWP-358: pins the repository of `checkout` from the clone the runner owns and takes (or, on a resume, reloads) its
    * start snapshot. Rejects the shift and returns false when it cannot.
    */
   private async takeRepoSnapshot(
     s: ActiveShift,
     checkout: string,      // the card worktree or the read-only checkout
     clonePath: string,     // repo.localPath
     cardBranch: string,    // s.worktree.branchName, or '' for a read-only checkout (no card branch: every branch is watched)
   ): Promise<boolean> {
     // body as today: pinRepo(checkout, clonePath); resumed -> loadSnapshot + samePin (RepoUnverifiable when gone);
     // else snapshotRepo(pin, cardBranch); quarantine.lift('worktree', checkout);
     // catch: RepoUnverifiable -> clone quarantine; PinError -> worktree quarantine; s.releaseWorktree?.();
     //        this.reject(msg.shiftId, 'worktree_failed', `the repository of ${checkout} could not be pinned: ${why}`)
   }
   ```

   Card-worktree branch: `if (isReadOnlyWorktreeRole(msg.agent.permissions)) { if (!(await this.takeRepoSnapshot(s, cwd,
   repo.localPath, s.worktree.branchName))) return; }`. The messages, quarantine scopes and order must stay
   byte-identical (existing tests in `readonly-repo-guard-supervisor.test.ts` cover this).

2. **Read-only checkout branch** (~2260), in this order:
   - after `findRepo`: `const blocked = await this.quarantineBlock(repo.localPath); if (blocked) { this.reject(msg.shiftId,
     'worktree_failed', blocked); return; }`. Same as the card-worktree branch. Without it a quarantined clone's bad state
     would become a new shift's start snapshot and be accepted.
   - `ensureReadOnlyCheckout(...)`, `s.readOnlyCheckout = ...` (unchanged).
   - `if (!(await this.takeRepoSnapshot(s, co.path, repo.localPath, ''))) return;`. On failure the `finally` still
     removes the checkout, because `s.readOnlyCheckout` is already set.

   For **every** role on a read-only checkout, not only `isReadOnlyWorktreeRole`.

3. **Resume**: covered by the extracted method. `ensureReadOnlyCheckout` re-creates the checkout at the same path. The
   admin folder name is the path's basename and is free again after its `remove` and `prune`, so `samePin` holds and the
   first start's snapshot is used. If it does not hold, the shift is refused `readonly_repo_unverifiable` and the clone
   quarantined (fail closed, as GWP-358).

### 4.2 Small generalisations (each identical for card worktrees)

- `const snapshotBranchOf = (s: ActiveShift): string => s.worktree?.branchName ?? '';`, a module-level helper or
  inline.
- `restoreRepoAtEnd`: `if (!snap || (!s.worktree && !s.readOnlyCheckout)) return;`, then use
  `restoreRepo(snap, snapshotBranchOf(s), ...)`. Keep the comment text. It already names the role and gives the
  `git update-ref <ref> <value>` command in `snap.pin.commonDir`, which is the "restore command in the comment" the card
  asks for.
- `failRestore`: the same guard change (`wt` is only used for the early return).
- `originNow`: read from `s.worktree?.path ?? s.readOnlyCheckout?.repoPath`. Use the runner-owned clone path for the
  read-only checkout, **not** the checkout: `cloneRootOf` runs git through the given folder's `.git`, which the agent
  could repoint. The rest of the method is unchanged. This makes E3 work, so an owner `git pull` or `fetch` that moves
  a branch to exactly origin's value (or creates a tag at origin's value) stays accepted.
- `guard.ts` `readOnlyRepoViolations`: narrow the parameter to
  `Pick<GuardInput, 'repoAtStart' | 'branchName' | 'refJournal' | 'committingBranches' | 'originNow' | 'runnerConfigKeys'>`.
  Existing callers pass a full `GuardInput` and still compile. No behaviour change.

### 4.3 Report time (`supervisor.ts` `submitOnce`)

Just before `if (!s.worktree && outcome.kind === 'success' && outcome.data === 'investigation')` (~7612):

```ts
// GWP-511: a shift on a read-only checkout has no branch of its own: the shared repository must be as it was
if (s.readOnlyCheckout && s.repoAtStart) {
  const violations = await readOnlyRepoViolations({ ...this.repoGuardInput(s), branchName: '' });
  if (violations.length > 0) {
    for (const v of violations)
      if (!s.guardViolations.some((x) => x.rule === v.rule && x.detail === v.detail)) s.guardViolations.push(v);
    return {
      accepted: false,
      message: 'Report rejected by the post-shift guard.',
      error: violations.map((v) => `${v.rule}: ${v.detail}`).join('; '),
      guardViolations: violations,
    };
  }
}
```

`readOnlyRepoViolations` reads through the pin, so a repointed checkout `.git` is itself reported
(`readonly_git_pointer_changed`, as a FIXED_FILES entry) and cannot hide the other changes. An unreadable state gives
`readonly_repo_unverifiable` (fail closed).

### 4.4 Shift end (`supervisor.ts` `run`)

Directly after the existing card-worktree read-only block (~3428) and before `if (s.cardFence) await this.endCardFence(s)`,
so before every early return (re-check, devops outside, auth or usage reject) and before `shift.ended`:

```ts
// GWP-511: a read-only checkout (planning; design before the dependencies landed): its shared repository goes back to
// the start snapshot, whatever the role (the checkout itself is removed in handleStart's finally)
if (s.readOnlyCheckout && s.repoAtStart && !s.repoRestored) {
  s.repoRestored = true;
  await this.restoreRepoAtEnd(s);
}
```

There is no worktree `rollBack` and no card-branch re-check: there is no card branch, and the checkout is thrown away.
Undone changes go into `s.guardViolations` (so onto `shift.ended`), the runner log and one card comment, as GWP-358
does. A failed restore gives `readonly_rollback_failed`, a clone quarantine and a comment (`failRestore`), so the shift
is reported as failed and the next shift on the clone (card worktree **or** read-only checkout, 4.1.2) is refused until
the CAS retry verifies.

**Fail closed when `run` throws** (`handleStart` `finally`, ~1487): before `removeReadOnlyCheckout`, add

```ts
if (shift.readOnlyCheckout && shift.repoAtStart && !shift.repoRestored) {
  shift.repoRestored = true;
  await this.restoreRepoAtEnd(shift).catch((err) =>
    this.log.error(`shift ${msg.shiftId}: the repository restore failed`, err),
  );
}
```

`restoreRepoAtEnd` already turns its own failure into `failRestore` (quarantine). The `.catch` only guards against a
throw from `submit`. Add `repoRestored?: boolean` to `ActiveShift`. Do **not** add this fallback for card worktrees (not
in scope; card-worktree behaviour must not change).

### 4.5 Pending items of a removed checkout

When the restore of a read-only checkout fails, `RestoreError.pending` may hold pointer items
(`<checkout>/.git`, `<admin>/commondir`, `<admin>/gitdir`) or `<admin>/config.worktree` / `<admin>/info/*`.
`removeReadOnlyCheckout` deletes all of them right after the shift. A later `retryPending` would then find them
`missing` (neither `expected` nor `bad`) and keep the quarantine for ever, or, after a new checkout at the same path,
compare against files of another shift. So in `failRestore`, when `s.readOnlyCheckout` is set, drop pending items whose
`name` is inside `snap.pin.worktree` or `snap.pin.adminDir` before storing them in `quarantinedSnapshots`. The clone
quarantine itself is still recorded (shared refs, config, hooks and info still need the retry). For card worktrees,
`pending` is stored unchanged.

### 4.6 `sameClone` (`supervisor.ts` ~4843)

Resolve both sides and keep the raw comparison as well (no regression when a path is gone):

```ts
private sameClone(commonDir: string, clonePath: string): boolean {
  if (commonDir === clonePath || commonDir === join(clonePath, '.git')) return true;
  const c = realOr(commonDir);
  return c === realOr(clonePath) || c === realOr(join(clonePath, '.git'));
}
```

`realOr(p)` is `try { return realpathSync(p) } catch { return resolve(p) }`. A missing path falls back to the unresolved
path and never throws (card constraint). `supervisor.ts` already has this pattern inline twice (~5648, ~6827). Hoist one
module-level `realOr` next to `RepoUnverifiable` and use it here. `realpathSync` and `resolve` are already imported.
`quarantineBlock` keeps using `rec.path` for `lift` and for the `quarantinedSnapshots` key, so nothing else changes.

For a direct unit test, the builder may move the comparison into an exported pure function (for example
`sameClonePath(commonDir, clonePath)` in `shifts/quarantine.ts`) and have the method call it. The method name stays, as
the card names it.

### 4.7 Not changed

The card-worktree path apart from the pure extraction (4.1.1), `runGuard`, `rollBack`, `resetReadOnlyWorktree`,
`repo-snapshot.ts`, `ref-journal.ts`, `ensureReadOnlyCheckout` / `removeReadOnlyCheckout`, sandbox and policy
(`claude-policy.ts` is not touched: `isReadOnlyWorktreeRole` stays the role predicate for card worktrees), the server,
the shared types (`GuardViolation.rule` is a free string). Writing roles on card worktrees are untouched.

## 5. Files

| File | Change |
|---|---|
| `apps/runner/src/shifts/supervisor.ts` | `takeRepoSnapshot` (extracted), readonly branch: `quarantineBlock` + snapshot; `submitOnce` check; `run` shift-end restore; `finally` fallback; `restoreRepoAtEnd` / `failRestore` guards; `failRestore` pending filter for a checkout; `originNow` path; `sameClone` + `realOr`; `ActiveShift.repoRestored` |
| `apps/runner/src/shifts/guard.ts` | `readOnlyRepoViolations` parameter narrowed (type only) |
| `apps/runner/src/shifts/quarantine.ts` | optional: exported `sameClonePath` |
| `apps/runner/test/fixtures.ts` | add a `planning` stage (role `planner`, outcome `planned`, kind success) so the harness can run a planning shift; existing stages unchanged |
| `apps/runner/test/readonly-checkout-repo-guard.test.ts` (new) | 6.1 |
| `apps/runner/test/same-clone.test.ts` (new) or a section in the quarantine tests | 6.2 |

Expected size: about 120-180 changed lines of product code and 300+ of tests.

## 6. Tests (all with real temporary git repositories through `startHarness` + `ScriptedAdapter`: layer 1 is off)

Model them on `readonly-repo-guard-supervisor.test.ts` (GWP-358) and `readonly-design.test.ts` (backlog #80). In the
script, find the checkout as `readonly-design.test.ts` does
(`i.readDirs.find((d) => existsSync(join(d, '.git')))`) and the common dir with
`git -C <checkout> rev-parse --path-format=absolute --git-common-dir`.

### 6.1 `readonly-checkout-repo-guard.test.ts`

A helper runs one shift with `{ stage: 'planning', mode: 'readonly' }` (planner), and the same helper runs with
`{ stage: 'investigate', mode: 'readonly', briefExtra: { investigation: { readOnly: true, unlandedDependencies: [...] } } }`
(architect before dependencies). Each case below runs for **both** (`describe.each`):

- (a) **main moved**: `git update-ref refs/heads/main <other commit>` in the checkout. Expect: the report is refused
  (`post.status`/`accepted:false`, error contains `readonly_ref_changed` and `refs/heads/main`). `main` equals its start
  value after the shift. `ended.guardViolations` names it. A card comment contains `put back` and `git update-ref`.
- (b) **tags**: `git tag new`, `git tag -f v1 <other commit>`, `git tag -d old` (seed `v1`/`old` before). All three are
  back. Violations name `refs/tags/...`.
- (c) **config**: `git config core.hooksPath /tmp/x` and
  `git config includeIf.gitdir:/.path /tmp/evil.cfg` on the common config. Both keys are gone after the shift.
  `readonly_git_config_changed`. Also add a hook file under `<common>/hooks/` → removed, `readonly_git_hooks_changed`.
- (d) **pointer**: repoint `<checkout>/.git` to a fake repository and move `main` → `main` is still put back
  (`readonly_git_pointer_changed` + `readonly_ref_changed`).
- (e) **E3 accepted** (AC5): during the shift, push a new commit to the bare origin from a second clone, then in
  `repo.clone` (not the runner's git) run `git fetch origin main:main` or `git pull --ff-only` on `main`, and
  `git fetch --tags` for a new origin tag. Expect: the report is accepted, `main` stays at origin's new value, no
  `readonly_*` violation, no comment. Negative control in the same file: moving `main` to a commit that is **not**
  origin's value is still refused.
- (f) **fail closed**: move `main` and hold `<common>/refs/heads/main.lock`. Expect `readonly_rollback_failed` on
  `ended.guardViolations`, one `clone` record in `quarantine.json`, and the next read-only checkout start on the clone
  `shift.rejected` with `quarantine` (the new `quarantineBlock`). Remove the lock, start again → retry verifies,
  quarantine lifted, `main` back. Assert that the stored pending items hold nothing under the removed checkout (4.5).
- (g) **runner writes accepted**: `runnerGit(repo.clone, ['branch', 'sib', 'main'])` during the shift → accepted,
  `sib` kept.
- (h) **clean shift**: no changes → accepted, no violation, no comment. The checkout is removed afterwards (the
  existing `readonly-design` assertion still holds).
- (i) **throw in `run`** (optional, if the harness can inject it, for example a throwing `deps.onShiftEnded` or a
  `submit` stub): a `main` move is still put back by the `finally` fallback.

### 6.2 `sameClone`

Unit, with `mkdtemp` folders and `symlinkSync`:

- real clone `R` with `R/.git`, symlink `L -> R`: `sameClone(realpath(R/.git), L) === true`;
  `sameClone(L + '/.git', R) === true`; both sides symlinked (`L2 -> R`, record `L/.git`, clone `L2`) `=== true`;
  record `R` (bare-style), clone `L` `=== true`.
- two distinct clones `R1`, `R2` → `false`; a symlink to `R2` against `R1` → `false`.
- a record path that no longer exists, and a clone path that does not exist → no throw, `false` (or `true` only when
  the unresolved strings match).

Supervisor: write a `quarantine.json` record `{ scope: 'clone', path: '<symlink to clone>/.git', ... }` into
`h.dataDir`, start a review shift (card worktree) on the real clone, and start a read-only checkout shift → both are
`shift.rejected` with `quarantined`. Also add a variant whose repo root under `repoRoots` is a symlink, if the harness
scan can take one (`makeRepo` then a symlinked `scanRoot`).

### 6.3 Regression (AC6), run unchanged

`repo-snapshot.test.ts`, `readonly-repo-guard-supervisor.test.ts`, `readonly-roles-guard.test.ts`,
`readonly-roles-guard-supervisor.test.ts`, `readonly-dirty-start.test.ts`, `guard-forged-refs.test.ts`,
`architect-guard.test.ts`, `readonly-design.test.ts`, `guard.test.ts`. `readonly-roles-sandbox-real.test.ts` needs the
real sandbox: run it if it runs on this workstation, else leave it to the tester and say so.

## 7. Acceptance criteria → design → tests

| AC | Design | Test |
|---|---|---|
| Planning shift, sandbox off, moves main → refused/rolled back, reported | 4.1.2 snapshot, 4.3 refusal, 4.4 restore + comment | 6.1 (a) planning |
| Same shift, tag create/move/delete → undone, reported | same, `cardBranch ''` watches all refs | 6.1 (b) |
| Same shift, config (`core.hooksPath`, `includeIf`) → undone, reported | same (config compare by keys; hooks dirs) | 6.1 (c) |
| Architect before dependencies → same | gate is `s.readOnlyCheckout`, not the role (3.2) | 6.1 (a)-(f) architect |
| Fetch/pull to exactly origin's value accepted | `originNow` reads the clone for a checkout (4.2), E3 unchanged | 6.1 (e) |
| Card-worktree shifts as before | pure extraction 4.1.1; every other change gated on `s.readOnlyCheckout` | 6.3 |
| `sameClone` symlinks; quarantine then blocks; distinct clones false | 4.6, plus `quarantineBlock` on the readonly path | 6.2 |
| Restore failure fails closed | `failRestore` (quarantine + `readonly_rollback_failed`), `finally` fallback 4.4 | 6.1 (f), (i) |
| Each has an automated test | | 6.1, 6.2 |

## 8. Risks

- **Planning is frequent.** From now on, an owner's hand commit on `main` in the runner's clone during a planning shift
  is refused and put back (with the `git update-ref` command in the comment), as it already is during a review (ledger
  6c6defac, answer 2). A pull to origin's value stays accepted. Mention this in the PR.
- **Overlapping read-only shifts on one clone** (pre-existing in GWP-358, more likely now): if shift A changes the
  config and shift B starts before A's restore, B's snapshot holds A's bad value. A's file restore is not journaled, so B
  would see it as a change and write the bad value back. Refs are safe: A's ref restore goes through the runner's git and
  is journaled (E1). Not fixed here (the card limits scope). Suggested backlog item: journal the runner's own file
  restores (config, hooks, info) as runner writes.
- **`supervisor.ts` conflicts with GWP-513** (same group, same builder, next card): GWP-513 edits
  `cleanScratchGitAtStart` / scratch cleanup in `handleStart` and possibly the `finally`. This card's `finally` change is
  one block placed directly before `removeReadOnlyCheckout`. Keep it there to stay out of GWP-513's lines.
- **The extraction (4.1.1)** must keep the order (`quarantine.lift('worktree', ...)` after a good snapshot,
  `s.releaseWorktree?.()` before the reject) and the exact reject text. The GWP-358 suite catches drift.
- **Resume**: a re-created checkout whose admin folder name changed (a leftover admin folder `prune` did not remove)
  fails `samePin` and quarantines the clone by hand. This is rare, and it is the GWP-358 fail-closed behaviour.
