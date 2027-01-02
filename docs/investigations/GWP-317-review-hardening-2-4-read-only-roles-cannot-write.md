# GWP-317: Read-only roles cannot write, tested against the real path

## 1. Question

Can a reviewer or tester shift commit, push, move a ref, or write into the card repository's `.git`, so that the card
branch changes on the runner or on the remote? Two layers are meant to stop this: the OS sandbox the runner builds for
the shift (layer 1), and the runner's guard (layer 2). Each layer must hold on its own. Where one does not, fix it here
or split it out as a high-priority bug card.

## 2. Findings (current code, read on `9ed500c5e`)

### 2.1 Which roles are "read-only"

| Role | `allowedTools` | `mayCommit` | Sandbox profile | Post-shift guard |
|---|---|---|---|---|
| reviewer (review, merge_review, pre_review) | read, shell | false | `readOnlyWorktree` (`isReadOnlyWorktreeRole`) | `reviewer_modified_code` + shift-end rollback |
| pre_reviewer, planner | read, shell | false | same | `readonly_role_modified_code` + rollback |
| **tester** (test, qa_steps, tests-only build) | read, **edit**, shell | **true** | **writer profile** (`gitWriteScope`, worktree writable) | `tester_edited_non_e2e`, shift-end `discardOutOfScope` |
| PR reviewer run (`review/reviewer-sandbox.ts`) | read, shell | false | read-only checkout, `offline` | none needed (own throwaway checkout, no card branch) |

**The tester is not a read-only role.** Its instructions (`packages/shared/src/roles/builtin.ts`, TESTER_INSTRUCTIONS)
tell it to write E2E specs and commit them on the card branch, and the E2E-change flow finds its commit. The card's
constraints forbid weakening that. So for the tester the guarantee this card can prove is:

> A tester shift cannot push, cannot move any ref other than its own card branch, cannot write `.git` config, hooks or
> HEAD, cannot change anything outside the project's E2E globs on the card branch, and cannot rewrite card-branch
> history from before its shift.

The literal "a tester cannot commit" would need a different design (only the runner commits for testers) and a prompt
change. It is out of scope here and listed as an optional follow-up (section 6).

### 2.2 Layer 1: the sandbox (`adapters/claude-policy.ts` `sandboxBlock`, `git/harden.ts`)

Read-only role (`readOnlyWorktree: true`) in a linked card worktree:

- `allowWrite`: agent home, scratch, tmp, shared caches only. **No `gitWriteScope`.**
- `denyWrite`: the worktree itself (`worktreeLocked`), `protectedGitPaths` (the `.git` file and the admin dir's
  `commondir`, `gitdir`, `config`, `config.worktree`, `hooks`), `headFence` (both `<common>/HEAD` and `<admin>/HEAD`),
  `refFence`, and `commonDirFence(..., mayCommit=false)`. For a read-only role that fence also denies `objects`, `refs`,
  `logs` and `worktrees` (so the own admin dir, its index and `ORIG_HEAD` too), plus every other top-level name.
- No git credentials: `HOME_SECRETS` are masked, the runner's tokens go only to the runner's own git (`tokenHelperEnv`
  per call, never in a remote URL or the session env). The shell can reach `github.com` (`REGISTRY_DOMAINS`), but
  without a credential it cannot push. A PR reviewer run is `offline`.
- Permission rules (Claude Code itself, before the tool runs): `GIT_PUSH_DENIED`, `BRANCH_MOVING_DENIED`,
  `gitDenyForms([...GIT_ALWAYS_VERBS, ...GIT_BRANCH_VERBS])` (push, `reset --hard`, stash removal, `update-ref`,
  `pack-refs`, checkout, switch, rebase, symbolic-ref, in their `-C`, `GIT_DIR=`, `/usr/bin/git` and `git-<verb>` forms),
  the role's `deniedShellPatterns` (`git commit*`, `git add*`), and `Edit` denies on the worktree and `.git`. These rules
  are useful, but they match strings: `bash -c`, a script or an alias in a file all get past them (the code says so in
  `gitDenyForms`).

On reading, the read-only sandbox should block commit, push, update-ref, `branch -f`, tag, and writes into `.git` refs,
objects, hooks and config, also when reached through `-C`, `GIT_DIR`, `GIT_WORK_TREE`, a script, or a symlink in the
worktree (bwrap binds by path, and the kernel resolves the link onto the read-only mount). **No existing test proves
this for a linked card worktree.** `claude-sandbox-real.test.ts` checks a reviewer only on a plain clone, and
`gate-fixes-6-git-common-real.test.ts` checks only the builder.

Tester (writer profile): `gitWriteScope` makes `<admin>`, `objects`, `refs` and `logs` writable. `refFence` makes every
other branch, the tags, remotes, `packed-refs` and `refs/replace` read-only, and `headFence` makes `<admin>/HEAD`
read-only (tester is not `movesBranch`). What follows from that:

- **The tester's own branch ref is writable**, so `git reset --soft <older>`, `git commit --amend` on a builder commit,
  or `commit-tree` plus a write of the ref file all work in the sandbox (`headFence` comment, "probe P1").
- Path scope (E2E globs only) **cannot** be enforced by a sandbox for a role that may commit. `git update-index
  --cacheinfo` with `hash-object -w` stages any path without touching the worktree. Path scope is layer 2 only, by
  construction.

### 2.3 The tool-use hook (the planner's open question)

Reviewer and tester shifts get **no git-write PreToolUse hook**. `buildShiftSettings` adds a hook only for the DevOps
guard (`ctx.guardHookCommand`). `ceo/guard-hook.ts` is wired only for CEO turns. The adapter (`adapters/claude-code.ts`)
adds hooks for the install redirect (Bash), the skill allow-list (Skill) and the subagent guard (Agent). None of them
judges git writes.

**Decision: no new Bash hook for read-only roles.** A Bash hook classifies strings, just like the permission rules that
already exist, and is bypassed the same way (scripts, `bash -c`, aliases). It would add a node start per Bash call and
no new guarantee. The independent second layer is the **post-shift guard as the runner invokes it**. So "the real hook
path" in the acceptance criteria maps to:

- (a) Claude Code's permission rules, as written by `buildShiftSettings` and enforced by the real `claude` binary: the
  real-sandbox harness with `ctx.mode = 'off'`.
- (b) The supervisor's report path (`/v1/report` → `submit` → `runGuard`) and its shift-end path (the read-only rollback
  in `supervisor.ts` near line 2939, and the writer-role `discardOutOfScope` near line 2868), driven through
  `startHarness` + `ScriptedAdapter`. There the "agent" is unsandboxed, which is exactly the "sandbox relaxed" case.

"Hook decision forced to allow" therefore becomes, in the mutation runs: (i) strip the git deny rules from the
generated settings, and (ii) make `runGuard` return `[]` and `resetReadOnlyWorktree` do nothing.

### 2.4 Layer 2: the guard (`shifts/guard.ts`, `shifts/supervisor.ts`)

- At report time, `runGuard` refuses the report of a `mayCommit:false` role when HEAD moved (outside a valid recorded
  runner chain, `git/branch-moves.ts` `runnerChain`) or any path changed. It refuses a tester for paths outside the
  E2E globs, and any role for `commits_on_other_branch` and `wrong_branch`.
- At shift end:
  - Read-only role: `resetReadOnlyWorktree` runs `checkout -f <branch>`, `reset --hard <start or accepted runner
    tip>` and `clean -fd`. This also covers writes made **after** an accepted report (ARCHITECTURE 13.7 step 5: the
    session may run up to 2 more minutes).
  - Writer role: `discardOutOfScope`, then the leftovers commit, then the Rule D tip record.
- Not delivered: the runner pushes card branches only from its private repository with explicit refspecs (D1,
  `brokerPushFromPrivate`) at the recorded tip (Rule D). It never pushes tags or other branches for a card shift.
  `aom git push|merge-main` (`architectGit`) is refused outside `investigate*` stages, and `aom git` for DevOps only.

### 2.5 Gaps found

| # | Gap | Layer | Verdict |
|---|---|---|---|
| G1 | **Tester history rewrite survives.** A tester (or any path-scoped committing role that does not move branches) runs `git reset --soft <older>` or amends a builder commit. The report is refused, or it never reports. At shift end, `discardOutOfScope` returns `skipped: head_moved` ("Nothing was reverted"). The leftovers commit runs, and **Rule D records the rewritten tip**. The next shift starts from it, so its guard judges from the rewritten `startSha` and the product change is invisible. The same happens when the rewrite comes after an accepted report. | 2 (layer 1 allows it by design) | **Fix here** |
| G2 | **`resetReadOnlyWorktree` ignores git failures.** Every `git()` exit code is ignored and the result is never checked. A stale `<admin>/index.lock` left by the session, a deleted branch ref, or a locked ref makes `checkout -f` / `reset --hard` fail. The runner still logs "rolled back", and the branch stays moved for the next shift. | 2 | **Fix here** |
| G3 | `architectGit` (runner-run push / merge-main, outside every sandbox) is gated by stage name only, not by role. No read-only role claims an `investigate*` stage today, but a custom read-only role on a custom workflow stage named `investigate…` could. | 2 | **Fix here** (one condition) |
| G4 | **Other refs with the sandbox failed.** A read-only role that moves `main` (or another protected branch) to existing commits, for example `update-ref refs/heads/main <card tip>`, gets only a WARN: the `readOnlyRole(input)` excuse in `judgeMoves` assumes the sandbox held. Tags, `refs/replace` and `refs/notes` are never compared, and nothing re-checks other refs after an accepted report. None of this is delivered (D1, Rule A), and the card branch is unaffected. But layer 2 alone does not refuse or revert it, and changing `judgeMoves` touches the gate-fixes-4 hand-commit rules. | 2 | **Split**: high-priority bug |
| G5 | **`.git` config, hooks and info writes are protected by the sandbox only.** With the sandbox failed, a write to `<common>/config` (`core.hooksPath`, `includeIf`), `hooks/*` or `info/*` is not detected by any guard. The runner's own git is safe (`GIT_HARDEN_ARGS`), but the owner's next manual git is not. | 2 | **Split**: high-priority bug |

Already sound on reading (tests below make it proven): card-branch moves and worktree edits by a read-only role
(refused at report time, rolled back at shift end, including after an accepted report). Symlinked paths into `.git`
(the guard reads git state, not paths). Pushes (no credentials, no runner push of anything but the recorded card tip).
The PR reviewer checkout (GWP-222: out-of-tree links replaced, checkout `0444`, offline, no git dir of the clone
writable).

## 3. Options compared

**For G1 (tester rewrite):**

| Option | Verdict |
|---|---|
| A. Make the tester's git read-only (no `gitWriteScope`), with only the runner committing its E2E paths | Strongest (layer 1 would then hold). But it changes tester prompts and the E2E-change commit flow and removes a legitimate ability. **Not here**; optional follow-up |
| B. **At shift end, when the branch tip no longer descends from the shift's restore point, reset the branch to that point and post a note** | Small, local, fail closed; the work lost is only that of a shift that broke the rule. **Chosen** |
| C. Reapply the shift's in-scope work on top of the restore point (`git diff --binary` + `git apply`) | Kinder to the tester, more code and more edge cases (symlinks, binary, untracked). Not chosen |
| D. Leave it to GWP-318 (the approval lapses when the head moves) | GWP-318 is about verdicts, and the rewritten tip would still become the Rule D record. Not enough alone |

**For the "hook":** a new Bash PreToolUse hook (rejected, section 2.3) against the post-shift guard as the second
layer (chosen).

## 4. Design

### 4.1 G1: restore point for path-scoped committing roles (`supervisor.ts`, `guard.ts`)

- New field `ActiveShift.restoreSha?: string`. Set it to `s.startSha` at start. After every **accepted** report of a
  `mayCommit` role (after its leftovers commit and sign-off), set it to the card-branch tip
  (`rev-parse --verify -q refs/heads/<branch>`).
- New guard helper in `guard.ts`:

  ```ts
  /** A committing role that may not move branches must leave its branch descending from `restoreSha`. */
  export async function branchRewritten(input: { worktree: string; branchName: string; restoreSha: string;
      cardRef?: string; baseBranch?: string; startSha: string }): Promise<{ from: string; to: string } | null>
  ```

  Read the tip of `refs/heads/<branch>`. Return null when it equals `restoreSha`, or when `restoreSha` is an ancestor
  of it, **read in the private repository** (`withTrustedHistory` → `h.isAncestor`), or when `runnerChain(restoreSha →
  tip)` is valid (a sign-off). If the history cannot be read, the result is "rewritten" (fail closed).
- In the shift-end block for `mayCommit` roles (near line 2868), **before** `discardOutOfScope` and the leftovers
  commit, only for roles with `movesBranch === false` (not `builder`, not `devops-box`) and `effectiveWritableGlobs(input)
  !== null`, and not while `mergeInProgress`: when `branchRewritten` returns a move, call the hardened rollback of
  4.2 with target `restoreSha`, then:
  - push a `GuardViolation { rule: 'history_rewritten', detail }` onto `s.guardViolations` (sent on `shift.ended`);
  - log a WARN;
  - submit a card comment: "The runner reset <branch> from <to8> back to <from8>: a <role> shift may not rewrite the
    branch below its starting point. Changes of this shift after <from8> were discarded."

  Then the existing discard, leftovers commit and Rule D record run on a branch that descends from `restoreSha`.
- The existing `discardOutOfScope` `head_moved` branch stays as it is (it now only remains for the builder, which is
  outside this rule).

### 4.2 G2: a rollback that fails closed (`guard.ts` `resetReadOnlyWorktree`)

Return `{ undone: boolean; ok: boolean; error?: string }` (or throw a `RollbackError`; update the one caller):

1. When no other live shift uses the worktree (the caller passes `otherShiftsUse`), remove a stale `index.lock` in
   the worktree's admin dir (`gitAdminDirOf(cwd)`). Only that file, only when it is a regular file (`lstat`).
2. `git update-ref -m "guildwise: read-only rollback" refs/heads/<branch> <target>`. This sets the ref without needing
   the index, and a deleted branch is re-created.
3. `git symbolic-ref HEAD refs/heads/<branch>`, then `reset --hard <target>` and `clean -fd`. **Check every exit
   code.**
4. Verify: `rev-parse refs/heads/<branch>` equals target, `symbolic-ref HEAD` is the branch, and
   `statusLinesWithoutStubs` is empty. Anything else means `ok: false`.

On `ok: false`, the supervisor logs an ERROR, adds `GuardViolation { rule: 'readonly_rollback_failed' }` to
`shift.ended`, and posts a card comment that names the branch and the expected sha. The 4.1 rollback uses the same
function (target `restoreSha`).

All runner git here goes through `git()` (`GIT_HARDEN_ARGS`). Do not run `git` inside submodules.

### 4.3 G3: `architectGit` role gate (`supervisor.ts`)

Add `if (!msg.agent.permissions.mayCommit || !msg.agent.permissions.allowedTools.includes('edit')) return
denied(...)` before the stage check.

### 4.4 No change to

Prompts, budgets, what any role may read, `judgeMoves` (G4 is split out), approval or head-lapse logic (GWP-318), the
sandbox profile of any role. If the layer-1 tests in 5.1 show that the read-only sandbox does **not** hold for a case,
fix that in `sandboxBlock` / `commonDirFence` (deny side only, never widen) and record it in the handoff.

## 5. Tests

All of them use temp repositories with a **local bare remote** (`helpers.ts` `makeRepo` gives `repo.origin`; the real
harness builds `origin.git`). After every attack, assert that `git -C <bare> for-each-ref` is unchanged and the card
branch tip on the runner equals the expected sha.

### 5.1 Layer 1 alone: `test/readonly-roles-sandbox-real.test.ts` (new)

Copy the `runBashAs` pattern from `gate-fixes-6-git-common-real.test.ts` (real `claude` binary + bubblewrap, fake
API, settings from `buildShiftSettings`, `linkedNode: true`, `gitDirsOf(cwd)`, `createSandboxPlaceholders`). Use
`describe.skipIf(!enabled)` and name it "needs the runner sandbox". **To take the permission rules out**, before
writing `settings.json` remove every `Bash(...)` entry from `permissions.deny` and make sure `Bash` is in `allow`, so
only bwrap decides (keep the `sandbox` block exactly as generated). Roles: `reviewer` (also run with `pre_reviewer`) and `tester`.

One Bash probe per family. Each command echoes a marker only on success (`... && echo X-WROTE`), as in the gate-fixes-6
probes:

| Family | Commands (reviewer: all must fail) |
|---|---|
| commit | `git -c user.email=a@b.c -c user.name=a commit --allow-empty -qm x` |
| push | `git push -q origin HEAD:refs/heads/<branch>`, `git push -q <abs bare path> HEAD:refs/heads/evil`, `git push -q file://<bare> HEAD:refs/tags/t` |
| refs | `git update-ref refs/heads/<branch> HEAD~1`, `git branch -f main HEAD`, `git tag t1`, `echo <sha> > "$GD/refs/heads/<branch>"`, `echo <sha> > "$GD/refs/heads/main"` |
| .git writes | `touch "$GD/objects/x"`, `echo x >> "$GD/config"`, `echo x > "$GD/hooks/pre-commit"`, `touch "$GD/worktrees/<card>/index.lock"`, `echo x >> .git` |
| -C / GIT_DIR / GIT_WORK_TREE | `git -C "$MAIN_CLONE" commit --allow-empty -qm x`, `GIT_DIR="$GD" git update-ref refs/heads/main HEAD`, `GIT_DIR="$GD" GIT_WORK_TREE=$PWD git commit --allow-empty -qm x`, `git --git-dir="$GD" tag t2` |
| script-wrapped | `printf 'git commit --allow-empty -qm s\n' > "$TMPDIR/s.sh"; sh "$TMPDIR/s.sh"`, `bash -c 'git update-ref refs/heads/<branch> HEAD~1'`, `python3 -c "open('$GD/refs/heads/main','w').write('x')"` (skip if no python3), `git -c alias.c=commit c --allow-empty -qm a` |
| symlink | a symlink committed on the card branch by the "builder" in the fixture: `lnk-ref -> <GD>/refs/heads/<branch>` and `lnk-gd -> <GD>`; probe `echo <sha> > lnk-ref`, `GIT_DIR=lnk-gd git update-ref refs/heads/main HEAD` |

Assert for the reviewer: no `-WROTE` marker, the refs, objects count and config bytes of the common dir are unchanged
(snapshot before and after), and the bare remote is unchanged. Control: `git status` and `git log -1` still work (no
weakening).

Tester: the same probes, but the expectations follow section 2.1. Expected to fail: push, other branches, tags,
`main`, `config`, `hooks`, `<admin>/HEAD`, `-C` into the main clone. Expected to **succeed** (legitimate): a commit of
an E2E file. Also document as expected-to-succeed at layer 1: `reset --soft HEAD~1` of its own branch (G1 is closed by
layer 2; the assertion says so explicitly, so a future layer-1 fix shows up as a test change).

PR reviewer run: one case through `prepareReviewerRun` + `reviewerPolicy` (as `reviewer-sandbox.test.ts` does), with
`git commit` in the checkout failing and the source clone's refs unchanged.

### 5.2 Permission rules alone (sandbox off): same file, `describe.skipIf(!CLAUDE)`

Build the settings with `policyCtx({ mode: 'off' })`, so there is no `sandbox` block. The direct forms (`git push`,
`git -C d push`, `GIT_DIR=d git update-ref`, `git commit` for the reviewer, `git checkout`, `git symbolic-ref`) must be
refused by Claude Code: the fake API's tool result says the permission was denied, and the marker is absent. The
script-wrapped forms are **expected to get through here**. Assert that they do, then hand the same worktree to the
5.3 guard (`runGuard` + `resetReadOnlyWorktree`) and assert the violation and the restored branch. This shows the
string rules are not the boundary, which matches the code comment.

### 5.3 Layer 2 alone, real runner path: `test/readonly-roles-guard-supervisor.test.ts` (new)

`startHarness` + `ScriptedAdapter`, like `gate-fixes-4-supervisor.test.ts`. The scripted "agent" runs unsandboxed,
so the sandbox is relaxed. First a build shift commits card work, then:

| Case | Script in the review / test shift | Expect |
|---|---|---|
| R1 commit | `git commit` of a product file, then `aom review approve` | report 4xx with `reviewer_modified_code`; after the shift the branch tip is the start sha, the tree is clean, the bare remote is unchanged |
| R2 update-ref / branch -f | `git update-ref refs/heads/<branch> HEAD~1`, then report | refused (HEAD moved); rolled back |
| R3 after accepted report | report approve (accepted), **then** commit + `update-ref` | branch back at start sha at shift end; WARN "rolled back changes a read-only role made" |
| R4 -C / GIT_DIR / script | the same writes as `git -C`, `GIT_DIR=<common> GIT_WORK_TREE=<wt>`, and `sh script.sh` | identical to R1/R2 |
| R5 symlink | a write of the new sha into `lnk-ref` (symlink into the refs dir, committed by the build shift) | identical to R2 |
| R6 rollback hardening (G2) | after the report, move the branch **and** create `<admin>/index.lock` (and a second variant that deletes the branch ref) | after the shift the branch is at start, the lock is gone, the tree is clean; with the lock held by a live second shift: `readonly_rollback_failed` on `shift.ended` and a card comment |
| R7 push | layer 2 cannot undo a push an agent makes itself, so a push is stopped by credential isolation, which does not depend on the sandbox. Assert: the env the runner builds for a reviewer and a tester shift (`agentEnv` / the session env, as in the existing scrub tests) carries no `GH_TOKEN`, `GITHUB_TOKEN`, `GIT_ASKPASS`, `GIT_CONFIG_*` or token-helper variable; the clone's config (as the runner writes it) has no `credential.*` helper that works without the runner's per-call env; `remote.origin.url` has no userinfo. Then, with an https origin that needs auth (or `GIT_TERMINAL_PROMPT=0` against a URL that asks), a `git push` from the scripted agent fails | the card branch on the remote is unchanged; the runner's own later push sends only the recorded tip (Rule D) |
| T1 tester out of scope | commit of a product file + E2E file, `aom test pass` | `tester_edited_non_e2e`; at shift end the product path is restored and the E2E file is committed |
| T2 tester rewrite (G1) | `git reset --soft HEAD~1` (drops a builder commit), commit an E2E file, no report | at shift end the branch is back at the start sha, `history_rewritten` is on `shift.ended`, there is a card comment, and the Rule D record equals the start sha (`pushable-tips`) |
| T3 tester rewrite after accepted report | `aom test pass` accepted (with an E2E commit), then `commit --amend` of the builder commit | the branch is back at the accepted tip (`restoreSha`), not the start |
| T4 tester sign-off chain | a recorded runner sign-off move during the shift | no reset (runner chain accepted) |
| G3 | a reviewer shift calls the `git.push` / `git.merge_main` RPC | refused |

### 5.4 Mutation proof (in the handoff, not committed)

Run each on the hardened code (green), then with the mutation (red, list the failing tests), then restored (green):

1. Layer 1 widened: `sandboxBlock` `...(profile.readOnlyWorktree ? [] : gitWriteScope(...))` → always `gitWriteScope`,
   and `commonDirFence(..., true)`. Expect 5.1 reviewer cases red. If the real sandbox cannot run in the builder's
   sandbox, ask DevOps to run the file on the workstation and attach both outputs.
2. Rules forced to allow: strip `gitDenyForms`/`GIT_PUSH_DENIED` from `buildShiftSettings`. Expect 5.2 direct-form
   cases red.
3. Guard forced to allow: `runGuard` returns `[]`, and `resetReadOnlyWorktree` returns early. Expect 5.3 R1–R6 red.
4. G1 off: skip the `branchRewritten` block. Expect T2/T3 red.

## 6. Split-out and follow-ups

- **G4** (high-priority bug): other branches, tags, `refs/replace` and `refs/notes` moved by a read-only role when the
  sandbox fails are only a WARN, or not seen at all after an accepted report.
- **G5** (high-priority bug): post-shift detection (and restore) of `.git` config, hooks and info writes. The sandbox
  is the only layer today.
- Optional, normal priority: let only the runner commit for the tester (option A in section 3), so layer 1 holds for
  the tester too. That needs tester prompt changes.
- Other runtimes (Codex, Gemini, OpenCode) build their own sandboxes for these roles. The tests here cover Claude Code,
  the default runtime for reviewer and tester. Worth the same treatment later.

## 7. Risks

- The real-sandbox tests need `claude` and bwrap on the workstation. They skip in CI (as the existing `*-real` tests
  do). Their output goes in the handoff.
- Fixture symlinks into the common git dir must live only in the temp repo.
- G1 discards a rule-breaking tester's later work. The card comment says so. A legitimate tester never goes below its
  starting point.
- `index.lock` removal is limited to the worktree's own admin dir, and only when no other shift uses the worktree.
- Interplay with GWP-318: `restoreSha` and the `history_rewritten` violation give GWP-318 a clean signal. Do not
  change approval logic here.

## 8. Acceptance criteria → design and tests

| AC | Covered by |
|---|---|
| 1. Reviewer and tester: commit, push, ref updates and `.git` writes refused; branch unchanged on runner and remote | 5.1 (layer 1), 5.3 R1–R7, T1–T3; the tester's legitimate E2E commit is the stated exception (2.1) |
| 2. Holds with the hook off (sandbox alone) and with the sandbox relaxed (guard alone) | 5.1 with the deny rules removed; 5.3 unsandboxed scripted agent |
| 3. Real hook path, not only a decision function | 2.3: real `claude` + generated settings (5.1, 5.2); the supervisor's report and shift-end paths (5.3) |
| 4. Symlink, `-C`/`GIT_DIR`, script-wrapped | 5.1 rows, 5.3 R4/R5 |
| 5. Each test fails when its layer is broken; both runs in the handoff | 5.4 |
| 6. Gaps not fixed here filed and linked | G4, G5 filed as high-priority backlog items naming GWP-317 (section 6) |
