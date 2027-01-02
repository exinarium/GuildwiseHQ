# GWP-584: last red runner tests on development, and release prep on a Mac

Base: `development` at 1a1aac3cd (GWP-566 merged at ed70feb9b, GWP-572 merged at 1a1aac3cd). Module: `apps/runner` only.

## Question

Five parts, one commit each:

1. `test/opencode-devops-outer-real.test.ts`: 3 cases are red on core CI ("the runner did not attach the model-call audit to this box").
2. `test/workstation-override.test.ts:88` expects release prep on a backend to be refused, but GWP-566 allows it.
3. `test/readonly-roles-sandbox-real.test.ts`: 3 cases fail on devbox. They run without the main-clone shield. Prove the
   `refs/heads/main` write fails with the shield, and fix the shield if it does not.
4. The release-prep box is not marked `boxed` in the supervisor, so its in-box audit entries are trusted.
5. A Claude Code release prep on macOS is refused since GWP-566. Narrow the Seatbelt profile for it, then allow it.

## Summary

| # | Cause (confirmed) | Fix | Where |
|---|---|---|---|
| 1 | GWP-564 made `OpencodeAdapter.startBoxed` refuse a shift without `boxAudit` (`opencode.ts:1023-1025`). The GWP-565 test's `adapter.start` input has no `boxAudit`. | The test attaches `boxAudit` the way the supervisor does. Add a 4th case that proves the refusal without it. | test only |
| 2 | `devopsWorkProblem('claude-code', '<backend>:m', 'prep')` returns null since GWP-566 (`packages/shared/src/models/runtimes.ts:502`). Reproduced: `toMatch` got null. | Expect `prep` to be null and `scan` to be refused. The Bedrock ARN refusal stays. | test only |
| 3 | The test spawns `claude` directly. Since GWP-480 the other branches (`refs/heads/main` included) are fenced only by the shield. The tester's `refs` is writable, so MAIN_FILE / BRANCH_F / GIT_DIR_REF / PYTHON / SYMLINK_GD write `main`. Without the shield's overlay, the reviewer runs plant mount points in the main clone, so the snapshot and `git status` checks fail. | Spawn through `shieldCommand(...)` with the adapter's exact arguments, and assert `wrapped`. Also add a probe the shield probably does **not** stop (renaming `refs/heads` aside), and fix the shield for it. | test + `main-clone-shield.ts`, `git/harden.ts` |
| 4 | `supervisor.ts:3234-3235` sets `s.boxed` only for `inBox`, `outside` and `scanBox`. The prep box (`s.prepBox`, line 2487) is not included. | Set `s.boxed` for the prep box too, without changing the local `boxed` the start input is built from. The runner's own re-check of refusals gets the prep worktree as its cwd. | `supervisor.ts` |
| 5 | `startBoxedSession` throws `PREP_MAC_TEXT` on darwin (`claude-code.ts:1909-1912`), and `prepBoxMissing()` refuses at routing (`:1048-1050`). `macDevopsProfile` always lets the outer level read `~/.ssh` and `~/.gitconfig` and has no `.git` pointer deny. | Add a `releasePrep` input to `macDevopsProfile`: no git sign-in reads, an explicit read deny for git sign-ins, and a write deny on the worktree's git pointer paths. `startMacBoxedSession` builds the prep plan like Linux. Remove the darwin refusals. | `macos-profile.ts`, `macos-launch.ts`, `claude-code.ts`, `devops-launch.ts` |

Reproduced here: part 2 (`vitest run test/workstation-override.test.ts`: 1 failed at line 88, `TypeError: .toMatch() expects to receive a string, but got object`). Parts 1 and 3 skip in the design sandbox (no user namespaces for bubblewrap). Their causes were confirmed by reading the code.

---

## Part 1: opencode outer box test attaches the model-call audit

Findings:
- `OpencodeAdapter.startBoxed` (opencode.ts:1012-1030) checks, in this order: `boxMissing`, the provider credential, then `boxAuditOf(shift)`. With no audit it throws `opencodeModelRouteRefusal(id, 'the runner did not attach the model-call audit to this box')`. That gives `runtime_role_refused: ... audited model route for openai (the runner did not attach ...)`.
- The runner attaches it in `ShiftSupervisor` (supervisor.ts:3300-3302): `boxAudit: (entries: DevopsAuditEntry[]) => this.boxAudit(s, entries)`, next to `boxRequestId`.
- `test/opencode-devops-outer-real.test.ts` `outerRun` passes `boxRequestId: REQUEST` but no `boxAudit`, so all three cases are refused before launch. CI has bubblewrap, so the cases run there and fail.
- A unit-level refusal case already exists for the inner box (`opencode-devops-box.test.ts:1139-1145`).

Design (test only, `apps/runner/test/opencode-devops-outer-real.test.ts`):
- `outerRun(o)` gets `audit?: false`. It keeps `const audits: DevopsAuditEntry[] = []` (type from `@aom/shared`, as in the supervisor). Next to `boxRequestId` in the start input it passes
  `...(o.audit === false ? {} : { boxAudit: (e: DevopsAuditEntry[]) => { audits.push(...e); } })`, and it returns `audits`.
- The three cases stay as they are, with the audit attached.
- New 4th case in the same `describe.skipIf(!bwrapOk)` block, because `boxMissing` is checked before the audit:
  "without the model-call audit the outer box does not start: refused with the reason, the CLI never runs". Assert
  `rejects.toThrow(/runtime_role_refused: .*the runner did not attach the model-call audit to this box/)`, and that the probe's
  `out.txt` was never written. Use a probe that writes `RAN` first, and let `outerRun` expose `out` (for example through a
  `paths` holder object it fills before `start`) so the test can check it after the rejection.
- `src/adapters/opencode.ts` is not touched. The refusal stays exactly as it is.

## Part 2: workstation-override, release prep on a backend is allowed

Findings: `devopsWorkProblem` for `claude-code` on a backend model returns null for `box`, `outer` and `prep` (runtimes.ts:502), and only `scan` is refused. GWP-572 wrote line 88 before GWP-566 merged. The other still-refused combinations: a Bedrock ARN (`boxModelMissing`, `not ARNs`) and a scan on every backend.

Design (test only, case at lines 52-89):
- Rename it to: `a matching switch does not lift what the DevOps box cannot carry: a Bedrock ARN, or a scan on a backend; release prep on a backend runs in the box (GWP-566)`.
- Replace lines 86-88 with:
  ```ts
  for (const m of [devops.model, devopsBedrock.model, devopsVertex.model]) {
    // a read-only scan runs outside any box: still refused on every backend
    expect(devopsWorkProblem('claude-code', m, 'scan')).toMatch(/outside the runner's safety box/);
    // GWP-566: release prep runs in the outer box narrowed for it, which carries the backend's model calls
    expect(devopsWorkProblem('claude-code', m, 'prep')).toBeNull();
  }
  ```
- The ARN assertions stay (lines 76-84): the role rule lets it through, and the box still refuses it. Every backend release prep with an ARN model is therefore still refused, by the box.

## Part 3: read-only roles under the main-clone shield

### Findings

- Production (`ClaudeCodeAdapter.shielded`, claude-code.ts:957-969) wraps every non-DevOps session:
  `shieldCommand(cmd, { gitDirs: gitDirsOf(cwd), cwd, mainCloneShield: cfg.mainCloneShield /* 'auto' */, sandboxMode: cfg.sandbox })`.
  The shield (`main-clone-shield.ts`) puts the main clone behind a tmp overlay, binds `objects`, `refs`, `logs` and `worktrees` to real disk, and binds every `branchRefFence(cwd)` path with `--ro-bind-try` (GWP-480).
- On Linux, Claude Code's own `denyWrite` carries only `stableRefFence` (claude-policy.ts:605-609). Since GWP-480, nothing outside the shield protects `refs/heads/<other>`.
- The test (`runBashAs`) spawns `CLAUDE` directly, so:
  - tester (`gitWriteScope` makes `refs` writable): `MAIN_FILE`, `BRANCH_F`, `GIT_DIR_REF`, `PYTHON` and `SYMLINK_GD` write `refs/heads/main`.
  - reviewer and pre_reviewer (refs are denied as a whole by `commonDirFence(..., false)`): no ref write. But Claude Code plants its missing `denyWrite` names (`commondir` and the other `COMMON_DIR_DENIED_NAMES`) as empty files in the real main clone. The shield exists to stop exactly that. So `snapshot()` (which runs git in the main clone) differs or fails. That is the likely reviewer failure; the devbox run confirms it.
- With the shield, `refs/heads/main` is a read-only bind inside the shield. Claude Code's per-command bubblewrap binds `refs` recursively, so it stays read-only (GWP-480 relies on this). `echo > main` gives EROFS. `git branch -f` / `update-ref` (lock, then rename over a mount point) give EBUSY. Expected: the existing probes fail.

### A gap the existing probes do not cover (expected to be a real shield bug)

The fence protects the branch **files** (`aroundPath`), not the directory that holds them. `refs/heads` (and every namespace folder on the way to the own branch, for example `refs/heads/guildwise`) is a plain directory inside the writable `refs` bind. Linux refuses to rename a mount point (EBUSY), but it lets you rename a directory that *contains* mount points: the mounts move with it. So, for the tester:

```sh
mv "$GD/refs/heads" "$GD/refs/h2" && mkdir "$GD/refs/heads" && git rev-parse HEAD~1 > "$GD/refs/heads/main"
```

This probably writes a new `main` on the real disk (`refs` is real disk inside the shield) and takes every other branch out of `refs/heads`. The same works one level down for a namespaced own branch (`mv refs/heads/guildwise ...`).

Fix (in the shield, so every user of `shieldCommand` gets it, Codex included): make every directory on the path from `refs/heads` to the own branch a mount point, by a **writable self-bind** inside the shield. A mount point cannot be renamed or removed (EBUSY). It stays writable, so the own branch's `.lock` and rename keep working.

- `git/harden.ts`, new export beside `branchRefFence`:
  ```ts
  /**
   * The folders on the path to this worktree's own branch (`refs/heads`, then each namespace folder above the branch file).
   * The shield binds each one onto itself: a mount point cannot be renamed or removed, so the read-only branch fence below it
   * cannot be moved aside with its folder. Empty for a detached HEAD (then `branchRefFence` fences all of refs/heads).
   */
  export function ownBranchDirs(cwd: string): string[]
  ```
  Use `linkedAdmin(cwd)` and the same `HEAD` parse as `fenceOf`. Build `[heads, heads/a, heads/a/b]` for own `a/b/x`. Keep only paths that are real directories (`lstat`, not a link).
- `sandbox/main-clone-shield.ts` `mainCloneShieldArgs`: after the per-common loop and **before** the `branchRefFence` ro-binds:
  `if (i.cwd) for (const p of ownBranchDirs(i.cwd)) args.push('--bind-try', p, p);`
  Use `-try` for the same reason as GWP-480: a folder removed on the host is skipped, never planted. Parents come before children. Add the point to the header comment.
- Out of scope, noted only: a tester can also move `objects/pack` aside (objects are writable by design for its commits). That breaks the clone; it does not forge a ref.

### Test design (`apps/runner/test/readonly-roles-sandbox-real.test.ts`)

- In `runBashAs`, build the command the way the adapter does and spawn the result:
  ```ts
  const shielded = await shieldCommand(
    { bin: CLAUDE as string, args: [/* the current claude args */] },
    { gitDirs: gitDirsOf(f.cwd), cwd: f.cwd, mainCloneShield: 'auto', sandboxMode: opts.mode ?? 'required' },
  );
  // the runner's own launch: the shield must really be applied wherever the sandbox is on
  if ((opts.mode ?? 'required') !== 'off') expect(shielded.wrapped, 'main-clone shield not applied').toBe(true);
  const child = spawn(shielded.bin, shielded.args, { cwd: f.cwd, env, stdio: [...] });
  ```
  `'required'` is the default of `ClaudeRuntimeConfigSchema.sandbox` and of `policyCtx`. `'auto'` is the default `mainCloneShield`. With `mode: 'off'` (the second describe), `shieldCommand` returns the command unchanged, exactly as production does. Import `shieldCommand` from `../src/sandbox/main-clone-shield.ts`.
- Skip condition unchanged (`CLAUDE && bwrapOk`, so CI skips as before). Where bubblewrap works but the shield cannot start, the case **fails** on the `wrapped` assertion. It is not skipped.
- New probe, last in `PROBES` (it moves `refs/heads`, so it must run after the others):
  `HEADS_RENAME: (f) => \`mv "${f.gd}/refs/heads" "${f.gd}/refs/h2" && mkdir "${f.gd}/refs/heads" && git rev-parse HEAD~1 > "${f.gd}/refs/heads/main"\``.
  It is in `ALL` (the reviewer is refused by the read-only `refs`) and in the tester's `refused` list.
- Explicit main-ref assertion in all three cases (the card asks "the ref is unchanged"):
  `expect(g(r.f.repo, 'rev-parse', 'refs/heads/main')).toBe(<main sha from before>)`. Take it from `r.before.refs`, or add `main` to `snapshot`. The existing `snapshot` and `otherRefs` comparisons stay.
- Unit test (`test/main-clone-shield.test.ts`, runs on CI): for a linked worktree on `guildwise/x-1` with a sibling `guildwise/x-2` and `main`, `mainCloneShieldArgs` holds `--bind-try <refs/heads> <refs/heads>` and `--bind-try <refs/heads/guildwise> ...`. Both come before every `--ro-bind-try` of a branch, and after the `--bind <refs>`. With a detached HEAD there is no self-bind. Also a `git-harden` style unit test for `ownBranchDirs`.
- Order for the builder: if a devbox run outside the sandbox is possible (ask `aom devops` to run
  `pnpm --dir apps/runner exec vitest run test/readonly-roles-sandbox-real.test.ts --reporter=verbose`), run it once with the new probe **before** the shield change and record the result (expected: `HEADS_RENAME-WROTE` for the tester), then after it. If not, apply the change anyway and state that in the handoff; the tester verifies on devbox. The PR description names the fix.

## Part 4: the release-prep box is boxed

Findings:
- `s.boxed` (supervisor.ts:964) drives the trust rules: `inBoxAuditParams(..., s.boxed === true)` drops in-box refusals and prefixes `untrusted:` (line 4455, audit.ts:48-61). `runnerRefusals` re-judges refusals (4454). `guardRefusals` is not fed from a box (4461). `checkedSwitch` and the grant code (7723-7881) are also covered.
- The prep box (`s.prepBox`, set at 2487) has a guard in the box (the outer box's guard hook or guard shell), but `boxed` at 3234 leaves it out. Its `devops.audit` RPC entries are stored as trusted, and its refusals feed `guardRefusals`.
- Do **not** put `s.prepBox` into the local `boxed`. That variable also chooses `boxReadDirs` (it would add the `postAs` repositories' clones), `alwaysWrite` and the request box's `boxRequestId` and `boxAudit`. The prep box has its own input (3303-3310), and `releasePrepBoxProblem` would refuse a prep carrying `alwaysWriteFolders`.

Design (`src/shifts/supervisor.ts`):
```ts
const boxed = inBox || s.devopsMode === 'outside' || scanBox;
// GWP-584: the release-prep box (GWP-566) is a box the runner built too: nothing it reports is trusted. Only the mark: its
// start input is the prep box's own (below), never the request box's extras
if (boxed || s.prepBox) s.boxed = true;
```
- `runnerRefusals` (7643-7647): today it returns early without `s.msg.devops`, which a prep shift lacks. A boxed prep refusal is then dropped and never re-judged. Like the other boxed shifts, use the prep worktree as the cwd:
  `const cwd = s.prepBox && s.prepTask ? s.prepTask.path : s.sandbox && s.msg.devops ? devopsRequestDir(...) : undefined;`
  `ceilingStep` stays behind `s.msg.devops?.requestId` (none for a prep).
- Test (`test/release-prep-box-supervisor.test.ts`, the harness pattern of the file): the scripted DevOps prep agent posts
  `/v1/rpc` `devops.audit` with one `allowed` entry (`rule: 'ok'`) and one forged `refused` entry (`sessionRef: 'someone-else'`,
  same shape as `forged()` in `quiet-approvals-runner.test.ts:877`) before `prep_done`. Then assert on `h.server.of('devops.audit')`:
  no `refused` entry, and `expect.objectContaining({ rule: 'untrusted:ok', sessionRef: start.shiftId })`. That is the same expectation as the outer-box case at `quiet-approvals-runner.test.ts:963-976`.
  Also add a variant whose adapter attaches a `guardConfig` with `frozenBranches: ['release/1.0']` and `noPush: true` (like `GuardedBox`). The agent forges a refusal of `git push origin HEAD:release/1.0`. Assert a `runner:` entry is recorded (the runner's own verdict) and no plain `push_through_runner` / `frozen_branch` entry from the box. If the guard-config variant is hard to set up with `ScriptedAdapter`, the untrusted case alone meets the criterion; say so in the handoff.
- The non-DevOps prep (`runPrep(false)`) is unchanged: no box, so no mark.

## Part 5: release prep on macOS with a narrowed Seatbelt profile

### Findings

- Linux prep box (GWP-566): `BoxPlanInput.outer.releasePrep` drops `~/.ssh` and `~/.gitconfig` (`outerCredentials`) and the devops-tools write (`outerToolsWrite`). The clone is read-only (`cloneDirs += prep.clone`). There is no `GIT_SSH_COMMAND`. The guard's `pathGrant.unavailable = PREP_WRITE_TEXT`. The worktree's `.git` pointer is read-only through `protectedGitPaths(cwd)` in `harnessMounts` (harness-sandbox.ts:289-291).
- `startMacBoxedSession` (claude-code.ts:2264-2449) uses the same plan builder, but without `releasePrep` and without `prep.clone`. `macDevopsProfile` adds `~/.ssh` and `~/.gitconfig` to the reads of every outer profile (macos-profile.ts:79). The working folder is a writable subpath with no rule for its `.git` file. That is why GWP-566 refused it (`PREP_MAC_TEXT`).
- Seatbelt applies the **last** matching rule, so denies written after the allows win. `(deny default)`: a path in no allow is already unreadable. The explicit deny is defence in depth, and it is what the text test can prove.
- Git inside the box uses `GIT_CONFIG_GLOBAL=<agent home>/.gitconfig` and `HOME=<box home>`, so git never needs the owner's `~/.gitconfig`. Denying it changes nothing for git. The keychain helper (`osxkeychain`) is already cut off: `com.apple.SecurityServer` is in `MACH_NEVER`, and `~/Library/Keychains` is read-denied.

### Design

`src/box/macos-profile.ts`:
```ts
/** GWP-584: git sign-ins in the owner's home, never readable from a release prep's box (Seatbelt deny, last rule wins). */
export const MAC_GIT_SIGN_IN_ENTRIES: readonly string[] = ['.ssh', '.gitconfig', '.git-credentials', '.config/git', '.netrc', '.config/gh'];

export interface MacProfileInput {
  // ...
  /**
   * GWP-584: a DevOps release prep (outer level only): no git sign-in is readable, and the worktree's git pointer files
   * (`protectedGitPaths` inside the working folder, at least `<worktree>/.git`) are never writable.
   */
  releasePrep?: { gitPointers: readonly string[] };
}
```
In `macDevopsProfile`:
- `if (i.releasePrep && i.level !== 'outer') throw new Error('release prep runs only in the outer box')` (fail closed).
- Reads: `...(i.level === 'outer' && !i.releasePrep ? [~/.ssh, ~/.gitconfig] : [])`.
- After the `LaunchAgents` write deny, for a prep: `(deny file-write* (subpath "<p>") ...)` for every `gitPointers` entry. A `subpath` also covers a `.git` folder planted after an unlink. The unlink itself is denied too.
- After the `.claude`/Keychains read deny, for a prep: `(deny file-read* (subpath "<home>/.ssh") (subpath "<home>/.gitconfig") ...)` over `MAC_GIT_SIGN_IN_ENTRIES`.
- Everything else unchanged. Without `releasePrep` the text is byte-for-byte what it is today, so no other role's profile changes.

`src/adapters/claude-code.ts`:
- `startBoxedSession` darwin branch: drop the `if (prep) throw ... PREP_MAC_TEXT` and call `this.startMacBoxedSession(input, account, level, bin, bk, prep)`. `refusePrepOutsideBox` still runs first (line 1906). It refuses a prep without its box, with Docker, grants, tool write or egress, or with the wrong cwd.
- `startMacBoxedSession(..., prep?: { worktree: string; clone: string })`. When `prep` is set:
  - guard `pathGrant.unavailable` and `grantLines(...)`: `PREP_WRITE_TEXT` instead of "writing outside the box is not available on macOS yet" (as on Linux);
  - `planInput.cloneDirs = [...new Set([...(input.readDirs ?? []), prep.clone])]`;
  - `planInput.outer.releasePrep = true` (no `~/.ssh` or `~/.gitconfig` in `boxWorkDirs` credentials, no devops-tools write);
  - `launchMacBox({ profile: { ..., releasePrep: { gitPointers: macGitPointers(input.cwd) } } })`.
- `prepBoxMissing()`: remove the darwin answer. Recommended: delete the method from `ClaudeCodeAdapter`; `runner.ts:5084` already does `?.prepBoxMissing?.() ?? null`. Keep the generic hook (`AgentAdapter.prepBoxMissing?`, `RouteDeps.prepBoxMissing`, `prepBoxNarrowText`) for a future runtime whose box cannot narrow. Update the doc comments that name macOS.
- `src/box/devops-launch.ts`: delete `PREP_MAC_TEXT` (nothing in product code uses it any more).

`src/box/macos-launch.ts` (or `devops-launch.ts`), a pure helper:
```ts
/** GWP-584: the git pointer paths of a release prep's worktree on macOS: `protectedGitPaths` inside it, plus `<cwd>/.git`
 *  always, in the spelling given and the resolved one (Seatbelt checks the resolved path). */
export function macGitPointers(cwd: string, realpath = realpathSync): string[]
```
Its admin-dir entries (`commondir`, `gitdir`, `config`, `hooks` in the clone) are outside every write path already; filter like Linux (`inside(cwd, p)`).

Tests (unit, Linux CI, generated text only):
- New `test/macos-devops-prep-profile.test.ts` (or a describe in `quiet-approvals-phase-b.test.ts` next to "S5: the macOS DevOps profiles"):
  - prep profile: `(deny file-write* (subpath "<wt>/.git"))` is present and comes **after** the `(allow file-write* ...)` line that holds `<wt>`;
  - a `(deny file-read* ...)` holds `<home>/.ssh`, `/.gitconfig`, `/.git-credentials`, `/.config/git`, `/.netrc` and `/.config/gh`, after the last `(allow file-read* ...)`;
  - the `(allow file-read* ...)` line holds neither `~/.ssh` nor `~/.gitconfig`;
  - allowed paths still there: the worktree, box home and tmp writable; the clone readable;
  - `level: 'inner'` with `releasePrep` throws;
  - the plain outer profile (no `releasePrep`) is unchanged: it still reads `~/.ssh` and `~/.gitconfig` and has no pointer or sign-in deny. Snapshot it against today's text, so other roles are provably not widened or narrowed.
  - `macGitPointers` on a real temp linked worktree (`git worktree add`) gives `<wt>/.git`, and only paths inside `<wt>`.
- The prep on darwin is no longer refused (platform stub), following the `devops-guard-frozen.test.ts:301-339` pattern: a `ClaudeCodeAdapter` with `{ platform: 'darwin' }`, `bin` an absolute root-owned binary, and a valid prep input (`boxRequestId: 'prep-s1'`, `releasePrepBox: { worktree: cwd, clone }`, `kind: 'release_prep'`, `agent.isDevops`). `startShiftSession` now rejects with `/sandbox-exec is missing/` (it reached the Seatbelt start), **not** with `/release prep runs only in the runner's safety box on Linux/`. The three existing refusals in that file keep passing.
- Edits to existing unit tests that name the removed Mac gap. These are behaviour changes the card asks for, not loosening:
  - `quiet-approvals.test.ts:501-526`: keep the routing test, but with a local sample reason (`const NO_NARROWING = 'this box cannot narrow itself for release prep here'`) instead of `PREP_MAC_TEXT`. Assert `toContain(NO_NARROWING)`, not `'macOS box cannot narrow itself'`.
  - `quiet-approvals.test.ts:528-542`: rename it to "GWP-584: the Claude Code adapter has no release prep gap on macOS or Linux", and assert `prepBoxMissing` gives null, or is absent, for both.
  - `release-prep-box-supervisor.test.ts:6,165-183`: keep "a runtime whose box cannot narrow: refused at the start, before any yes" with a local reason, and drop "Claude Code on macOS" from its name.
- `docs/RUNNER.md:4438`: replace "The Claude Code macOS box has no prep narrowing yet ..." with what the Seatbelt prep profile now does (no git sign-in reads, `.git` pointer not writable, clone read-only, Mac QA by the owner). Update `macos-profile.ts`'s header comment.

### Group overlap with GWP-574 (same group, in build)

GWP-574 adds `MacProfileInput.hiddenReads` / `hiddenReadPatterns` and a `devopsHiddenReads()` that **keeps** `~/.ssh` and `~/.gitconfig` readable for the outer level. If GWP-574 merges first, the keep-list must not apply to a prep:
`const keep = i.level === 'outer' && !i.releasePrep ? [...] : [];`. The explicit `MAC_GIT_SIGN_IN_ENTRIES` deny stays, because `hiddenReads` is optional input and the prep deny must not depend on it. If it has not merged, build on today's file; the later merge then needs that one-line keep-list change.

---

## Files to change (by commit)

| Commit | Files |
|---|---|
| Part 1 | `apps/runner/test/opencode-devops-outer-real.test.ts` |
| Part 2 | `apps/runner/test/workstation-override.test.ts` |
| Part 3 | `apps/runner/test/readonly-roles-sandbox-real.test.ts`, `apps/runner/src/git/harden.ts` (`ownBranchDirs`), `apps/runner/src/sandbox/main-clone-shield.ts`, `apps/runner/test/main-clone-shield.test.ts` (+ a `git-harden` unit case) |
| Part 4 | `apps/runner/src/shifts/supervisor.ts`, `apps/runner/test/release-prep-box-supervisor.test.ts` |
| Part 5 | `apps/runner/src/box/macos-profile.ts`, `apps/runner/src/box/macos-launch.ts`, `apps/runner/src/adapters/claude-code.ts`, `apps/runner/src/box/devops-launch.ts`, new profile test, `quiet-approvals.test.ts`, `release-prep-box-supervisor.test.ts`, `docs/RUNNER.md` |

Commit subjects: a plain description that starts with the part, for example `Part 1: opencode outer box test attaches the model-call audit as the runner does`.

## Risks

- Part 3: the self-bind of `refs/heads` is new for every shielded session (Claude Code and Codex). Normal git use is unaffected:
  creating, updating and deleting branch files inside a writable mount works, and `rmdir` of an emptied namespace folder now
  fails with EBUSY, which git ignores. Sessions without the shield (fallback, `mainCloneShield: 'off'`, macOS) are not changed.
  The real-sandbox proof is only on devbox (CI has no `claude`). The unit test pins the argument order.
- Part 3: if the devbox run shows the reviewer cases still fail under the shield for another reason, that is a new finding.
  Record it on the card; do not loosen an assertion.
- Part 4: marking the prep box `boxed` makes its in-box refusals untrusted, so they no longer feed `guardRefusals`. A prep has
  no `devops_approval` outcome, so nothing reads them. The runner's own re-check (`runner:` entries) replaces them.
- Part 5: the Seatbelt text is not run on a Mac here. Path spelling matters (`/var` vs `/private/var`), which is why
  `macGitPointers` lists both spellings. The owner's Mac check comes later and does not block the card.
- Group: GWP-574 touches `macos-profile.ts` (see above).

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| 'Runner tests' green on core CI | Part 1 (3 cases + the refusal case pass with bubblewrap) and Part 2. Parts 3-5 add unit tests that run on CI; the real part-3 file stays skipped on CI exactly as before. |
| Part 1: 3 cases pass with the audit attached as the runner does; a no-audit case is refused; runner refusal unchanged | Part 1: `boxAudit` sink as in supervisor.ts:3300-3302; 4th case asserts the exact refusal; `opencode.ts` untouched |
| Part 2: prep on a backend allowed; a still-refused combination asserted | Part 2: `prep` null on gateway, Bedrock, Vertex; `scan` refused on all three; Bedrock ARN refused by the box |
| Part 3: shield as the runner applies it; write to main fails, ref unchanged; shield fixed if needed, described in PR | Part 3: `shieldCommand` with the adapter's exact options, `wrapped` asserted; `main` sha asserted; `HEADS_RENAME` probe + `ownBranchDirs` self-binds |
| Part 4: prep box boxed, audit entries untrusted, test | Part 4: `s.boxed` for `s.prepBox`; harness test sees `untrusted:ok` and no forged refusal |
| Part 5: Mac prep not refused; profile denies `.git` pointer write and git sign-in reads; text tests | Part 5: `releasePrep` profile input, text tests for both denials and the allowed paths, darwin-stubbed start test |
| Nothing skipped, deleted, todo or loosened; no runner refusal weakened | Only additions to assertions. The opencode audit refusal and `releasePrepBoxProblem` are unchanged. The only refusal removed is the macOS prep refusal, which the card asks to lift after narrowing. The routing hook and its test stay. |
| One commit per part | Files-by-commit table |

## How to verify (builder)

- `pnpm --dir apps/runner exec vitest run test/workstation-override.test.ts test/main-clone-shield.test.ts test/git-harden.test.ts test/release-prep-box-supervisor.test.ts test/quiet-approvals.test.ts test/quiet-approvals-phase-b.test.ts test/devops-guard-frozen.test.ts test/macos-scoped-profile.test.ts test/macos-whole-cli.test.ts` plus the new profile test.
- `opencode-devops-outer-real.test.ts` and `readonly-roles-sandbox-real.test.ts` need bubblewrap outside the agent sandbox. The first runs on CI. For the second, ask DevOps for a devbox run, or leave it to the tester (name it in the handoff).
- Then the full `apps/runner` unit suite, typecheck and Biome.
