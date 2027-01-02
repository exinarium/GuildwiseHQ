# GWP-358: Read-only roles, second layer: refuse and roll back ref, config, hook and info writes

Follow-up to GWP-317 (`docs/investigations/GWP-317-review-hardening-2-4-read-only-roles-cannot-write.md`), which split
out G4 and G5. Runner only (`apps/runner`). Read on `7b12a2754`, re-checked on `60a83be20` (GWP-359's `verdict-head.ts`
landed in between; it reads the TipStore, not the worktree, and does not change this design).

## 1. Question

Can the post-shift guard (layer 2) on its own refuse and undo what a read-only shift
(`isReadOnlyWorktreeRole` / `readOnlyRole`: no `edit`, no `mayCommit`) does to the shared repository outside its
worktree when the sandbox (layer 1) has failed? The card names four gaps.

## 2. Findings

### 2.1 The four gaps, with their sources

| Card gap | Source in GWP-317 (word for word) | State on `7b12a2754` |
|---|---|---|
| 1. Branch and tag moves only warned | 2.5 **G4**: "A read-only role that moves `main` (or another protected branch) to existing commits, for example `update-ref refs/heads/main <card tip>`, gets only a WARN: the `readOnlyRole(input)` excuse in `judgeMoves` assumes the sandbox held. Tags, `refs/replace` and `refs/notes` are never compared, and nothing re-checks other refs after an accepted report." Section 6 split-out G4. | Open. `guard.ts` `judgeMoves` ~1280-1306 (WARN), `otherBranchViolation` only lists `refs/heads` that exist now (a **deleted** branch is never a candidate) and skips `isRunnerOwnedBranch`. A non-protected other-card branch moved to existing commits passes **silently** (`provenance = true`, `made = false`, not `nonCard`). |
| 2. `.git` config and hooks protected by the sandbox only | 2.5 **G5**: "`.git` config, hooks and info writes are protected by the sandbox only. With the sandbox failed, a write to `<common>/config` (`core.hooksPath`, `includeIf`), `hooks/*` or `info/*` is not detected by any guard." Section 6 split-out G5. | Open. No config or hook snapshot exists anywhere in `guard.ts` / `supervisor.ts`. The runner's own git is safe (`GIT_HARDEN_ARGS`), the owner's next git is not. |
| 3. Bare `update-ref` / `pack-refs` not denied | 2.2 (permission rules) and G4's `update-ref` example. | **Layer 1 is partly open**: `gitDenyForms` (`claude-policy.ts` ~427) emits the `-C`/`-c`, `VAR=… git`, `/usr/bin/git` and `git-<verb>` forms, but the **plain** prefix rule only for `symbolic-ref` (`Bash(git symbolic-ref:*)`). `ALWAYS_DENIED` holds plain `push` and `reset --hard` only. So plain `git update-ref refs/heads/main X` and `git pack-refs --all` are **not** denied by any rule, for shift or chat settings. `git-deny-forms.test.ts` checks only that the constants contain the verbs (line 399) and has no plain-form row for them. Layer 2 sees no ref outside the card branch (gap 1). |
| 4. "The fourth gap" | **Owner's answer on this card (2026-12-20, ledger decision 6c6defac), naming backlog item `a30679b4-6afd-4a85-bed0-e19abcc3df23`**, word for word: "a read-only shift that repoints its worktree .git file can hide a branch move from the rollback." It is not a numbered item in the GWP-317 investigation (G1–G3 are built: `branchRewritten`/`history_rewritten`, fail-closed `resetReadOnlyWorktree`/`readonly_rollback_failed`, `architectGit`). | Open, see 2.5. |
| (also in scope) G5's "info writes" | 2.5 **G5** (quoted above) and `objects/info/alternates`. The owner: "Covering G5's info/* writes and objects/info/alternates as well is fine." | Open, see 2.4. |

The GWP-317 card thread itself is not readable from a design shift (`aom card` shows only this card; the ledger search
for GWP-317 returns only its E2E-environment questions). The git history of GWP-317 (`5ebafc1ff..a78b25af0`) has no
handoff text beyond the investigation. The backlog item's text is known only as the owner quoted it.

### 2.2 How the guard works today for a read-only role

- Start (`supervisor.ts` ~2171-2198): `startSha`, `dirtyAtStart` (first start only), `branchesAtStart =
  snapshotBranches(cwd)` (`refs/heads` only; re-taken on resume).
- Report (`submitOnce` ~6607): `runGuard` → `readonly_role_modified_code` / `reviewer_modified_code` when HEAD moved
  outside a recorded runner chain (`runnerChain`, `branch-moves.json`, sign-off / conflict-merge) or a path changed;
  `wrong_branch`; `otherBranchViolation` (WARN only for read-only roles, see above).
- Shift end (~2967): `rollBack` → `resetReadOnlyWorktree` to the start or accepted runner tip; failure →
  `readonly_rollback_failed` on `shift.ended` + card comment. No quarantine exists; the next shift starts on whatever is
  there.
- Sign-off race (ledger fdd37c94, 324a3de2, f57b047a, 72e51922): fixed for the card's own branch by the recorded
  runner chain (`runnerChain`, tagged `casUpdateRef`/`moveBranchAt` moves) and the card barrier
  (`cardBarrier.waitOthers`, `SIGN_OFF_WAIT_MS`) that holds the next shift until the previous committing shift's
  sign-off and Rule D record are done. Tests: `guard-runner-moves.test.ts`, `sign-off-barrier.test.ts`,
  `readonly-roles-guard-supervisor.test.ts` T4. This design does not touch the card-branch path.

### 2.3 Who else writes the shared clone while a read-only shift runs

The ref store, config and hooks of a clone are shared by every worktree of it and by the owner's own checkout (the main
clone). Legitimate writers during a read-only shift:

1. **The runner itself**, far beyond `noteMove`: other cards' `worktree add -b` (worktrees.ts 113), `branch -D` after a
   merge (merged.ts 101, worktrees.ts 428, branch-cleanup, hygiene 806, saved-work), hygiene `branch -f <wb> <origin>`
   (263), base syncs (`git.ts` 678, sync-branch 328), release refs (release-ship 249/375, release-docs-prep 738,
   release-prep-task 114), card-fence keep refs, scratch-clone 166, every `fetch` (auto-followed **tags**,
   `refs/remotes`), config writes (`repo/access.ts` 82/90 `core.sshCommand`, `repo/move.ts` 291, and `branch -D`
   removing a `[branch "x"]` section). Only `casUpdateRef`/`moveBranchAt` call `noteMove`, and only tagged moves are
   persisted.
2. **Committing shifts in sibling worktrees** (builders committing on their own card branch).
3. **The owner by hand** in the main clone: a hand commit on `main` (gate-fixes-4 Rework 3 decided this is accepted with
   a WARN during a review: `guard.test.ts` ~711, `gate-fixes-4-supervisor.test.ts` ~300), a `git pull` (ff to origin,
   new tags).

Without the sandbox, an agent can do anything the owner can do in the repository, including forging the main clone's
reflogs. So layer 2 cannot attribute a ref write by reading the repository. It can only attribute through records the
repository does not hold: the runner's own data dir (already trusted for `branch-moves.json` and the TipStore), the
supervisor's own shift registry, and a fresh read of origin.

### 2.4 G5 `info` writes (in scope by the owner's answer, section 9)

Git reads these files on every command, from anyone's git (the owner's, a DevOps engineer's, an agent's next
session):

- `<common>/info/grafts`: rewrites parents (history the owner sees and pushes differs from what was reviewed);
- `<common>/info/attributes`: `filter=`/`diff=`/`merge=` drivers for every path (programs, once a driver is in config),
  `export-ignore`, `eol`;
- `<common>/info/exclude`: hides files from `git status` / `git add -A` (the owner commits without seeing them);
- `<common>/info/sparse-checkout` and `<common>/worktrees/<wt>/info/sparse-checkout`: changes what a checkout writes;
- `<common>/objects/info/alternates` and `http-alternates`: git reads objects from a folder the attacker controls
  (same class; `OBJECTS_DENIED` already names them for layer 1).

The runner is safe (`GIT_HARDEN_ENV`: `GIT_GRAFT_FILE=/nonexistent`, `GIT_NO_REPLACE_OBJECTS`), the owner is not.

### 2.5 The fourth gap in detail: a repointed worktree `.git` file

Every read and write the guard and the rollback do for the card worktree is `git(<worktree>, ...)`, and git finds the
repository through `<worktree>/.git`:

- start: `startSha` and `branchesAtStart = snapshotBranches(cwd)` (`supervisor.ts` ~2206 on `60a83be20`);
- report: `runGuard` reads `rev-parse HEAD`, `status`, the reflog and `siblingWorktreeBranches` in the worktree
  (`guard.ts` ~272, ~353, ~50);
- shift end: `rollBack` → `resetReadOnlyWorktree` (`guard.ts` ~602): `state()` reads HEAD, `refs/heads/<branch>` and the
  status in the worktree; when they already look right it returns "nothing to undo".

The only check on the pointer is `gitPointerProblem` (`harden.ts` ~125), run by `git()`. It checks the **shape**, not
the **identity**: the `.git` file must name some folder `…/worktrees/<name>` outside the worktree whose `commondir`
leads to `<that>/../..` and whose `gitdir` leads back. Any repository passes, including one the agent made in `/tmp`.
A `.git` **directory** passes without any check ("a plain clone is fine"), and so does a `.git` file that names an
admin folder of the right clone but another worktree whose `gitdir` the agent also rewrote.

The exploit with layer 1 off (one Bash call each):

1. `git update-ref refs/heads/<card> <X>` (or `main`, a tag, another card's branch) in the real clone;
2. `git init /tmp/f && git -C /tmp/f worktree add …` or plain files: an admin folder `/tmp/f/.git/worktrees/w` with
   `HEAD` = the start commit, `commondir` = `../..`, `gitdir` = `<worktree>/.git`, and `objects/info/alternates` →
   the real object store so every commit resolves;
3. write `gitdir: /tmp/f/.git/worktrees/w` into `<worktree>/.git` (or replace `.git` by a directory holding a copy).

From then on the guard sees HEAD at `startSha`, no other branch moved and a clean tree; `resetReadOnlyWorktree` finds
nothing to undo (or "undoes" the fake repository), and the shift is accepted while the real ref stays moved. The
card-branch tip itself is still caught later by the TipStore (Rule D, `verdictHead`), but no other ref is, and nothing
puts any of them back. The same trick hides gap 1-3 writes from any check that reads through the worktree, so **every
read of the new checks must go to the clone the runner knows, never through the worktree's `.git`**: that is the core of
the fix (4.2 "pinned repository").

Also open on the same path: a pointer that is already wrong when a later shift starts (a previous shift's agent changed
it and the runner noticed nothing) makes that shift's `startSha` and snapshots wrong too. The start therefore checks the
pointer against the clone the runner owns (`repo.localPath`) before anything is read.

## 3. Options compared

### 3.1 How runner-made ref changes are recognised (the core decision)

| Option | For | Against | Verdict |
|---|---|---|---|
| A. Extend `noteMove`: route every runner ref write through a recorder | Pure TypeScript, close to today | ~25 call sites (2.3), and every future one must remember it. A missed site gives a false refusal; a fetch's auto-followed tags cannot be routed at all | Not chosen |
| **B. A runner ref journal from git's `reference-transaction` hook**, enabled only for the runner's own git | Exact (git reports old, new and ref of every transaction, including fetch tags and `branch -D`), one place (`git()`), nothing per call site | Changes `GIT_HARDEN_ARGS` for runner git (hooks dir no longer `/dev/null` but a runner-private dir that holds only this hook); one `sh` per ref transaction | **Chosen** |
| C. `for-each-ref` before and after every ref-writing runner git call | No hook | Time-window attribution: an agent write that lands inside a runner call's window counts as the runner's (fail open); 2 extra spawns per call; needs an argv classifier | Fallback only, if B cannot run on a platform |
| D. Rules only (sync-only, reachable from origin, sibling) | No new mechanism | Squash-merged branch deletes, release refs and hand work all become false refusals; a read-only agent's `reset main` to an older commit counts as a sync | Not chosen |

### 3.2 What a read-only shift is excused for, per changed ref

| Excuse | Today (read-only role) | Design |
|---|---|---|
| `readOnlyRole(input)` (the role "cannot" commit) | excuses protected-branch moves | **Removed** for read-only roles: it assumes layer 1 |
| `madeByThisShift` (HEAD reflog of this worktree) | decides | Not used for read-only roles: a read-only role never moves refs through its own HEAD reflog, so "not made here" proves nothing |
| `cardHasOwnWork` | not reached (readOnlyRole is first) | Not used for read-only roles (it is a committing-role heuristic) |
| `isSyncOnly` (tip adds nothing beyond origin tips or the old tip) | excuses, including a **backwards** reset that drops local commits | Replaced, for read-only roles, by the stricter E3 below (a fast-forward or creation to exactly what origin has) |
| sibling worktree branch | excused | E2: only when a **committing** shift ran in that sibling worktree during this shift |
| `isRunnerOwnedBranch` | skipped | Compared like any ref; the runner's own writes are excused by E1 |

Committing roles keep `judgeMoves`/`otherBranchViolation` exactly as today.

## 4. Design

### 4.1 Runner ref journal (`apps/runner/src/git/ref-journal.ts`, new; `git.ts`, `harden.ts`)

- At runner start (`runner.ts` next to `setBranchMoves`, ~930): `setRefJournal(RefJournal.forRoot(paths.root))`.
  It (re)writes `<dataDir>/git-hooks/reference-transaction` (mode 0700 dir, 0755 file, fixed content, rewritten on
  every start) and owns `<dataDir>/ref-journal/` (0700).
- Hook (POSIX sh, no git call inside):

  ```sh
  #!/bin/sh
  [ "$1" = committed ] || exit 0
  [ -n "$GW_REF_JOURNAL_DIR" ] || exit 0
  f="$GW_REF_JOURNAL_DIR/$(date +%s)-$$-$PPID"
  { printf '#%s\n' "$PWD"; cat; } >> "$f" 2>/dev/null || true
  exit 0
  ```

  (exit 0 always: a journal write must never abort a runner transaction; `prepared` is ignored, so it cannot veto.)
- `git()` (`git.ts` ~190): only when a journal is set, replace `core.hooksPath=/dev/null` with
  `core.hooksPath=<dataDir>/git-hooks` and add `GW_REF_JOURNAL_DIR` to the env. Keep a constant
  `GIT_HARDEN_ARGS` for every other user (sessions, boxes, `aom` CLI inside a session get `/dev/null` as now: the
  journal is unset in those processes). Put the substitution in one helper `runnerGitArgs()` in `harden.ts`, with a
  comment that the directory is runner-private and holds only this hook.
- `RefJournal.since(commonDir, fromMs)`: reads the files with mtime ≥ `fromMs - 2 s`, maps each `#<PWD>` to its common
  dir (pure fs, reuse `linkedAdmin`-style reading of `.git` → `commondir`; a bare repo's PWD is the git dir), returns
  `{ ref, old, new, at }[]` in file order. Unparsable lines are ignored. Sweep files older than 24 h at start and once
  an hour.
- Config writes by the runner (rare): in `git()`, for a call whose argv is a config write (`config` without a read
  flag, `remote add|set-url|remove|rename`, `branch -d|-D|-m|-M|--set-upstream-to|--unset-upstream`, `submodule`,
  `worktree add`), read `git config --file <common>/config --null --list --no-includes` before and after and append
  the changed keys to the same journal (a line `cfg <file> <key>`). Race window accepted (rare calls; a miss is a false
  refusal, never a false accept).
- Trust: the same as `branch-moves.json` (RUNNER_PRIVATE data dir). Say so in the file comment.

### 4.2 Repository snapshot (`apps/runner/src/shifts/repo-snapshot.ts`, new)

```ts
export interface RefState { refs: Record<string, string>; packed: Record<string, string>; symrefs: Record<string, string> }
export interface FileEntry { kind: 'file' | 'link' | 'missing'; mode?: number; sha256?: string; target?: string; size?: number }
export interface GitFilesState { files: Record<string, FileEntry> } // absolute path -> entry
/** Gap 4: where the worktree's git really is, fixed at start from the clone the runner owns. */
export interface PinnedRepo { worktree: string; dotGit: FileEntry; commonDir: string; adminDir: string }
export interface RepoSnapshot { pin: PinnedRepo; takenAtMs: number; refs: RefState; files: GitFilesState; blobDir: string }
export async function pinRepo(worktree: string, clonePath: string): Promise<PinnedRepo>   // throws PinError
export function pointerProblem(pin: PinnedRepo): string | undefined                      // pure fs, no git
export async function snapshotRepo(pin: PinnedRepo, blobRoot: string): Promise<RepoSnapshot>
export async function readRepoState(pin: PinnedRepo): Promise<{ refs: RefState; files: GitFilesState }>
```

- **pin** (gap 4, taken first): `commonDir = realpath(git rev-parse --git-common-dir)` run in `clonePath`
  (`repo.localPath`, the runner's own clone; its `.git` is a directory the runner made). Then, by reading files only
  (`lstat`, no git, no link followed): `<worktree>/.git` must be a regular file whose `gitdir:` names
  `realpath(<commonDir>/worktrees/<name>)` for some `<name>`, that admin folder must be a plain directory whose
  `commondir` leads to `commonDir` and whose `gitdir` leads back to `<worktree>/.git`, and `git -C <clonePath> worktree
  list --porcelain` must list `<worktree>`. Anything else throws `PinError` (the shift does not start, 4.5). The
  `.git` file's bytes, and `<admin>/commondir` and `<admin>/gitdir`, go into **files** below.
  `pointerProblem(pin)` re-checks the same thing later and names what differs: `<worktree>/.git now names
  /tmp/f/.git/worktrees/w (was <common>/worktrees/GWP-358)`, `<worktree>/.git is now a directory`, `<admin>/gitdir
  changed`.
- **Every git read and write of this file runs against the pin, never through the worktree:** refs and config with
  `git(pin.commonDir, args, { env: { GIT_DIR: pin.commonDir } })` (the form `pushTripwire` already uses for a bare
  path; `git()`'s `gitPointerProblem(cwd)` passes because `<commonDir>/.git` does not exist); the worktree's own HEAD
  and index with `GIT_DIR=<pin.adminDir>` and `GIT_WORK_TREE=<pin.worktree>`. Files are read by absolute path from the
  pin. This is what makes gaps 1-3 and the info check immune to a repointed `.git`.
- **refs**: `git for-each-ref --format='%(refname)%00%(objectname)%00%(symref)'` over everything **except**
  `refs/remotes/*` (untrusted by design since GWP-80/108, rewritten by every fetch) and this card's own
  `refs/heads/<branch>` (judged by the existing HEAD/`runnerChain` rule). A `for-each-ref` stderr line "ignoring broken
  ref" is itself a change (fail closed, names the ref). **packed**: `packed-refs` parsed (name → value, peeled lines
  ignored; absent file = `{}`; reftable repositories skip this). **symrefs**: `<common>/HEAD` (the main checkout).
- **files** (gaps 2 and 4, G5 info): `<worktree>/.git`, `<admin>/commondir`, `<admin>/gitdir` (gap 4), `<common>/config`, `<common>/config.worktree`, every `<common>/worktrees/*/config.worktree`,
  `<admin>/config.worktree`, `<common>/modules/**/config` (as `submoduleGitDirs`); every entry of `<common>/hooks/`
  (two levels); the `core.hooksPath` directory when a snapshot config file sets it (resolved like git, relative to the
  worktree root); every entry of `<common>/info/`, `<admin>/info/`, `<common>/objects/info/alternates`,
  `http-alternates`. Read with `lstat` (a link is recorded as a link, never followed). Content up to 1 MiB per file is
  copied to `blobDir` (`<dataDir>/shift-snapshots/<shiftId>/`, 0700); a bigger file has only its hash (it then cannot
  be restored, which fails closed).
- Taken in `supervisor.ts` right after `snapshotBranches` (~2198) for every card shift with a worktree **and** for a
  `ReadOnlyCheckout` shift (same ref store), only when `isReadOnlyWorktreeRole(msg.agent.permissions)`. Persisted with
  the resume record like `dirtyAtStart` (~1371/1456) and **not** re-taken on resume. `blobDir` is removed when the shift
  ends cleanly.
- `pinRepo` runs **before** `startSha`, `dirtyAtStart` and `branchesAtStart` are read (they read through the worktree),
  for a read-only role; on resume `pointerProblem(saved pin)` runs instead, and a problem is a 4.5 quarantine, never a
  re-pin.

### 4.3 The check (`guard.ts`, new `readOnlyRepoViolations(input)`)

`GuardInput` gains `repoAtStart?: RepoSnapshot`, `refJournal?: (commonDir, fromMs) => JournalEntry[]`,
`committingSiblings?: Set<string>` (worktree paths that hosted a committing shift since this shift started, from the
supervisor's shift registry: record `{path, from, to}` when a `mayCommit` shift starts and ends), and
`originNow?: () => Promise<Map<string, string> | null>` (a fresh `ls-remote` of heads and tags with the runner's auth,
the same reader as the start-of-shift origin read; null on failure).

In `runGuard`, when `readOnlyRole(input)`: **first** `pointerProblem(input.repoAtStart.pin)`. A problem is the violation
`readonly_git_pointer_changed` (detail: what it names now and what it named at start) and `runGuard` returns at once
with it plus the ref/file violations of `readOnlyRepoViolations` (which read through the pin, so they are still right);
the existing worktree checks (HEAD, status, reflog), which read through the `.git` file, are **not** run on a moved
pointer (their answer would be the fake repository's). Otherwise: skip `otherBranchViolation` and push `...await
readOnlyRepoViolations(input)`. In both cases add one pinned check of the card branch: `refs/heads/<branch>` read from
`pin.commonDir` must equal the worktree HEAD the existing check read (else `readonly_ref_changed: refs/heads/<branch>
is at <x>, the worktree shows <y>`). Committing roles: unchanged.

Per ref whose value at the end differs from `repoAtStart` (moved, created, deleted, or `packed` value changed to
something that is neither the start packed value nor the start effective value: so a `pack-refs` that changes no value
is not a change), it is **excused** when:

- **E1 runner**: the last journal entry for this ref since `takenAtMs` has `new` equal to the current value (or
  deletion when it is gone). A later agent write over the runner's value is therefore not excused.
- **E2 sibling**: `refs/heads/<b>` is checked out in a linked worktree in `committingSiblings`.
- **E3 origin** (owner pull, owner fetch): `refs/heads/<b>` moved forward (start value is an ancestor of the new value,
  read with `withTrustedHistory`) or was created, or `refs/tags/<t>` was created, **and** the new value equals what
  `originNow()` reports for the same name. Asked once per check, only when something is still unexcused. A failed read
  excuses nothing. Never for a deletion or a backwards move.

Everything else is a violation:

- `readonly_ref_changed`: `refs/heads/main moved a1b2c3d4 -> 9f8e7d6c; refs/tags/v1.2.0 created at 0c0ffee0;
  refs/heads/x deleted (was 12345678); packed-refs value of refs/heads/y changed; HEAD of the main checkout now points
  at refs/heads/z (was refs/heads/main)` (first 10, full list in `paths`).
- `readonly_git_config_changed`: file and keys, e.g. `<common>/config: core.hooksPath set to /tmp/h; include.path
  added`. Config is compared as parsed key/value lists (`--null --list --no-includes`); a key the runner journaled
  (4.1) in the window is excused; an unparsable file, a link or a missing file is a change of the whole file.
- `readonly_git_hooks_changed`: `hooks/pre-commit added; hooks/post-checkout changed; core.hooksPath dir <p>:
  pre-push removed`.
- `readonly_git_pointer_changed` (gap 4): `<worktree>/.git now names /tmp/f/.git/worktrees/w (was
  <common>/worktrees/GWP-358)`; `<worktree>/.git is now a directory`; `<admin>/gitdir changed`.
- `readonly_git_info_changed` (G5 info): `info/attributes changed; info/grafts added; objects/info/alternates added`.

The detail of each names the ref, key or file, so the card thread line "Shift rejected by the runner (rule: detail)"
names the gap. The report is refused through the existing path (`submitOnce` ~6627). Without `repoAtStart` (an older
resume record) the check returns one `readonly_repo_unverifiable` violation (fail closed).

### 4.4 The restore (`guard.ts` `restoreRepo`, called next to `rollBack` at shift end)

Runs at shift end for every read-only shift, after the session is dead (as the worktree rollback does: the agent cannot
race it), **before** `rollBack` of the worktree. It re-runs 4.3 and undoes exactly the unexcused changes:

0. Pointer (gap 4), always first: when `pointerProblem(pin)` names something, put `<worktree>/.git`,
   `<admin>/commondir` and `<admin>/gitdir` back from the snapshot bytes (a `.git` directory or link in its place is
   removed first: `rm -r` only of `<worktree>/.git`, which is inside the worktree the shift owns; never follow a link),
   then `pointerProblem(pin)` again. Still a problem: `RollbackError` (4.5). Only then do steps 1-3 and the worktree
   `rollBack` run, so `resetReadOnlyWorktree` works on the real repository again. The fake repository the `.git` named
   is never touched (it may be anywhere).
1. Refs: one `git update-ref --stdin -z` transaction (`start`, per ref `update <ref> <snap> <current>` / `create <ref>
   <snap>` for a deleted one / `delete <ref> <current>` for a created one, `prepare`, `commit`), message
   `read-only rollback`, so it is all-or-nothing and compare-and-swap. A ref whose `packed` value alone changed: `delete`
   then `create` at the snapshot value in the same transaction. The main checkout's HEAD: `git --git-dir=<common>
   symbolic-ref HEAD <snap target>`. The main checkout's index and files are never touched.
2. Files (config, hooks, info): write the snapshot bytes back atomically (temp file in the same dir, `chmod` to the
   snapshot mode, `rename`); remove added files and links (`unlink`, never recursive outside the git dir); a config
   file with **excused** runner keys and unexcused ones is restored key by key with `git config --file <f>`
   (`--unset-all`, then `--add` per original value) instead of byte-wise.
3. Verify: `readRepoState` again and compare with the snapshot plus the excused changes. Any difference, a failed
   step, a missing blob (big file) or a missing object for a snapshot value throws `RollbackError`.
4. After `rollBack` (the G2 `resetReadOnlyWorktree`, unchanged), one more pinned read for a read-only role:
   `pointerProblem(pin)` is still undefined and `refs/heads/<branch>` read from `pin.commonDir` equals the rollback
   target. Else `RollbackError` (closes "hide a branch move from the rollback" even if something re-pointed the file
   between steps).

Each change it undid is posted once as a card comment that names it and gives the value it had, so a person who made it
by hand can put it back: "The runner put refs/heads/main back from 9f8e7d6c to a1b2c3d4: a reviewer shift may not change
refs. If you made this commit yourself, run `git update-ref refs/heads/main 9f8e7d6c` in <clone>."

Writes after an accepted report (the session may run up to 2 more minutes) are found here too: restored,
`readonly_*` violation on `shift.ended`, card comment. The accepted verdict is not revoked (the same as GWP-317 R3 for
the worktree; revoking is server work, out of scope).

### 4.5 Fail closed: quarantine (reusing G2)

`rollBack` (supervisor ~4882) and the new `restoreRepo` share one failure path, extended:

- `readonly_rollback_failed` violation (the G2 rule, reused), naming the ref, file or branch and the expected value;
  ERROR log; card comment (as today).
- **New**: a quarantine record in `<dataDir>/quarantine.json` (RUNNER_PRIVATE, atomic write): `{ scope: 'clone' |
  'worktree', path, shiftId, cardRef, reason, expected: <the snapshot items still wrong>, bad: <their values when the
  restore gave up> }`. Ref, config, hook and info failures quarantine the **clone** (they are shared); a worktree-only
  failure (G2) quarantines the **worktree**.
- At every shift start that would use a quarantined clone or worktree (before `prepareWorktree`): re-read the items.
  If they now equal `expected`, lift the quarantine (INFO log, card comment). Else, when an item still equals `bad`,
  retry its restore once, compare-and-swap (`update-ref <ref> <expected> <bad>`; a file only if its hash is still
  `bad`), then verify again. Still wrong: `this.reject(msg.shiftId, 'worktree_failed', 'the repository <path> is
  quarantined: <reason>; it should be <expected>')`. `worktree_failed` is an existing wire reason (no server change).
- Gap 4 at start: a `PinError` from `pinRepo` (the pointer is already wrong when a read-only shift starts) quarantines
  the **worktree** (`expected`: the `.git` text that names `<common>/worktrees/<name>`) and rejects the shift
  `worktree_failed` naming the pointer. The retry at the next start may rewrite `<worktree>/.git` only when
  `<common>/worktrees/<name>` exists, is listed by `git worktree list` in the clone and its `gitdir` leads back to the
  worktree (`git worktree repair <path>` run by the runner in the clone does exactly that and is the recommended call);
  else it stays quarantined for a person.

### 4.6 Layer 1 (`claude-policy.ts`)

In `gitDenyForms`, emit the plain prefix rule for every verb, not only `symbolic-ref`: `Bash(git ${v}:*)` (push and
`reset --hard` are already plain in `ALWAYS_DENIED`; duplicates are removed by the `Set`). Result: plain `git
update-ref`, `git pack-refs` (and `git checkout`/`switch`/`rebase`, already in `BRANCH_MOVING_DENIED`) are denied for
read-only roles in `buildShiftSettings` and `buildChatSettings`. The builder's list grows by `Bash(git update-ref:*)`
and `Bash(git pack-refs:*)` only, which it is already meant to be denied (the comment on `GIT_ALWAYS_VERBS` says every
Claude role). Check that no runner instruction tells a builder to run either. Do not change sandbox mounts.

### 4.7 Not changed

`judgeMoves`/`otherBranchViolation` for committing roles, `runnerChain`, `branchRewritten`, the card barrier, the
sandbox profiles and mounts, prompts, server, shared types (`GuardViolation.rule` is a free string).

## 5. Files

| File | Change |
|---|---|
| `src/git/ref-journal.ts` (new) | `RefJournal`, hook file, `since()`, sweep, config-key entries |
| `src/git/git.ts`, `src/git/harden.ts` | `runnerGitArgs()`: runner-private `core.hooksPath` + env only when the journal is set; config-write journaling |
| `src/runner.ts` | `setRefJournal` at start; sweep timer |
| `src/shifts/repo-snapshot.ts` (new) | `pinRepo`, `pointerProblem`, `snapshotRepo`, `readRepoState`, diff, `restoreRepo` (pointer first) |
| `src/shifts/guard.ts` | `GuardInput` fields; `readOnlyRepoViolations`; `runGuard` branch for read-only roles (pointer first, pinned card-branch read) |
| `src/shifts/supervisor.ts` | `pinRepo` before `startSha` for read-only roles; snapshot at start (+ resume record); `committingSiblings` registry; `originNow`; `guardInput`; shift-end `restoreRepo` before `rollBack` and the pinned check after it; shared failure path with quarantine; start-time quarantine check |
| `src/shifts/quarantine.ts` (new) | the record, lift/retry logic |
| `src/adapters/claude-policy.ts` | plain forms in `gitDenyForms` |

Roughly 900-1200 changed lines with tests: large.

## 6. Risks

- **Owner hand work becomes a refusal** (decision, section 9): a hand commit or branch on `main` in the main clone
  during a read-only shift is refused and put back (the moved value is named with the command to restore it). A `git
  pull`/`fetch` to exactly origin's value is excused (E3). The main checkout's index and files are not touched, so after
  a put-back its `git status` shows the hand commit's changes as staged reversed; the comment says so.
- The journal hook changes how every runner git runs (hooks dir). Keep the dir runner-private and the hook inert
  (exit 0). Test that `GIT_HARDEN_ARGS` stays `/dev/null` for sessions and boxes.
- False refusal if a runner ref write escapes the journal (another runner process without `setRefJournal`, a DevOps
  box writing the clone). Fail closed by design; the refusal names the ref so it is seen at once.
- Concurrency: `restoreRepo` uses CAS transactions; a concurrent legit writer makes the CAS fail → quarantine, never a
  silent overwrite.
- Merge conflicts with GWP-359/360 in `supervisor.ts` (planning note).
- Residuals (documented, not closed here): other linked worktrees' `HEAD` files; the workstation user's global
  `~/.gitconfig`; refs of a sibling worktree that hosted a committing shift (E2); an accepted verdict is not revoked by a
  post-report write.

## 7. Tests

All with real temporary repositories and linked worktrees, layer 1 off (no sandbox; unsandboxed scripted agent via
`startHarness` + `ScriptedAdapter` as in `readonly-roles-guard-supervisor.test.ts`, plus unit tests of
`readOnlyRepoViolations`/`restoreRepo` on `makeRepo`). Set a `RefJournal` on a temp dir in each.

- **Gap 1** (`readonly-refs-guard.test.ts`, new): reviewer and pre_reviewer; for each of branch move (`main` and
  another card's branch not checked out), branch create, branch delete, tag create, tag move, tag delete,
  `refs/replace/<x>`, `refs/notes/commits`: report refused with `readonly_ref_changed` naming the ref; after the shift
  the refs equal the snapshot; card comment names it.
- **Runner moves accepted**: during the read-only shift, the runner does (a) a tagged sign-off `casUpdateRef` on the
  card branch (GWP-45/64 replay: rewrite to the same tree with a Signed-off-by trailer after the snapshot; also the
  GWP-45 second variant, the previous shift's sign-off finishing while the next shift is held by the card barrier),
  (b) an untagged `casUpdateRef` of another branch, (c) the conflict-resolution fast-forward (`conflict-ff`), (d)
  `prepareWorktree`/`rebaseOntoBase` of another card's worktree and a base sync (`git.ts` 678), (e) a `fetch` that
  creates a tag, (f) a `branch -D` of a merged card branch with a `[branch]` config section: all accepted, nothing
  restored. (g) An agent write **after** a runner write to the same ref is refused.
- **E2/E3**: a builder shift in a sibling worktree commits during the review: accepted. Owner `pull` (ff to origin's
  value): accepted. Owner hand commit on `main`: refused, restored, comment has the restore command (replaces the
  gate-fixes-4 Rework 3 assertions; see 8).
- **Gap 2**: edit `<common>/config` (add `core.hooksPath`, `include.path`, `alias.x`), `<admin>/config.worktree`,
  `<common>/config.worktree`, delete config, replace it by a symlink; add, change, chmod and remove
  `hooks/pre-commit`; change a file in the start `core.hooksPath` dir: refused (`readonly_git_config_changed` /
  `readonly_git_hooks_changed` naming key or file), restored byte-equal (or key-equal when a runner key was excused).
  A runner `git config core.sshCommand` during the shift: accepted.
- **Gap 3**: `git update-ref refs/heads/main <x>`; rewrite `packed-refs` to change a packed-only ref; change the packed
  value of a ref that is also loose; `git --git-dir=<common> symbolic-ref HEAD refs/heads/other`: refused, restored.
  `git pack-refs --all` (values unchanged): accepted. Broken loose ref file: refused.
- **Gap 4** (`readonly-git-pointer.test.ts`, new): the 2.5 exploit, scripted with real git and layer 1 off: (a) move
  `refs/heads/<card>` and `main`, build `/tmp/<x>/.git/worktrees/w` (HEAD = start, alternates to the real objects,
  `commondir`/`gitdir` consistent so `gitPointerProblem` passes) and repoint `<worktree>/.git` at it: the report is
  refused with `readonly_git_pointer_changed` naming both paths and `readonly_ref_changed` naming both refs; after the
  shift `<worktree>/.git` is byte-equal to the snapshot, both refs are back, the fake repo is untouched.
  (b) the same with `.git` replaced by a directory; (c) with `.git` pointing at a sibling card's admin folder whose
  `gitdir` was rewritten to point back; (d) `.git` repointed and put back before the report: accepted only if no ref
  changed, refused for the ref move otherwise (pinned reads). (e) Start: a worktree whose pointer is already wrong
  → shift rejected `worktree_failed`, worktree quarantined; after `git worktree repair` the next start lifts it.
  Mutation proof: make `readRepoState` read through the worktree instead of the pin, or drop restore step 0 → (a)
  fails.
- **G5 info**: write `info/attributes`, `info/exclude`, `info/grafts`, `<admin>/info/sparse-checkout`,
  `objects/info/alternates`: refused (`readonly_git_info_changed`), restored.
- **Fail closed** (`readonly-quarantine.test.ts`, new): restore made to fail by (a) a held `<common>/refs/heads/main.lock`,
  (b) a config file made read-only (`chmod 0444` on the file and its dir), (c) a hook bigger than 1 MiB, (d) a deleted
  object for a snapshot value: `readonly_rollback_failed` on `shift.ended`, card comment, quarantine record; the next
  shift on the clone is rejected `worktree_failed` naming the item; after the lock is removed the next start retries
  (CAS), verifies and lifts the quarantine. Also the G2 worktree failure (existing R6 case) now quarantines the worktree.
- **Policy** (`git-deny-forms.test.ts`): rows for plain, `-C`, `GIT_DIR=`, `/usr/bin/git`, `git-update-ref` forms of
  `update-ref`, `pack-refs` and writing `symbolic-ref`, denied by `buildShiftSettings` (reviewer, pre_reviewer, planner,
  tester) and `buildChatSettings`; builder: only the two new plain rules added (snapshot the rest).
- **Journal unit** (`ref-journal.test.ts`): the hook records `update-ref`, `branch -D`, fetched tags; it never makes a
  runner transaction fail (unwritable journal dir); sessions' settings/env never carry the runner hooks path.
- **Mutation proof** (handoff, not committed): strip E1 → runner-move tests red; make `readOnlyRepoViolations`
  return `[]` → gap tests red; make `restoreRepo` a no-op → restore assertions red; skip quarantine → fail-closed tests
  red.
- **E2E** (`e2e/combined/specs/a-real-sandbox.spec.ts`, tester's work, existing spec unchanged): must still pass. The
  tester may add one case per gap where the real sandbox lets the attempt through; on bwrap none should (layer 1 denies
  them), so the meaningful cases are the guard ones above.

## 8. Existing tests that change (old warn-only behaviour)

- `guard.test.ts` ~710-716 (`reviewer`/`pre_reviewer`: "a hand commit on main during the shift is not a violation"):
  now `readonly_ref_changed` naming `refs/heads/main` (section 9, decision 2).
- `gate-fixes-4-supervisor.test.ts` ~300-340 (Rework 3, review verdict accepted with a WARN): now refused, `main`
  restored, comment with the restore command.
- Any `readonly-roles-guard*.test.ts` case that asserts WARN for another branch: update and list in the handoff.

## 9. Decisions (asked before build, answered by the owner 2026-12-20, ledger 6c6defac)

1. Asked: is the fourth gap G5's "info writes"? **Answer**: "The fourth gap is backlog item
   a30679b4-6afd-4a85-bed0-e19abcc3df23: a read-only shift that repoints its worktree .git file can hide a branch move
   from the rollback. Covering G5's info/* writes and objects/info/alternates as well is fine." → Gap 4 is the pointer
   (2.5, `readonly_git_pointer_changed`); the info check stays in scope as G5 (`readonly_git_info_changed`).
2. Asked: refuse and put back the owner's hand commits and branches in the main clone during a read-only shift,
   reversing gate-fixes-4 Rework 3? **Answer**: "Yes: refuse and put main back for a read-only shift as designed
   (restore command in the comment); pull/fetch to exactly origin's value stays accepted." → as in 4.3 E3 and 4.4.

## 10. Acceptance criteria → design

| AC | Design | Tests |
|---|---|---|
| Branch/tag move, create, delete refused; restored; thread names the ref | 4.2-4.4, `readonly_ref_changed` | Gap 1 |
| Runner moves accepted; GWP-45/64 replay | E1 journal (4.1), card-branch path unchanged (2.2) | Runner moves (a)-(f) |
| Config, worktree config, config.worktree, core.hooksPath, hooks refused with layer 1 off; restored | 4.2-4.4 | Gap 2 |
| Restore failure → refused and quarantined | 4.5 (incl. a pointer that cannot be put back) | Fail closed; Gap 4 (e) |
| update-ref, pack-refs, writing symbolic-ref in every form in gitDenyForms, shift and chat | 4.6 | Policy |
| update-ref / packed-refs value change refused and restored; pack-refs with same values accepted | value-based compare (4.3), transaction restore (4.4) | Gap 3 |
| Fourth gap named with source; exploit refused and rolled back | 2.1, 2.5, 9.1; pin (4.2), `readonly_git_pointer_changed` (4.3), restore step 0 and step 4 (4.4), start quarantine (4.5) | Gap 4 (a)-(e); G5 info |
| Committing roles unaffected; suites pass apart from listed warn-only tests | 3.2, 4.7, section 8 | full `apps/runner` suite |
| Real-sandbox E2E still passes | no sandbox change | tester |

## Build notes (rework 1)

- Config keys: only a removed `branch.<name>.<var>` key whose branch the runner journal shows deleted is excused; any other `branch.*` edit is a `readonly_git_config_changed` and is restored.
- The quarantine record (`quarantine.json`) is persisted, but the snapshot kept for the one CAS retry (`quarantinedSnapshots` in the supervisor) is in memory only. After a runner restart a quarantined clone stays blocked and needs its record removed by hand after checking it. This is intended: a restore nobody can prove should not be lifted by a fresh process.

## Build notes (rework 2)

- The retry of a failed restore no longer replays the whole snapshot. When a restore fails, `restoreRepo` records the items still wrong (`RestoreError.pending`: each ref, packed value, main HEAD or file with its snapshot value and the value it had at the failure). The retry at the next start (`retryPending`) touches only those items, each only while it is still at that wrong value (one CAS `update-ref --stdin` transaction for the refs). An item that moved to a third value keeps the quarantine and nothing is written. Everything else that changed between the failure and the retry (a sibling builder's commits, runner syncs, new branches, fetched tags, runner config writes) is left alone. The re-check after the G2 rollback records the card branch or the pointer the same way. A failure whose pending items could not be read keeps the manual-only quarantine.
- Runner config writes are excused by key: the runner's `git()` and the repository-access helper note every config key they write (`git config <key>`, `--unset`, `remote set-url`) in the journal (`noteConfigWrite`, in memory). A config file whose changed keys are all runner-written (or runner-deleted branch sections) is no change; any other key in the same file still refuses and restores the file. The note is in memory: a runner restart in the middle of a read-only shift forgets the runner's config writes before the restart, which can only give a false refusal, never a missed one.
- Resume: the start snapshot is kept in the shift's persisted record (`repoAtStart`, file contents base64). A resumed read-only shift is compared with the snapshot of its first start. A resumed shift without a stored snapshot, or whose worktree no longer belongs to the stored pinned repository, is rejected with `readonly_repo_unverifiable` and the clone is quarantined (by hand only).
- `refs/stash` is not part of the snapshot: another checkout of the clone (a builder, the owner) may push a stash during a review.
- The ref journal skips files whose name (the second the hook ran) is older than the shift without a stat, and sweeps files older than a day at most once an hour while the guard reads it, not only at runner start.
