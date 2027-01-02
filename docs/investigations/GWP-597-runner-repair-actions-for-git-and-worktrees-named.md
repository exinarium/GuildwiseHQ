# GWP-597: Runner repair actions for git and worktrees (named, checked, backed up, audited, undoable)

Design report. Target branch `development`. Status: for the owner's approval before the build.

## 1. The question

DevOps can sync branches and resolve conflicts, but it cannot repair a card's own worktree or branch: the DevOps shell
guard refuses every write in a card worktree and every move of a card branch (`devops/guard.ts` `cardFence`), and the
runner reverts whatever DevOps changes there at the end of the shift (`devops/card-fence.ts`). In December this left
people running git by hand:

| Case | What happened | Ledger |
|---|---|---|
| GWP-444 | Card branch ref deleted; builder committed on a detached HEAD on top of the tested commit 83e0cb8641. | 0661f5d1 |
| GWP-560 (1) | Worktree detached at 60cc615 (three commits on the unsigned design commit); branch at 5f71d68, the runner's signed-off copy of that design commit. Owner replayed the three commits onto the branch by hand. | f27642f1 |
| GWP-492 | Detached worktree, same shape as GWP-444 (detached HEAD ahead of its card branch). | card text |
| 22-23 Dec | A 0-byte ref file (a sandbox mount point, GWP-480) made every `git fetch` in that clone fail. | card text |

The card asks for a fixed catalogue of named repair actions, run by the runner itself, each with typed parameters, a
precondition check, a backup first, the change, an audit record and an undo. DevOps asks for an action by name. It
never gets a free shell.

## 2. Findings in the code (development @ 1a1aac3cd)

1. **An established pattern for runner-run verbs already exists:** `aom maintenance containers|ci-rerun|restore`. The
   DevOps shift calls the `aom` CLI, which sends an IPC rpc (`maintenance.*`). The supervisor answers it itself in
   `handlerFor(...).rpc` (`shifts/supervisor.ts:4279-4317`), before the box and scan allowlists. The work runs in a
   service (`maintenance/handler.ts`), and every action is logged through `maintenance/log.ts` into
   `<dataDir>/logs/devops-audit.jsonl`, then sent to the server as a `devops.audit` entry with a structured field
   (`maintenance`). `recordDevopsAudit` drops maintenance entries that come from the guard hook, so a session cannot
   forge them. The repair actions follow the same pattern.
2. **The target is already known to the runner, from the server:** a DevOps shift carries `msg.devops.card` with `ref`,
   `project.key`, `branch`, `worktreePath`, `remoteUrlNormalized` and `workingBranch`
   (`packages/shared/src/devops/index.ts:249-277`). The server only ever sends the request's own card. So no action
   needs a path or repository parameter. That makes "another project" a consistency check, not a parsing problem.
3. **The worktree hold is registration, not a mutex:** `holdWorktree` / `withWorktreeHeld`
   (`adapters/sandbox-placeholders.ts:138-176`) keep an in-memory `worktreeUsers` map. Nothing exports "who holds this
   path now". `usedSince` / `otherShiftsUse` are the only queries. A clone-wide mutex exists separately:
   `withRepoLock` (`git/repo-lock.ts`). `ensureWorktree` runs under both.
4. **The card fence would revert a repair.** `enforceCardFence` compares every card worktree with the DevOps shift's
   start snapshot. It skips only worktrees that someone else used since `fence.startedAtMs` (`usedSince`). A repair
   held with `withWorktreeHeld` is therefore skipped, but then it stays skipped for the rest of the shift, which would
   hide later hand edits by DevOps. The conflict fast-forward already solves the first half: it refreshes
   `fence.before` after the runner's own move (`supervisor.ts:7490`).
5. **Rule D / Rule A (`git/pushable-tips.ts`):** a card branch is finalized or pushed only at the runner's latest
   recorded tip (`TipStore`, latest record per ref). A branch the repair moved must be recorded, or the card can never
   finalize. `TipHow` has no repair kind yet.
6. **Which commits belong to a card:** the runner's own records are the `TipStore` latest tip of
   `refs/heads/<card branch>`, the `BranchMoves` chain (`git/branch-moves.ts`: sign-off and conflict-merge moves, per
   card and branch) and the `BranchLedger` pushed sha (`git/branch-ledger.ts`). The ledger alone only says "the runner
   created or pushed this branch", not which commits.
7. **`removeEmptyLooseRefs`** (`git/empty-refs.ts`) does have callers: `git.ts:269/279` run it before every fetch the
   runner makes. It does not help a fetch made by an agent or DevOps, and it removes without a backup. It cannot be
   used as is for an undoable action: it must be split into a find step and a remove step.
8. **`removeStaleIndexLock`** (`shifts/guard.ts:690`) is private. It removes `index.lock` with no age or holder check.
   That is fine where it runs (a rollback with no other shift in the worktree), but too loose for a DevOps action.
9. **Protected branches:** `devops/guard.ts` `PROTECTED_BRANCHES = ['main','master','develop','trunk']` plus
   `cfg.protectedBranches` (the projects' working branches). `development` is protected only through the working-branch
   list. Per the card, this framework adds its own list and does not touch the shell guard.
10. **`secretPath`** (`devops/guard.ts:2458`) is private. It needs a `GuardConfig` (`home`, `secretRoots`).
    `refuseSecret`'s text is scan-specific ("Reading ... is not allowed in a scan"), so only `secretPath` is reused.
11. **"Made by an agent" has no persisted record today.** The start status of a shift and the fence snapshot are in
    memory only. At a committing shift's end, the runner's WIP commit (`shifts/autocommit.ts`) commits what the agent
    left, unless it refuses (mass deletion, tree revert, install output, ...). Read-only roles are rolled back. Chat
    work turns (`chat/chat.ts:1526`) hold the worktree and may leave uncommitted edits.
12. **Server storage:** `devops_audit` has `kind CHECK IN ('shift','chat','maintenance')` (migration 3057) and a
    `maintenance jsonb` column (3059). `applyDevopsAudit` (`commands/runner-telemetry.ts:93`) inserts the rows. The
    latest migration is `3069_shift_rejection_code.sql`.

## 3. Options compared

### 3.1 Request path

| Option | How | For | Against |
|---|---|---|---|
| A. Runner-local verb (`aom repair ...` → IPC rpc → supervisor) | Same as `aom maintenance`. | The runner decides and acts. No server round trip. Works offline. The target comes from the server's own card data. | Needs a separate way for Ada or a card agent to name the action they want. |
| B. Server-to-runner message that runs an action without an agent | New `devops.repair.run` message. | Lets a schedule or Ada act with no DevOps shift. | A second execution path and a second set of checks. "Without an agent" is the hygiene card's scope (GWP-599), not this card's. |
| **C. A + a structured hint in the existing DevOps request** (recommended) | Requesters may attach `repair: {action, params}` to `aom devops` (and Ada to her DevOps request). The server stores it and relays it in `DevopsShiftSchema.repair`. DevOps runs it with `aom repair`. Reports go back as `devops.audit` `kind: 'repair'` entries plus a card comment. | One executor. The existing request channel (requirement 5). Ada can name an action in a way the code can read. | Two small server changes (request column and audit kind). |

### 3.2 Backup

| Option | For | Against |
|---|---|---|
| Full copy of the worktree | Simple. | Gigabytes (node_modules). Slow. Does not cover refs in the shared clone. |
| `git stash` / commits on a branch | Native. | Writes into refs DevOps may see or move. Stash is shared with the owner (house rule). Cannot hold lock files, empty refs or the index. |
| **Targeted backup** (recommended): exactly what the action will touch (named refs, HEAD, the listed files, the index), plus anchor refs that keep old commits from gc | Small. Exact. Generic restore. | Every action must declare what it touches. That is a good property anyway: it is also what the refusal checks read. |

### 3.3 Audit

| Option | For | Against |
|---|---|---|
| Reuse `window/audit.ts` | | It is about the runner window, not DevOps. |
| **Reuse the DevOps log** (`devops-audit.jsonl` + `devops.audit` to the server) with a new `kind: 'repair'` and a structured `repair` field (recommended), plus a local full record per backup | Same place the owner already reads DevOps actions. Same pattern as `maintenance`. | One migration. |

## 4. Recommendation and design

### 4.1 Module layout (runner)

New folder `apps/runner/src/devops/repair/`. It is a folder, not a flat file, because GWP-598 adds three more actions
to the same registry.

| File | Content |
|---|---|
| `registry.ts` | `RepairAction` interface, `REPAIR_ACTIONS` map (name → action), `parseRepairRequest()` |
| `target.ts` | `resolveRepairTarget()`: builds the target from `msg.devops.card` and runs every refusal (§4.5) |
| `state.ts` | `captureState()` / `sameState()`: HEAD, refs, index key, content key, file facts |
| `backup.ts` | `RepairBackups`: create, write payload, anchor refs, `restore(manifest)`, `prune()` |
| `audit.ts` | `writeRepairAudit()`: local record + `devops.audit` entry (`kind: 'repair'`) |
| `marks.ts` | Worktree marks: `markWorktree()` at the end of an agent session, `latestMark()` (§4.7) |
| `actions/branch-restore.ts`, `worktree-reattach.ts`, `clean-stray-files.ts`, `remove-stale-lock.ts`, `remove-empty-ref.ts`, `undo.ts` | One action each |
| `service.ts` | `RepairService.run(ctx, request)`: the fixed flow of §4.3 |
| `words.ts` | All plain texts (refusals, reports), like `maintenance/words.ts` |

Small exported helpers in existing files. Behaviour does not change for their existing callers:

- `adapters/sandbox-placeholders.ts`: `export function worktreeHolders(cwd): string[]` (ids in `worktreeUsers`).
- `devops/guard.ts`: `export function secretPathOf(absPath, cfg: Pick<GuardConfig,'home'|'secretRoots'>, recursive)`.
  It is a thin export of `secretPath(absPath, '/', cfg, recursive)`. `classifyCommand`, `cardFence` and
  `PROTECTED_BRANCHES` stay unchanged. **The shell guard is not widened.**
- `git/empty-refs.ts`: split into `findEmptyLooseRefs(dir, opts)` (read-only, returns the same `EmptyRefRemoval`
  shape plus `mode`, `mtimeMs`, `ino`, `dev`) and `removeEmptyLooseRefs` (now `find` + unlink with the inode
  re-check, same logs). The fetch-time callers in `git.ts` keep their behaviour.
- `shifts/guard.ts`: export `removeStaleIndexLock`, and add a shared `staleLockFile(path, {minAgeMs})` that
  `remove-stale-lock` uses. `resetReadOnlyWorktree` keeps calling `removeStaleIndexLock` exactly as today.
- `git/pushable-tips.ts`: `TipHow` gains `'repair'`, also in the `HOWS` list. Add `restoreTip(repoPath, ref, rec | null)`
  for undo: it writes back the exact earlier record, or drops it.
- `git/branch-moves.ts`: `RunnerMoveKind` gains `'repair'`, also in the `entries()` filter. `validLink` for `'repair'`:
  the commit `to` exists, and `from` is in the repair backup's anchor (the runner made the move, and the backup proves
  where it came from).

### 4.2 Registry

```ts
// devops/repair/registry.ts
export interface RepairAction<P> {
  name: RepairActionName;                 // from packages/shared
  params: z.ZodType<P>;                   // .strict(): unknown keys are refused
  summary: string;                        // one line for `aom repair list` and the DevOps prompt
  readOnlyPlan?: boolean;                 // true for all: `--dry-run` runs plan() only
  /** Read-only. Returns what will change, or nothing_to_do, or a refusal. Never writes. */
  plan(ctx: RepairContext, p: P): Promise<RepairPlan | { nothing: string } | { refused: Refusal }>;
  /** The change. Runs only after the backup of plan.touches was written and checked. */
  apply(ctx: RepairContext, plan: RepairPlan): Promise<void>;
  /** The post-condition. Non-null: the service restores the backup at once (automatic rollback). */
  verify(ctx: RepairContext, plan: RepairPlan): Promise<string | null>;
}
export interface RepairPlan {
  touches: {
    refs: string[];        // full ref names in the clone, e.g. refs/heads/guildwise/gwp-560-...
    head: boolean;         // the worktree's HEAD file (symbolic or detached)
    index: boolean;        // the worktree's index
    worktreeFiles: boolean;// the tracked content of the worktree (a reset)
    files: string[];       // absolute paths of single files it removes or rewrites (locks, ref files, stray files)
  };
  describe: string;        // plain words: what will change
  data: unknown;           // action-specific (target sha, list of files ...)
}
export const REPAIR_ACTIONS: ReadonlyMap<RepairActionName, RepairAction<any>>;
```

`parseRepairRequest(raw)` accepts `{ action: string, params: Record<string,unknown>, dryRun?: boolean }`. An action
that is not in the map, or params that fail the action's strict schema, give `{ refused: 'unknown_action' | 'bad_params' }`.
Nothing is planned or backed up then, but the refusal is still audited.

GWP-598 adds `reinstall-packages`, `clear-stopped-shift` and `restart-check` to the same map with the same interface.

### 4.3 The fixed flow (`RepairService.run`)

1. **Parse.** Name and params as in §4.2. If refused: audit as refused, return. Nothing changes.
2. **Caller.** Only a DevOps shift (`msg.kind === 'devops' && msg.agent.isDevops`). A read-only scan or `--dry-run`
   reaches only `list` and plans. Refused otherwise.
3. **Target.** `resolveRepairTarget(msg.devops.card)`: the card worktree, branch, clone (common git dir), repo key and
   protected set. All §4.5 refusals that depend only on the target run here.
4. **Lock.** `withRepoLock(clonePath)`, then `withWorktreeHeld(worktree, 'repair:<action>')`. Inside the lock the busy
   check runs again: no holder other than this repair, and no active shift of the card (closes the gap between the
   check and the change).
5. **Fence first.** Run the DevOps card-fence check (`checkCardFence(s)`). If DevOps already changed a card worktree by
   hand in this shift, the fence reverts it as today, and the repair is refused with the fence text. A repair can never
   hide a hand edit.
6. **Plan** (read-only). If there is nothing to do, audit `nothing_to_do` and report "already in place". No backup.
   This is what makes the actions idempotent.
7. **Plan-dependent refusals** (§4.5: protected refs, secret paths, paths outside the target).
8. **Backup.** `RepairBackups.create(plan)` writes the manifest and payload and the anchor refs, then reads them back
   (sizes and sha-256 match). **Any failure: the action does not run** (`backup_failed`, audited).
9. **Apply.**
10. **Verify.** If it fails, or apply threw: restore from the backup at once, check `sameState(before)`, and report
    `failed_rolled_back` (or `failed` if the rollback itself did not verify, with the backup id for the owner).
11. **Records.** For a moved card branch: `recordTip(..., 'repair')` and `BranchMoves.record({kind:'repair'})`. Then
    capture the after-state into the manifest.
12. **Audit** (§4.6), **card comment** (`card.comment` rpc, like `fetchPinnedRpc`) and the **report** returned to the CLI.
13. **Fence restart.** Release the hold. Then `fence.before = snapshotCardWorktrees(...)` and
    `fence.startedAtMs = Date.now() + 1`, taken after the release. Every later DevOps edit is judged again.

### 4.4 The actions

All of them run git through `git()` from `git/git.ts` (runner git args, so the GWP-358 ref journal records each ref
change and a read-only guard in the same clone tells it apart). There is no target parameter: the target is always the
request's card.

**branch-restore** `[--to <sha>]`
- Without `--to`: the target is the runner's latest recorded tip (`latestTip(refs/heads/<branch>)`). Without a record:
  refused (`no_record`).
- With `--to`: a full or abbreviated hex sha, resolved with `rev-parse --verify <sha>^{commit}`. It must **belong to
  the card**:
  1. it is not reachable from the working branch or any protected branch (`merge-base --is-ancestor C <b>` false for
     each), so it is not base history; **and**
  2. it equals, or is an ancestor of, a *card anchor*. The anchors are: the `TipStore` latest tip of the card branch;
     every `from`/`to` of `BranchMoves.forBranch(repo, branch, cardRef)`; `BranchLedger.pushedSha(repo, branch)`; the
     anchor refs of this card's own repair backups; and the HEAD of the card's own worktree as the runner reads it now.
  Anything else is refused (`not_card_commit`), with the reason that failed.
- Precondition: if the branch is checked out in the card worktree, that worktree must be clean
  (`statusLinesWithoutStubs`). Otherwise refused, and the report points to `clean-stray-files`.
- Touches: `refs/heads/<branch>`. If checked out: `head`, `index`, `worktreeFiles`.
- Apply: `update-ref -m "repair <id>" refs/heads/<b> <to> <old>` (compare-and-swap). If checked out:
  `reset --hard -q <to>` in the worktree.
- Verify: the ref equals `<to>`. If checked out: HEAD is on the branch and the worktree is clean.
- Covers GWP-560 (move to the later commit 60cc615 of the card, refuse a development commit or another card's commit).

**worktree-reattach** (no params)
- Precondition: the worktree exists and is registered (`git worktree list --porcelain`). HEAD is detached. No
  rebase/merge/cherry-pick/bisect is in progress (`rebase-merge`, `rebase-apply`, `MERGE_HEAD`, `CHERRY_PICK_HEAD`,
  `BISECT_LOG` in the worktree's admin dir). Refused otherwise. If HEAD is on another branch: refused, with the names.
  If HEAD is already on the card branch: nothing to do.
- Let H be the detached HEAD and B the card branch tip.

  | State | Action |
  |---|---|
  | B missing (GWP-444) | H must equal or descend from a card anchor (above). Create the ref at H (`update-ref <ref> H ""`, create-only), then `symbolic-ref HEAD`. |
  | B is an ancestor of H (GWP-492, H ahead) | Fast-forward B to H (compare-and-swap), then `symbolic-ref HEAD`. All commits are kept, and files and index are untouched. |
  | H == B | `symbolic-ref HEAD` only. |
  | H is an ancestor of B | Only if the worktree is clean: `symbolic-ref HEAD` + `reset --hard -q B`. No commit is lost (H ⊂ B). |
  | Diverged | Refused (`diverged`). The report names both tips, the merge base and whether B is a recorded sign-off copy of a commit in H's history. It suggests `branch-restore --to <H>` followed by `worktree-reattach`. That route keeps every commit: the old tip stays in the backup. Automatically replaying H's commits onto a sign-off copy (what the owner did by hand on GWP-560) is a possible follow-up. It is left out to keep the first build small. |
- Touches: `refs/heads/<branch>`, `head` (+ `index`, `worktreeFiles` in the reset case).
- Verify: `currentBranch(wt) === branch`, the ref equals the expected sha, and the worktree status is unchanged
  (except in the reset case, where it is clean).

**clean-stray-files** `[--path <relative path>]...`
- Candidates: the lines of `statusLinesWithoutStubs(wt)`, which are untracked files (`??`) and tracked files that are
  modified, added or deleted. Ignored files and sandbox stubs are never candidates.
- The rule for "made by an agent" is in §4.7. Only **stray** paths are removed. Agent-made paths are listed as kept.
- With `--path`: only those paths. Each must be relative, without `..`, confined to the worktree (`confineAny`), and
  stray. If one is not stray, the whole action is refused and nothing is removed.
- Refused if any candidate is a nested repository (a `.git` inside), is under `.git`, or is a secret path. Refused if
  the total is over 5,000 files or 200 MB (the backup must fit).
- Touches: `files` (each stray path), `index`.
- Apply: untracked → unlink (a symlink is removed as a link, never followed). Tracked →
  `git restore --source=HEAD --staged --worktree -- <path>` (pathspecs as `:(literal)`).
- Verify: none of the removed paths shows in the status any more, and the agent-made paths are byte-for-byte unchanged.

**remove-stale-lock** `[--lock index|head|branch|packed-refs|config]` (default: every stale lock in the set)
- The fixed set:

  | Name | Path |
  |---|---|
  | `index` | `<worktree admin>/index.lock` |
  | `head` | `<worktree admin>/HEAD.lock` |
  | `branch` | `<common>/refs/heads/<card branch>.lock` |
  | `packed-refs` | `<common>/packed-refs.lock` |
  | `config` | `<common>/config.lock`, only when it is not empty (an empty read-only one is a sandbox stub; the stubs have their own cleanup) |

  Nothing else, ever.
- Stale means all of these: a regular file (not a link); `mtime` at least 120 s old; no holder of the card worktree; and
  for the common-dir locks (`branch`, `packed-refs`, `config`) no holder of any worktree of the clone (from
  `git worktree list`). The action runs inside `withRepoLock(clone)`, so the runner's own git work in the clone is not
  running. That is how "no git process holds it" is decided: every agent session and every runner git operation on
  this clone registers a hold or takes the repo lock, and a lock older than 2 minutes with neither is left over. A git
  process outside the runner (the owner's terminal) is covered by the age rule only. The report says so.
- Touches: `files` (each lock). Apply: unlink. Verify: gone.

**remove-empty-ref** `[--ref <full ref name>]`
- Without `--ref`: `findEmptyLooseRefs(clone)`, which finds every 0-byte loose ref under `<common>/refs`.
- With `--ref`: `isSafeGitRef(ref)` and it starts with `refs/`. The loose file must exist and be **empty or corrupt**:
  its content does not match `^[0-9a-f]{40}([0-9a-f]{24})?\n?$` and does not match `^ref: refs/\S+\n?$`.
- Refs of protected branches are refused. (The runner's own fetch already clears empty ones automatically, `git.ts:269`.)
  A ref whose branch is checked out in a worktree held by a shift is refused.
- Touches: `files` (each ref file, with bytes, mode, mtime). Apply: the same unlink with the inode re-check as
  `empty-refs.ts`. Verify: gone, and `git for-each-ref` exits 0.
- The test also proves that `git fetch` from a local origin fails before and succeeds after.

**undo** `--id <audit id>`
- Loads the manifest. Refused if: the backup is unknown or expired; the record is for another card or org; the record
  is itself refused or nothing_to_do; or it was already undone (the manifest has `undoneBy`).
- **Precondition: the current state equals the recorded after-state** (`sameState(manifest.after)` over exactly the
  touched refs, HEAD, index key and content key). If anything changed since (new commits, edits), the undo is refused
  (`changed_since`) and the report says what differs. An undo never throws away later work.
- It is a normal action: it backs up the current state first, so an undo can itself be undone. It also goes through
  every refusal of §4.5.
- Apply: `RepairBackups.restore(manifest)` (§4.8). Then `restoreTip` and a `BranchMoves` record back.
- Verify: `sameState(manifest.before)`, meaning the refs, HEAD, index key, content key and the restored files (bytes,
  mode) are exactly as before the action.

**list** (read-only, also allowed in a scan): the catalogue and this card's last 20 repair audit records with their ids.

### 4.5 Refusal rules (exact)

Each refusal has a rule id (audited as `rule`) and a plain text that names the guard and who can do it instead.

| Rule id | Refused when | Where checked |
|---|---|---|
| `unknown_action` | The name is not in the registry. | parse |
| `bad_params` | Params fail the action's strict schema (unknown key, wrong type, unsafe ref via `isSafeGitRef`, a sha that is not hex, a path with `..` or an absolute path). | parse |
| `not_devops` | The caller is not a DevOps shift. Or a read-only scan asks for a change. | service |
| `no_card` | The request has no card, or the card has no `worktreePath`/`branch`/`remoteUrlNormalized`/`project.key`. | target |
| `shift_holds_worktree` | `worktreeHolders(worktree)` is not empty (excluding this repair's own hold), **or** the supervisor has an active shift of the same card ref (any role, also a review in a read-only checkout), **or** for common-dir targets any worktree of the clone is held. Checked again inside the lock. | target + service |
| `other_project` | Any of these: the worktree path is not inside `paths.worktrees`; its folder is not `<root>/<project.key>-*/<card.ref>`; `ledgerRepoKey(worktree) !== card.remoteUrlNormalized`; the worktree is not registered in that clone; the branch the worktree is registered on (or, when detached, the branch the server named) differs from `card.branch`; `BranchLedger.has(repo, branch)` is false (the runner never made this branch); an undo id belongs to another card or org. | target |
| `secret_path` | `secretPathOf(p, cfg, …)` hits for the worktree, the clone's common dir, or any planned file (a lock, a ref file, a stray file such as `.env` or `id_rsa`). `cfg` is the DevOps shift's own `GuardConfig`, including `secretRoots` (runner secrets and keys). | target + plan |
| `sign_in` | Any touched path is inside the runner's private data (other than the card worktree and the clone), the local authority folder (`policyRoot`) or the runner's own installation folder. This is the runner side of the platform guard (§7). | target + plan |
| `protected_branch` | The card branch, or any ref in `plan.touches.refs`, is in the protected set: `main`, `master`, `develop`, `development`, `trunk`, the card's `workingBranch`, the repository's default branch (`resolveDefaultBranch`) and the configured `protectedBranches`. The card branch must also pass `isCardBranch`. Touched refs may only be `refs/heads/<card branch>` and `refs/guildwise/repair/<id>/*`, except in `remove-empty-ref`, where any non-protected ref is allowed. | target + plan |
| `unsafe_ref` | A branch or ref from the server or from params fails `isSafeGitRef`. | target + parse |
| `not_card_commit`, `no_record`, `diverged`, `dirty`, `in_progress`, `not_stray`, `too_large`, `nested_repo`, `changed_since`, `expired`, `already_undone` | The action-specific preconditions of §4.4. | plan |
| `backup_failed` | The backup could not be written or verified. The action did not run. | service |

`development` is added **only to this framework's protected set** (`devops/repair/target.ts`), as the Card Brief says.
`PROTECTED_BRANCHES` in the shell guard stays as it is.

### 4.6 Audit format

**Local full record:** `<dataDir>/logs/repair-audit.jsonl`, mode 600, one JSON line per request (also refusals):

```json
{ "id": "rp-20261224-7f3a9c1e", "at": "2026-12-24T09:12:03.120Z",
  "by": { "shiftId": "…", "agentId": "…", "requestId": "…", "requestedBy": { "kind": "agent", "name": "…" }, "origin": "ceo" },
  "orgId": "…", "card": { "ref": "GWP-560", "projectKey": "GWP", "branch": "guildwise/gwp-560-…" },
  "action": "worktree-reattach", "params": {}, "dryRun": false,
  "decision": "done | nothing_to_do | refused | failed_rolled_back | failed",
  "refusal": { "rule": "shift_holds_worktree", "text": "…" },
  "before": { "head": "detached@60cc615…", "refs": { "refs/heads/guildwise/gwp-560-…": "5f71d68…" }, "dirty": 0 },
  "after":  { "head": "refs/heads/guildwise/gwp-560-…@60cc615…", "refs": { "…": "60cc615…" }, "dirty": 0 },
  "backup": { "id": "rp-20261224-7f3a9c1e", "path": "<dataDir>/repairs/rp-20261224-7f3a9c1e" },
  "report": "Put the GWP-560 worktree back on guildwise/gwp-560-… at 60cc615; the branch moved from 5f71d68 to 60cc615; 3 commits kept. Undo: aom repair undo --id rp-20261224-7f3a9c1e",
  "undoOf": null }
```

The id is the backup id and the audit id (`rp-<yyyymmdd>-<8 hex>`, random).

**Server copy:** one `DevopsAuditEntry` with `kind: 'repair'`, `sessionRef: shiftId`, `shiftKind: 'devops'`,
`orgId`, `decision: 'allowed' | 'refused'`, `rule: 'repair.<action>'` or the refusal rule,
`command: <report text, redactSecrets, 2000 chars>`, and a structured `repair` field (`RepairAuditSchema` below, the
record without local paths except the backup id). It is sent only to a server that announces `REPAIR_FEATURE`.
`recordDevopsAudit` drops `kind: 'repair'` entries that come from the hook, the same as maintenance entries.

### 4.7 The rule for "made by an agent" (clean-stray-files)

**Worktree marks.** Whenever an agent session releases a card worktree, the runner writes a mark:
`<dataDir>/worktree-marks.json` (mode 600, atomic, in `RUNNER_PRIVATE`), keyed by the worktree's real path:
`{ by: shiftId | 'chat:<id>', cardRef, at, head, dirty: { <path>: <git hash-object sha, or 'deleted'> }, overflow? }`.
An agent session releases a worktree at two points:

- At **shift end**, in `supervisor.ts` after the WIP commit or the read-only rollback, next to the Rule D record
  (~line 3681).
- When a **chat work turn** releases the worktree (`chat/chat.ts`).

At most 5,000 paths are recorded. Above that, `overflow: true` is set.

**Rule.** A path P that `statusLinesWithoutStubs(W)` lists is **agent-made** if the latest mark of W lists P with the
same hash it has now, meaning the file is exactly as the last agent session left it. Every other listed path is
**stray**: it appeared or changed after the last agent session ended, or the session that made it no longer has it in
that form. Never candidates: sandbox stubs (dropped by `statusLinesWithoutStubs`; `removeSandboxStubs` cleans those),
ignored files (`node_modules`, `.env`: GWP-598's reinstall covers packages), and anything under `.git`.
**Fail closed:** no mark for W, an unreadable mark or `overflow` means no path is stray. The report says "no session
record for this worktree yet; nothing removed".

Why this rule: what a committing session leaves is committed by the runner's WIP commit, so a mark lists only what that
commit refused to take (someone's work, kept). What a read-only session leaves is rolled back. So a dirty file that
does not match the last mark was made outside any agent session: by hand, by a crashed tool, or by damage after the
session. That is exactly the "leftover that no agent made".

### 4.8 Backup format and location

`<dataDir>/repairs/<id>/` (mode 700, in `RUNNER_PRIVATE`; no agent sandbox mounts it):

```
manifest.json          schema 1: id, action, params, card, repoKey, clonePath, worktreePath, by, at,
                       touches, before: State, after?: State, tipBefore: TipRecord|null, undoneBy?
files/<n>              raw bytes of every file in touches.files (lock, ref file, stray file);
                       manifest lists { n, path, existed, size, mode, mtimeMs, sha256, kind: file|symlink, linkTarget? }
index                  a copy of the worktree index (when touches.index)
```

Anchor refs in the clone, `refs/guildwise/repair/<id>/<k>`, point at every commit a touched ref or HEAD pointed at
before. Git gc cannot prune them, and they are never pushed (every push names explicit refspecs).

`State = { head: { symbolic: string|null, sha: string|null }, refs: Record<ref, sha|null>, indexKey: sha256(git ls-files --stage -z) | null, contentKey: <tree of all non-ignored files, as card-fence contentKey> | null, files: [{path, exists, sha256, mode}] }`.

**Restore (undo and automatic rollback):** in this order:

1. refs: `update-ref <ref> <before> <current>` (compare-and-swap), or `update-ref -d` when absent before.
2. HEAD: `symbolic-ref HEAD <ref>`, or `update-ref --no-deref HEAD <sha>`.
3. worktree content: `reset --hard -q <before head>`, only when `worktreeFiles` was touched.
4. index: copy back.
5. files: write the bytes back with `O_EXCL` into a missing path, `chmod`, `utimes`. Symlinks are recreated as links.
6. Then `sameState(before)`.

**Retention:** 30 days or 2 GB in total, whichever comes first, oldest first. Pruned at runner start and before each
new backup. A pruned backup also drops its anchor refs. An undo of a pruned id is refused with `expired`.

### 4.9 Request message and server relay

**packages/shared** (new `src/devops/repair.ts`, exported from the package index):

```ts
export const REPAIR_ACTIONS = ['branch-restore','worktree-reattach','clean-stray-files',
  'remove-stale-lock','remove-empty-ref','undo','list'] as const;        // GWP-598 appends its three
export const RepairActionNameSchema = z.enum(REPAIR_ACTIONS);
export const RepairRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('branch-restore'), params: z.object({ to: z.string().regex(/^[0-9a-f]{7,64}$/).optional() }).strict() }),
  z.object({ action: z.literal('worktree-reattach'), params: z.object({}).strict() }),
  z.object({ action: z.literal('clean-stray-files'), params: z.object({ paths: z.array(z.string().min(1).max(4000)).max(200).optional() }).strict() }),
  z.object({ action: z.literal('remove-stale-lock'), params: z.object({ lock: z.enum(['index','head','branch','packed-refs','config']).optional() }).strict() }),
  z.object({ action: z.literal('remove-empty-ref'), params: z.object({ ref: z.string().max(250).refine(isSafeGitRef).optional() }).strict() }),
  z.object({ action: z.literal('undo'), params: z.object({ id: z.string().regex(/^rp-\d{8}-[0-9a-f]{8}$/) }).strict() }),
  z.object({ action: z.literal('list'), params: z.object({}).strict() }),
]);
export const RepairAuditSchema = z.object({ id, action, params, decision, card: { ref, projectKey }, refusalRule?, before?, after?, backupId?, undoOf? });
export const REPAIR_RPC = 'devops.repair';            // IPC method of `aom repair`
export const REPAIR_FEATURE = 'devops-repair:1';      // a server that stores kind 'repair' audit rows
```

- `DevopsAuditEntrySchema`: `kind` gains `'repair'`. Add an optional `repair: RepairAuditSchema`, and a refine that a
  repair entry names its org.
- `DevopsShiftSchema`: an optional `repair: RepairRequestSchema` (an action the requester named; DevOps decides and
  runs it).
- DevOps prompt (`src/prompt/devops.ts`): a short "Repair actions" section listing `aom repair <action>` with one line
  each, the undo line, and "never repair by hand in a card worktree; use these". Its text must not say DevOps is
  unavailable on the platform project (GWP-596 removes that).

**apps/runner:** `aom repair <action> [--to <sha>] [--path <p>]... [--lock <name>] [--ref <ref>] [--id <id>] [--dry-run]`
in `aom/aom-cli.ts`. It sends rpc `devops.repair`. Usage goes in the help text. The supervisor routes `devops.repair`
in `handlerFor(...).rpc` before the scan/box allowlists, as `maintenance.containers` does. Add `devops.repair` to
`SCAN_RPC_ALLOWED` so that a scan gets `list` and dry-runs only (the service enforces this).

**apps/server:**
- `RunnerHandlers.devopsRequest` (`handlers.ts:2064`) and the CEO's DevOps request (`commands/devops.ts`) accept an
  optional `params.repair`. It is validated with `RepairRequestSchema`; an invalid one is refused with the zod message.
  It is stored in a new `devops_requests.repair jsonb` column and relayed into the shift's `devops.repair`. The `aom
  devops` CLI gets `--repair <action> [--to …]` for card agents.
- `applyDevopsAudit` stores `kind: 'repair'` rows with `repair jsonb`. The org is stored only when the workstation
  serves it, as for maintenance.
- The welcome features announce `REPAIR_FEATURE`.
- Migration `3070_devops_repair.sql` (the next free number at build time):
  ```sql
  ALTER TABLE devops_audit DROP CONSTRAINT IF EXISTS devops_audit_kind_check;
  ALTER TABLE devops_audit ADD CONSTRAINT devops_audit_kind_check CHECK (kind IN ('shift','chat','maintenance','repair'));
  ALTER TABLE devops_audit ADD COLUMN IF NOT EXISTS repair jsonb;
  ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS repair jsonb;
  ```

## 5. Risks

| Risk | Mitigation |
|---|---|
| The fence and a repair interfere (the repair reverted at shift end, or a hand edit hidden). | Fence check before, snapshot and `startedAtMs` refreshed after (§4.3 steps 5 and 13). Test: a hand edit before a repair is still reverted, and a repair is not reverted. |
| Rule D blocks the finalize after a branch move. | `recordTip(..., 'repair')`, plus the `'repair'` kind in `TipHow`/`HOWS`. Test: `ruleA` accepts the repaired tip. |
| A read-only shift of another card in the same clone flags the ref change. | Runner `git()` (journaled), so the GWP-358 journal shows it as the runner's own change. Test with the journal on. |
| Backup size (clean-stray-files). | Caps (5,000 files / 200 MB) refuse before anything changes. Retention of 30 days / 2 GB. |
| Hygiene or branch tidy-up deletes `refs/guildwise/repair/*`. | Check `devops/branch-cleanup.ts` and `git/sweep.ts`: they must leave `refs/guildwise/repair/*` alone (only `RepairBackups.prune` removes them). GWP-599 must keep this. |
| The age rule for locks misses a live non-runner git process (the owner's terminal). | 120 s age. The report says so. Undo recreates the lock exactly. |
| Undo after later work would lose that work. | `changed_since` refusal. |
| `worktree-marks.json` is missing for old worktrees right after the upgrade. | Fail closed. The first agent session that ends there writes a mark. |
| Diverged sign-off case (GWP-560 exactly) is not automatic. | `branch-restore --to <H>` then `worktree-reattach` solves it in two named, undoable steps. Automatic replay is a follow-up. |
| Merge conflicts with GWP-596 (handlers.ts, prompt/devops.ts) and GWP-598 (registry). | Different sections. GWP-598 is built after this card by the same builder (group repair-actions). |

## 6. Acceptance criteria → design → tests

Unit tests are in `apps/runner/test/repair-*.test.ts`, on temporary git repositories built in the test (a bare origin, a
clone, a linked card worktree under a temporary `worktrees/<KEY>-x/<REF>` root, a `BranchLedger`, a `TipStore`).

| AC | Design | Test |
|---|---|---|
| Request each action by name. Unknown name or bad params are refused and nothing changes. | §4.2 parse, §4.9 schema and CLI | `repair-registry.test.ts`: each name parses. `frobnicate`, an unknown key, `--to ../x`, a non-hex sha and an unsafe ref are refused. The repository state (`captureState`) is identical before and after. A refused audit line is written. |
| Backup before change; audit (who, card, action, params, before/after, backup location); report. | §4.3 steps 8-12, §4.6, §4.8 | `repair-<action>.test.ts` for each action: the manifest exists before apply (apply spy asserts it), the audit line has every field, and the report text names the change. `repair-backup.test.ts`: an injected backup write failure means apply is never called, `backup_failed` is audited and the state is unchanged. |
| Undo restores the exact state (refs, HEAD, files). | §4.4 undo, §4.8 restore | Each action test ends with `undo --id`, then `sameState(before)` over refs, HEAD, index key, content key and restored file bytes and mode. Also: undo is refused with `changed_since` after a new commit, and undo of undo works. |
| Refused while a shift holds the worktree, for another project, for a secret/sign-in path, for a protected branch. One test each. | §4.5 | `repair-refusals.test.ts`: `holdWorktree(wt,'shift-x')` → `shift_holds_worktree`; a card whose `remoteUrlNormalized` or project key does not match → `other_project`; a stray `.env`/`id_rsa` and a worktree under a secret root → `secret_path`; a target in the runner data or policy folder → `sign_in`; card branch `development` (and the working branch) → `protected_branch`; branch `a..b` → `unsafe_ref`. Each asserts "nothing changed". |
| GWP-492/560 detached worktree. | §4.4 worktree-reattach | `repair-reattach.test.ts`: detached HEAD with 3 commits ahead of the branch → on the branch, the ref is at H, all 3 commits are reachable from the branch, and files are unchanged. Also the branch-missing case (GWP-444), the diverged refusal and the undo. |
| GWP-560 older copy. | §4.4 branch-restore | `repair-branch-restore.test.ts`: the branch is at an older card commit and the later card commit is HEAD of the worktree → moves there, and Rule D `ruleA` accepts the tip. A development commit and another card's commit are refused (`not_card_commit`). No `--to` → back to the TipStore record. |
| Empty ref breaks fetch. | §4.4 remove-empty-ref | `repair-empty-ref.test.ts`: create a 0-byte `refs/heads/guildwise/x` (mode 0444). `git fetch origin` fails. Run the action. `git fetch origin` succeeds. Undo puts back the 0-byte file with mode 0444. A protected-branch empty ref is refused. |
| No free-form shell command; the guard is not widened. | No action takes a command or a path outside the worktree. `guard.ts` only gains an export. | `repair-registry.test.ts`: no schema has a free string besides `paths` (confined) and `ref` (`isSafeGitRef`). The existing `devops-guard*.test.ts` suites pass unchanged (`git diff` of `guard.ts` shows only the export). |
| The owner approved the design before the build. | This report goes to the Design gate. | n/a |

Further tests:

- `repair-stray.test.ts`: the mark rule. An agent-made file is kept, a later-changed file is removed, no mark means
  nothing is removed, and a stub is ignored.
- `repair-lock.test.ts`: a fresh lock is kept, an old lock is removed, and a held worktree is refused.
- `repair-fence.test.ts`: the fence interplay.
- Server `apps/server/test/devops-repair-relay.test.ts`: `aom devops --repair worktree-reattach` is stored and appears
  in the shift's `devops.repair`; a bad repair is refused; a `devops.audit` `kind: 'repair'` row is stored with its jsonb;
  a foreign org is not stored.
- Shared schema tests in `packages/shared`.
- After merge, a devbox check (tester or owner): DevOps repairs a deliberately detached GWP test worktree by name, with
  no person involved.

## 7. Assumptions about unlanded dependencies (GWP-596)

1. GWP-596 removes the "not available to the platform team" refusal in `RunnerHandlers.devopsRequest`, so GWP cards
   and Ada can open DevOps requests. *If wrong:* the runner side and all unit tests of this card are unaffected. Only
   the devbox end-to-end check on GWP has to wait.
2. GWP-596's named platform guard covers the platform-team settings, the hosted deploy/approval flow, other orgs' data
   and the runner's own installation and sign-ins, and it is enforced where requests are created (server). This card
   adds only the runner-side part that concerns repairs: the `sign_in` refusal (runner data, policy folder, runner
   installation). *If wrong* (for example GWP-596 puts a shared guard function in the runner): `target.ts` calls that
   function instead of its own `sign_in` list. The rule id stays.
3. GWP-596 does not change the `DevopsShiftSchema.card` fields this design reads (`ref`, `project.key`, `branch`,
   `worktreePath`, `remoteUrlNormalized`, `workingBranch`) and does not add a `repair` field or column of its own.
   *If wrong:* adjust the field names in `target.ts` and the migration.
4. Both cards edit `packages/shared/src/prompt/devops.ts` and `handlers.ts` `devopsRequest`. The edits are in different
   sections, and whichever lands second merges. *If wrong:* a merge conflict only.

## 8. Not in this card

- The routine part without an agent (branch sync, removing finished cards' folders): GWP-599.
- Reinstall from the lockfile (GWP-581), clearing a stopped shift, restarting a check: GWP-598 (same registry).
- Automatic replay of a detached HEAD's commits onto a recorded sign-off copy: possible follow-up.
