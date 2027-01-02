# GWP-480: empty read-only ref file left in a main clone by the sandbox

## Question

After ENGA-6 was merged and its branch deleted, an empty, read-only (0 bytes, mode 0444) file appeared at
`.git/refs/heads/guildwise/enga-6-engagement-digest-a-proper-visual-design` in the Engagement Digest main clone. Every
fetch then failed (`fatal: bad object refs/heads/guildwise/enga-6-...`). The card asks:

1. What creates the file, and through which code path?
2. How do we make sure no sandbox (Linux or macOS) ever creates anything under `.git/refs` of a main clone, without
   weakening the ref protection?
3. How does the runner repair the state (remove empty ref files) before its fetches?
4. Does the same cause explain the GWP-444 branch that disappeared (Desk 1009ef3a)?

## Findings

### 1. The cause: Claude Code's per-command bubblewrap, fed a deny list fixed at session start

The evidence points to one path, read from the code (this design shift cannot start bubblewrap, so it could not run a
live reproduction):

1. **The ref fence is a list of existing branch files, computed once.** `git/harden.ts` `refFence(cwd)` → `fenceOf()`
   lists `packed-refs`, `refs/remotes`, `refs/guildwise`, `refs/tags`, `refs/replace`, `refs/heads/conflict` and, through
   `aroundPath(refs/heads, own branch)`, **every sibling branch file and folder** on the way down to the session's own
   branch. It filters by `existsSync` at that moment.
2. **Claude Code gets that list as `denyWrite` for the whole session.** `adapters/claude-policy.ts` `sandboxBlock()`
   (line ~601) puts `refFence(ctx.cwd)` into `sandbox.filesystem.denyWrite`. `buildShiftSettings` writes it into the
   session's own `--settings` file once, at session start. Claude Code does not re-read it.
3. **Claude Code starts a new bubblewrap for every Bash call.** Its sandbox runtime binds a read-only target over every
   `denyWrite` path. When a path **does not exist**, bubblewrap first creates the mount point on the host: an empty file
   with mode **0444** (bubblewrap's `ensure_file(dest, 0444)`). The runner already documents this "plant" behaviour in
   `sandbox/main-clone-shield.ts`, `git/sandbox-leftovers.ts`, `git/config-lock.ts` and `adapters/sandbox-placeholders.ts`.
   Mode 0444 and 0 bytes match the incident exactly. Git never writes a ref like that: it writes 41 bytes, mode 0644,
   through a `.lock` and a rename.
4. **`refs` is real disk, also inside the main-clone shield.** `main-clone-shield.ts` puts the main clone behind a tmpfs
   overlay so plants die with the session, **except** `objects`, `refs`, `logs` and `worktrees`, which it binds through
   to the real disk (`REAL_PARTS`; a commit has to reach them). `gitWriteScope` also makes `<common>/refs` writable for
   the session. So a plant under `refs/...` is created on the host, in the real repository.

The sequence on the devbox:

- A Test or Build shift of another Engagement Digest card started while `guildwise/enga-6-...` existed. Its `denyWrite`
  listed `<clone>/.git/refs/heads/guildwise/enga-6-...`.
- ENGA-6 was merged and its branch was deleted. Git also removes `refs/heads/guildwise` when it becomes empty, which is
  why that folder is missing in the clone today.
- The next Bash call of that still-running shift started bubblewrap. The deny path was missing, so bubblewrap created it,
  and its parent folder, on the host: 0 bytes, mode 0444.
- Every later Bash call of that session re-creates the file if it is removed, until the session ends.

This matches card hypothesis 1 ("a sandbox that started while the branch existed masks that ref path"). The difference
is that no new sandbox has to start: the **next Bash command of the same shift** is enough, because Claude Code builds a
fresh bubblewrap per command from the session-fixed list.

The same failure class was already met for other paths:
- gate-fixes-6 Rework 1: another card's `worktrees/<card>` admin dir in `denyWrite`, removed mid-session, gave
  `Can't create file ... Read-only file system` on every Bash call. Its parent was read-only, so the plant failed loudly.
  Here the parent (`refs/...`) is writable, so the plant succeeds silently.
- GWP-426 / GWP-263 (ledger): plants in the scratch `.git`.

Other runtimes and boxes:

| Sandbox | Per-command bwrap with a session-fixed list? | Can it plant under refs? |
|---|---|---|
| Claude Code's own sandbox (Linux), shielded or not | yes | **yes: the cause** |
| Codex with its own permission profile (`codexFilesystem`, `refFence` as `read`) | yes (Codex builds its sandbox per command from the fixed profile) | **treat as yes** (same list, same risk; not verifiable here) |
| Harness box (opencode, Gemini, Codex-in-harness, boxed Claude): `harnessMounts` | no: one bwrap for the whole session, list built right before spawn, `exists()` filtered | no (only a microsecond window between the listing and the spawn; bwrap fails on a missing *source* before it creates the destination) |
| The harness box's shell shim (nested bwrap per command) | masks only `hiddenFromShell` paths with `[ -e ]` / `[ -d ]` checks | no |
| DevOps outer box `fdFence` (`box/launch.ts`, `folderRefFence`) | one-shot, `exists()` filtered | no (same window) |
| macOS: Claude Code Seatbelt, runner's macOS box (`sandbox-exec`) | path rules, no mounts | **never**: Seatbelt creates no mount points |

### 2. GWP-444 (Desk 1009ef3a): not the same defect

The plant mechanism only **creates** empty files. Bubblewrap never unlinks a host file. It cannot delete the
`guildwise/gwp-444-...` ref, so this card does not explain that disappearance. Two leads for a separate card (not
verified):
- `shifts/repo-snapshot.ts` read-only rollback (GWP-358) restores the refs a read-only shift "changed" with one
  `update-ref --stdin` transaction, including `delete <name>` for a ref absent from the snapshot. A ref that another
  session or the runner changed during a read-only shift on the same clone could be attributed to that shift and rolled
  back.
- The shield's documented limit: `packed-refs` replaced on the host can look stale through the overlay, so a ref
  packed during a session vanishes from the session's view.

The builder's report ("update-ref fails: Read-only file system on the .lock") also points away from plants. I recommend
a backlog suggestion: "Investigate GWP-444 branch disappearance: read-only rollback vs other sessions' ref changes".

## Options for prevention

The plant cannot be stopped inside Claude Code: its list is fixed per session, and it plants any missing deny path. So
**no path that can disappear during a session may be in a per-command sandbox's fixed list on Linux.** Under `refs`,
git removes branch files and every folder below the second level (`try_remove_empty_parents` keeps only `refs/<x>`).
So everything under `refs/heads` is volatile, including `refs/heads/conflict` and namespace folders. Stable:
`refs/remotes`, `refs/tags`, `refs/replace`, `refs/guildwise` (second level), plus `packed-refs` and the writer mark at
the top of the common dir. An empty `packed-refs` plant is valid git state.

| Option | Plants? | Protection of other branches | Verdict |
|---|---|---|---|
| A. Recompute the list per command (live settings) | race, and Claude Code does not reload `--settings` | same | rejected: not possible |
| B. Defer the runner's branch deletes while sessions run | still plants when the owner, DevOps or a test deletes a branch (the acceptance test does exactly that) | same | rejected |
| C. A `bwrap` wrapper on Claude's PATH that drops missing targets | no | same | rejected: parses Claude's private argv (`--args FD`, option arity), and adds a security-critical shim |
| D. Overlay tricks for `refs/heads/<ns>` | - | - | rejected: undefined overlayfs behaviour, or breaks the own-branch rename |
| **E. Split the fence. Per-command lists get only the stable part. The volatile branch fence is bound once by the shield** (an outer bwrap the runner owns) | **no**: a shield bind on a path deleted on the host is detached by the kernel; nothing re-creates it | existing branches stay read-only for the whole session (inner bwrap binds are recursive and keep a read-only submount read-only) | **recommended** |

Option E has one residual, documented, small gap. When the **runner itself** rewrites another card's ref during a
session (lock and rename), the kernel detaches that branch's shield bind. From then on that one branch is no longer
OS-fenced in that session. The primary protection is unchanged: push records, compare-and-swap moves and `ls-remote`
tips (RUNNER.md, "Push records"; "Rules A-D are the protection, this is the fence in front of them"). Today's
per-command fence re-binds after such a rewrite, but that same per-command re-binding is what plants after a delete. On
macOS nothing changes: Seatbelt keeps the full list, and even blocks re-creating a deleted branch.

## Recommendation and design

### A. Prevention (Linux), `apps/runner/src/git/harden.ts`

Split `refFence` into two exported functions and keep `refFence = [...stable, ...branch]` for the one-shot boxes:

```ts
/** Fence entries git never removes while sessions run: safe in a list fixed for a whole session. */
export function stableRefFence(cwd: string): string[]      // WRITER_MARK, packed-refs, refs/remotes, refs/guildwise, refs/tags, refs/replace (existing only)
/** Everything under refs/heads the session must not write: refs/heads/conflict + aroundPath(refs/heads, own). Volatile. */
export function branchRefFence(cwd: string): string[]
export function refFence(cwd: string): string[] { return [...stableRefFence(cwd), ...branchRefFence(cwd)]; }
```

Keep `fenceOf` as the single source, with a `part: 'stable' | 'branch' | 'all'` parameter, so `folderRefFence` is
unchanged. Check while doing it that no runner code removes `refs/guildwise`, `refs/replace`, `refs/tags` or
`refs/remotes`. If something does, that entry moves to the branch part.

### B. Claude Code (`adapters/claude-policy.ts` `sandboxBlock`, line ~601)

- `platform === 'darwin'`: unchanged, the full `refFence` (Seatbelt, no mount points).
- Linux/WSL: `stableRefFence` only. Nothing under `<common>/refs/heads` may appear in `denyWrite`. Add a unit test that
  asserts it.

### C. The shield carries the branch fence (`sandbox/main-clone-shield.ts`)

`ShieldInput` gets `cwd` (or a precomputed `branchFence: string[]`). After the `REAL_PARTS` binds of each common dir,
add `--ro-bind-try P P` for every `branchRefFence(cwd)` path. Use **`-try`**, so a path deleted between listing and
spawn is skipped and never created. `shieldCommand`'s callers (`ClaudeCodeAdapter.shielded`) pass `cwd`. Update the
module comment: the fence moved here, and why.

When the shield is not available (fallback WARN path), or `mainCloneShield: 'off'`, the branch fence is not applied.
Extend the existing one-time WARN to say "the other branches are not OS-fenced". That is still better than planting a
file that breaks every fetch.

### D. Codex with its own permission profile (`adapters/codex.ts` `codexFilesystem`, line ~286)

Use `stableRefFence` instead of `refFence`. Wrap the own-profile session command with the same `shieldCommand` (with
`cwd`) as Claude, so the branch fence and the overlay apply. Codex-in-harness needs no change: it uses `harnessMounts`.
If wrapping Codex proves out of reach, say so in the handoff. Then Codex keeps only the stable part, and nothing
plants.

### E. One-shot boxes (small hardening, optional but cheap)

`harness-sandbox.ts`: emit the fence entries (`refFence` at line 254, and `fdFence` at line 202) as `--ro-bind-try`.
That needs a new `Mount` kind `'ro-bind-try'`, or a flag. `boundDirsOf` must treat it like `ro-bind`. Then a path that
vanishes between listing and spawn neither fails the box nor gets created.

### F. Self-repair before every runner fetch: new `apps/runner/src/git/empty-refs.ts`

```ts
export interface EmptyRefRemoval { repo: string; ref: string /* refs/heads/... */; path: string }
/** Removes regular 0-byte files under <common dir>/refs (only those); returns and logs each removal. */
export function removeEmptyLooseRefs(repoOrWorktree: string, log: (line: string) => void): EmptyRefRemoval[]
```

Rules:
- Find the common dir **with filesystem calls only**: a `.git` folder; a `.git` file → `gitdir:` → admin dir →
  `commondir`; a bare repo (`HEAD` + `objects`). Never run git before the clean-up (git is what fails).
- Skip the repository when `<common>/reftable` exists, or when `<common>/refs` is not a real folder (symlink).
- Walk `<common>/refs` with `lstat`. Never follow symlinks. Cap the depth at 32. Never look at `<common>/worktrees/*`
  (a worktree's own refs), `packed-refs` or anything outside `refs/`.
- Candidate: `st.isFile() && st.size === 0`, and the name is one git reads as a ref. Skip names starting with `.`
  (Claude's own `.claude`/`.mcp.json` stubs inside the `refs` write root; git skips dot-entries) and names ending in
  `.lock` (a concurrent git's live lock). Also skip the runner's own temp name pattern `*.gw-<pid>.tmp`
  (`materializeLooseRefs` creates it empty for an instant).
- Mode is irrelevant: unlink needs write access to the folder, not the file, so 0444 is removed. Re-`lstat` right
  before `unlinkSync` (same `ino`, still a 0-byte file), as `sandbox-leftovers.ts consider()` does. Do not remove
  folders, even ones left empty.
- Log each removal on one line:
  `WARN empty ref file removed: repo <repo root> ref <refs/heads/...> (empty ref file, 0 bytes; a sandbox mount point left behind)`.
  On a failed unlink, log `WARN empty ref file kept: ...: <error>`. Never delete silently.

Where it runs: in `git/git.ts` `git()`, right before the command runs, when the subcommand (`subcommandIndex`) is
`fetch` or `pull`. This covers every runner fetch: `sync-branch.ts fetchWb`, `sync-main.ts`, `worktrees.ts`,
`local-branch.ts`, `merged.ts`, `delivery/*`, `devops/hygiene.ts`, `release-prepare.ts` and the rest. Because it runs
inside the same call, it runs under whatever repository lock the caller holds (`withRepoLock` in `syncWorkingBranch`
and the worktree paths). The cost is one `lstat` per loose ref.

The logger: a module seam `setEmptyRefLog(fn)` in `git.ts`, set in `runner.ts` to the runner logger's `warn`. The
default writes to stderr like `config-lock.ts`. Also check `merge-repo.ts`: if `gitIn` does not go through `git()`,
call `removeEmptyLooseRefs(mr.clone, ...)` before the fetches whose source is the main clone (line ~397
`fetch mr.clone +sha:ref`, and `fetchOrigin`'s private repo is harmless either way). Also check `scratch-clone.ts:155`.

The constraints hold:
- Only a 0-byte regular file is ever removed. Git never commits a 0-byte ref, so no running card's branch is touched.
- Nothing is recreated: a missing ref stays missing.
- A plant that comes back from a still-running unfixed session (a runner without this fix, or the no-shield fallback)
  is removed again before the next fetch.

## Acceptance criteria → design

| Acceptance criterion | Covered by |
|---|---|
| Reproduction test: shift sandbox running, other card's branch deleted, next command; no file or folder at that path; fetch OK | New real-sandbox test (pattern: `gate-fixes-6-git-common-real.test.ts` `runBashAs` + `afterSettings`): linked worktree on `guildwise/x-1`, sibling branch `guildwise/x-2b` (worktree removed, then `git branch -D`) **after** the settings are written; run one Bash call; assert `!existsSync(<common>/refs/heads/guildwise/x-2b)` and `git fetch origin` exit 0. Run it once before the fix: it must show the 0444 plant (record the result in the card). Add a variant with the spawn wrapped in `mainCloneShieldArgs` (shield path). |
| Cause recorded in the card | This report, section Findings 1. The builder confirms it with the "before" run and posts the result. |
| No sandbox start creates anything under `.git/refs` (Linux and macOS) | B (no `refs/heads` path in Claude's Linux list), C/E (`--ro-bind-try`), D (Codex). macOS: Seatbelt creates nothing; unit test that the darwin list is unchanged. Unit test: with a branch deleted after the listing, `harnessBwrapArgs` / `mainCloneShieldArgs` hold no non-try bind of it. |
| Hand-placed 0-byte ref (also 0444) removed before the next fetch; fetch succeeds | F; unit test through `syncWorkingBranch` with a local bare origin. |
| Log line names repo + ref path + "empty ref file" | F; test captures it through the logger seam. |
| Valid refs, non-empty files, packed-refs, symbolic refs, outside-refs untouched | F; safety test: a valid branch (content, `ino` and `mtime` unchanged), garbage non-empty file, `ref: refs/heads/main` symref file, empty `packed-refs`, 0-byte `x.lock`, 0-byte `.hidden`, a symlink to an empty file, a 0-byte file in `.git/worktrees/<wt>/refs/...` and in `.git/` top level: all kept. |
| Sessions still cannot write refs of the main repo; existing tests pass | Stable fence still per command. The branch fence is bound read-only by the shield for the session; the real test asserts that updating a sibling branch that exists at start fails (`Read-only file system` or `Device or resource busy`), while the own-branch commit still works. Existing `git-harden`, `harness-sandbox`, `main-clone-shield`, `sync-branch`, `codex-hardening`, `gate-fixes-2-rework1` tests are updated where they assert `refFence` in `denyWrite`. |

## Risks

- **Expected test churn**: tests that assert sibling branches in Claude's `denyWrite` (Linux) or in the Codex table must
  change to the shield args. That is the intended behaviour change, not a regression.
- **Residual gap** (documented above): a branch the runner rewrites mid-session loses its OS fence in that session.
  Push records and compare-and-swap remain the protection. The same gap applies when the shield is unavailable.
- **Inner bwrap keeps the shield's read-only binds**: this rests on bubblewrap's recursive bind preserving read-only
  submounts. The real-sandbox test must prove it (sibling update fails inside a Claude Bash call under the shield).
- **Codex shield wrap**: new for Codex. Probe and fallback as for Claude.
- Real-sandbox and integration suites cannot run in the builder's or architect's sandbox (no user namespaces). Leave
  `*-sandbox-real`, `gate-fixes-6-git-common-real` and the new reproduction test to the tester and devbox QA.

## Files to change (summary)

- `apps/runner/src/git/harden.ts`: `stableRefFence`, `branchRefFence`, `refFence` composed.
- `apps/runner/src/adapters/claude-policy.ts`: Linux `denyWrite` gets `stableRefFence`; darwin keeps `refFence`.
- `apps/runner/src/sandbox/main-clone-shield.ts`: `--ro-bind-try` branch fence; WARN text; comment.
- `apps/runner/src/adapters/claude-code.ts`: pass `cwd` to `shieldCommand`.
- `apps/runner/src/adapters/codex.ts`: `stableRefFence` in `codexFilesystem`; shield wrap for own-profile sessions.
- `apps/runner/src/sandbox/harness-sandbox.ts` (+ `box/launch.ts` `boundDirsOf` if a new Mount kind): `--ro-bind-try` for fence entries.
- `apps/runner/src/git/empty-refs.ts` (new) and `apps/runner/src/git/git.ts` (pre-fetch hook + log seam); `runner.ts` sets the seam; `merge-repo.ts` / `scratch-clone.ts` if they bypass `git()`.
- Tests under `apps/runner/test/` as listed above; `docs/RUNNER.md` "Push records" paragraph: one sentence on the shield-held branch fence and the pre-fetch clean-up.
