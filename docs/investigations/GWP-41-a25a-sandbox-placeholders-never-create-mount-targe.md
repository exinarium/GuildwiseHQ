# A25a: no sandbox mount targets in the main clone, and cleanup of leftovers

## Question

The main clone `~/src/guildwise/GuildwiseHQ` collected empty read-only files in `.git` (an empty `commondir`, `MERGE_HEAD`,
`rebase-merge`, `config.lock`, a `.claude/` folder of stubs, `*.claude-sandbox-quarantine-*` files) and an empty
`.mcp.json` in its work tree. An empty `.git/commondir` makes every git command in the main clone fail, so the repository
scan dropped the repository and every card waited. Where exactly do these files come from? How can the runner stop them
reaching the host without weakening any protection? How does it clean up what is left anyway?

## Findings

### 1. What creates each path (confirmed)

Claude Code 2.1.332 enforces a `denyWrite` path by binding something over it inside bubblewrap. A path that does not exist
is first created **on the host** as an empty read-only file (the mount point, "planted"). After each Bash command Claude
Code's own scrub removes what it planted. When the scrub cannot tell its own plant from a file someone else put there,
it renames the file to `<name>.claude-sandbox-quarantine-<12 hex>` instead of deleting it (these strings are in the
binary: `var cc=".claude-sandbox-quarantine-"`, "moved the planted … aside whole … inspect before deleting").

| Leftover | Who asks for the deny | Why it is missing on the host |
|---|---|---|
| `.git/commondir`, `common`, `MERGE_HEAD`, `MERGE_MODE`, `MERGE_MSG`, `ORIG_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `AUTO_MERGE`, `BISECT_LOG`, `rebase-apply`, `rebase-merge`, `sequencer`, `shallow`, `modules`, `rr-cache`, `svn`, `lost-found` | **the runner**: `commonDirFence()` in `apps/runner/src/git/harden.ts` adds every name in `COMMON_DIR_DENIED_NAMES` to `denyWrite`, whether it exists or not (gate-fixes-6 R5) | the incident list is exactly `COMMON_DIR_DENIED_NAMES` minus the names that exist in a normal clone (`info`, `FETCH_HEAD`, `packed-refs`, `index`, `config`, `hooks`, `HEAD`, ...) |
| `.git/objects/info/http-alternates` (and `alternates`) | **the runner**: `OBJECTS_DENIED` in `commonDirFence()` for a role that commits | seen on the host now: `-r--r--r-- 0 http-alternates` |
| `.git/.claude/{agents,commands,hooks,launch.json,loop.md,output-styles,routines,scheduled_tasks.json,settings.json,settings.local.json,skills,workflows}`, `.git/.mcp.json` | **Claude Code itself**: it protects its control files under every write root, and it makes a linked worktree's whole common dir a write root on its own (`detectWorktreeGitCommonDir` → `allowWrite`, the reason for gate-fixes-6 R5) | they never exist in `.git` |
| `.git/config.lock` | Claude Code's own git protection (already documented in `git/config-lock.ts`) | — |
| `<main work tree>/.mcp.json` | Claude Code: for a linked worktree it walks to the canonical repository root (the main clone's work tree) and protects `.mcp.json` there | — |
| `commondir.claude-sandbox-quarantine-*` | Claude Code's post-command scrub | sessions share one common dir: session B's command finds a stub that session A planted, A's scrub then sees an entry it cannot vouch for, and moves it aside instead of deleting it |

The runner's own bwrap (`runs/sandbox.ts`, `sandbox/harness-sandbox.ts`) is **not** involved. It binds only paths that
exist and protects the common dir by binding its parent read-only. `apps/runner/src/box/bwrap.ts` does not exist.

### 2. The leftovers are not the only problem: live plants break the clone too

Seen on the production workstation during this design (11:23–11:43 SAST, while shifts were running):

- the stub set was back in the main `.git` with 11:23 timestamps, there were 5 new `commondir.claude-sandbox-quarantine-*`
  files from 11:32–11:33, and the `.git/.claude/*` stubs were planted again at 11:37 (on every command);
- inside a sandboxed command, `git --git-dir=<main>/.git rev-parse --git-common-dir` fails with `failed to read …/commondir`.

A stub exists on the host for as long as any session's command runs, and about ten sessions share the one common dir.
So the host's `.git/commondir` exists most of the time, even when every session ends cleanly. Any git command in the
main clone in that window fails: the repository scan, the owner's own git. **Cleanup alone cannot fix the incident. The
plants must not reach the host.**

What each empty stub does to git (checked in a scratch clone with git 2.x):

| Stub | Effect |
|---|---|
| `commondir` (empty) | `fatal: failed to read .git/commondir` for **every** command in the main clone (linked worktrees are unaffected; they read their own `worktrees/<name>/commondir`) |
| `MERGE_HEAD`, `BISECT_LOG` | the main clone says "you are still merging" / "currently bisecting"; `git merge`/`pull` there refuse |
| `config.lock` | every `git config` write fails (known: `config-lock.ts`) |
| the others | git ignores them, or they only confuse operations the runner does not run in the main clone |

### 3. Why the protections must stay

The missing names are denied on purpose. Without the deny, the agent could create them on the host, because Claude Code
makes the whole common dir writable:

- `commondir` → it would redirect the main clone's git to a configuration the agent wrote (code execution the next time
  the runner or the owner runs git there);
- `rr-cache/` → git turns rerere on when this folder exists, and recorded resolutions are replayed into the runner's merges;
- `modules/<x>/config`, `rebase-merge/git-rebase-todo` (`exec` lines), `sequencer/`, `shallow`, `hooks` (when missing).

So "only deny what exists" is a security regression. It also would not stop Claude Code's own plants (`.claude/*`,
`.mcp.json`, `config.lock`).

## Options

| | Option | Host files | Protection | Cost and risk |
|---|---|---|---|---|
| A | Deny only existing names; guard the runner's git (pin `GIT_COMMON_DIR`, `-c rerere.enabled=false`, ...); check after each shift | Claude Code still plants `.claude/*`, `.mcp.json`, `config.lock` (and maybe `commondir`) | **weaker**: for the length of a shift the agent can create `commondir`, `rr-cache`, `modules`, ... and the owner's own git is exposed | small; does not meet the constraint "keep every protection"; does not remove the live plants |
| B | Move card worktrees onto a runner-owned bare repository, so the owner's clone is never a common dir | lands in the runner's repository | same | a migration of worktrees, refs, finalize and push: far beyond this card |
| **C** | **Main-clone shield**: start Claude Code inside a thin bubblewrap mount namespace where the main clone is an overlay with a private tmpfs upper layer. Only `objects`, `refs`, `logs` and `worktrees` are bound through to the real disk | **none**: every plant (the runner's, Claude Code's, the quarantine renames) lands in the session's tmpfs and dies with the session, even on `kill -9` | **unchanged**: the deny lists stay exactly as they are; the agent still cannot write any of the names | one new module plus the wrap in the adapter; needs bwrap ≥ 0.9 (`--tmp-overlay`) and nested user namespaces, with a fallback when they are missing |
| D | Cleanup only (at shift end and start-up) | live plants stay | unchanged | does not fix the scan failing while shifts run (finding 2) |

## Recommendation

**C + D.** The shield is the prevention. The sweep is the safety net: for the fallback when the shield cannot start,
older runner versions, third-party sandboxes and a crashed runner.

GWP-41 lands before GWP-42 (same group). The start-up sweep runs before the first scan, so GWP-42's "broken: <git error>"
report then fires only for a clone that is still broken after the sandbox's own files are gone. `apps/server` workability
needs no change in this card (that is GWP-42).

## Design

### Part 1: prevention, the main-clone shield (Linux and WSL)

**New module** `apps/runner/src/sandbox/main-clone-shield.ts`:

```ts
export interface ShieldInput {
  gitDirs: string[];          // gitDirsOf(cwd): the common dirs of the session's linked worktree
  keepReal: string[];         // write roots of the session that lie under a shielded root (normally none)
  bwrap?: string;
}
/** bwrap args that start `bin` with every main clone of `gitDirs` behind a private overlay; undefined: no shield needed. */
export function mainCloneShieldArgs(i: ShieldInput): string[] | undefined;
/** Probe (cached for the process): bwrap ≥ 0.9 with --tmp-overlay, and a nested bwrap inside it works. */
export async function shieldAvailable(): Promise<{ ok: true } | { ok: false; reason: string }>;
```

For each common dir `C` (from `gitDirsOf(cwd)`; skip duplicates). Its root `R` is `dirname(C)` when `basename(C) === '.git'`
(a clone with a work tree), else `C` (a bare common dir). The args, in this order:

```
--dev-bind / /                                  # the host as it is; same network, same PID namespace
--overlay-src R --tmp-overlay R                 # R (work tree + .git) becomes copy-on-write into a private tmpfs
--bind C/objects   C/objects                    # what a commit must reach on the real disk
--bind C/refs      C/refs
--bind C/logs      C/logs
--bind C/worktrees C/worktrees                  # the card's own admin dir (Claude Code keeps the others read-only itself)
--overlay-src C/objects/info --tmp-overlay C/objects/info   # OBJECTS_DENIED plants (alternates, http-alternates) stay private
[--bind P P  for every P in keepReal]
--die-with-parent
-- <claude bin> <claude args…>
```

Bind only what exists (`objects/info` is made by `commonDirFence` already). Never pass `--unshare-user`-only or
`--disable-userns` flags that would stop Claude Code's own nested bwrap. Do not unshare the network or PIDs: the shield
changes the mount view only. The sources of `--bind` are read from the real root, so writes to the four folders reach the
host exactly as today.

**Wire-up** in `apps/runner/src/adapters/claude-code.ts`:

- `startShiftSession` (around line 2296) and `startChatSession` (around line 2475): after `buildClaudeCommand` /
  `buildClaudeChatCommand`, when the shield applies, set
  `cmd = { ...cmd, bin: bwrapPath, args: [...shieldArgs, '--', cmd.bin, ...cmd.args] }`. `env`, `cwd`, `stdin` and
  `logFile` stay as they are.
- Applies to: every Claude Code session on Linux/WSL whose sandbox mode is not `off` and whose `gitDirsOf(cwd)` is not
  empty. That covers shifts, working mentions, read-only chats and review runs on a card worktree; all of them make the
  common dir a write root.
- Does not apply to: the DevOps engineer outside a box (it reads and works anywhere; keep its behaviour), boxed sessions
  (`startBoxedSession`, the runner's own box), macOS (Seatbelt plants nothing), and a session with no linked worktree.
- When `shieldAvailable()` says no: log `WARN sandbox: main-clone shield unavailable (<reason>); sandbox stubs can reach
  <R> while sessions run` once per runner process and start as today (Part 2 cleans up). A config switch
  `sandbox.mainCloneShield: 'auto' | 'off'` (default `auto`), following the conventions in `config.ts`, gives the owner a
  way out.
- Stopping a session: check how `spawnSession` kills (process group or single PID). bwrap does not forward SIGTERM, so
  spawn bwrap as the group leader exactly as `claude` is spawned today and signal the group. `--die-with-parent` makes
  Claude Code die when bwrap dies. `killOrphanSessions` still finds the tree (bwrap and claude both carry
  `AOM_SHIFT_ENV_FILE`).

**No change to the deny lists** (`commonDirFence`, `COMMON_DIR_DENIED_NAMES`, `OBJECTS_DENIED`, `protectedGitPaths`,
`refFence`, `headFence`). Inside the shield every listed path still gets bound over, so the protection is byte-for-byte the
same; only the place the mount points live has moved. `commonDirFence` keeps creating `info/`, `packed-refs` and
`objects/info` when missing. Those are valid, real git state (an empty `packed-refs` is valid), not placeholders, and they
are needed so the deny stays a readable bind. Note this as the one intentional host write.

**Known limit (document in the module comment):** a file at the top of `C` that the runner replaces on the host
mid-session (for example `packed-refs` after `git pack-refs`, or `config`) can look stale through the overlay until the
session ends. `refs/` is bound live, but loose refs are only current while nothing packs them (correction found in
review): `pack-refs --all --prune`, which `gc --auto` runs and which a fetch (`maintenance run --auto`) or a commit can
start, moves the loose refs into the host's `packed-refs` and deletes the loose files. A live session then sees neither:
its own branch is gone, HEAD is unborn, and its next commit is a parentless root commit. Therefore every git the runner
starts carries `-c gc.auto=0 -c maintenance.auto=false -c gc.packRefs=false` (`GIT_HARDEN_ARGS`), agents are denied
`pack-refs`, and `packed-refs` is in the common dir's deny list, so an agent's `gc --auto` cannot rewrite it. The owner's
own `git gc` or `git pack-refs` in the main clone while sessions run is the remaining case; run it with no session on the
clone.

**Not in scope, unchanged:** `createSandboxPlaceholders` and `removeSandboxStubs` for the card worktree (`cwd`). Those stubs
live in the card's own worktree, not the main clone, and are handled at shift end already.

### Part 2: the safety net, sweeping leftovers

**New module** `apps/runner/src/git/sandbox-leftovers.ts` (or a section of `adapters/sandbox-placeholders.ts`; keep
`config-lock.ts`'s `isLockStub` as the one stub test):

```ts
export interface SweepResult { repo: string; removed: string[]; kept: Array<{ path: string; why: string }> }
/** Removes sandbox stubs from a main clone: no git command is run before the .git part is done. */
export function sweepSandboxLeftovers(repoRoot: string, opts?: { log?: (r: SweepResult) => void }): SweepResult;
```

The candidates, all relative to the repository (never a recursive walk):

- in the common dir `C`: `COMMON_DIR_DENIED_NAMES`, `SANDBOX_LOCK_NAMES` (`config.lock`, `config.worktree.lock`),
  `.mcp.json`, `objects/info/alternates`, `objects/info/http-alternates`, and `.claude/<name>` for each of the Claude Code
  control names (new constant `CLAUDE_CONTROL_NAMES`: `agents, commands, hooks, launch.json, loop.md, output-styles,
  routines, scheduled_tasks.json, settings.json, settings.local.json, skills, workflows`), then `.claude` itself if empty;
- in the work tree root `R`: `.mcp.json` and `.claude/<CLAUDE_CONTROL_NAMES>`, then `.claude` if empty;
- quarantine renames: entries of `C`, `C/.claude`, `C/objects/info`, `R` and `R/.claude` whose name matches
  `/^.+\.claude-sandbox-quarantine-[0-9a-f]{12}$/`.

The rule for each candidate (lstat, never follow a link):

| Entry | Action | Reason logged |
|---|---|---|
| regular file, size 0, no write bit, owned by the runner's uid (`isLockStub` + uid) | remove | `sandbox stub` |
| empty directory with a candidate name (`rmdirSync` fails on content) | remove | `empty sandbox folder` |
| quarantine name, empty regular file (any mode) or empty folder | remove | `sandbox quarantine, empty` |
| quarantine name, not empty | keep | `quarantined by the sandbox but not empty: inspect` |
| size > 0 (a real `MERGE_HEAD`, `.mcp.json`, ...) | keep | `not empty` |
| writable empty file (for example a real empty `FETCH_HEAD`) | keep | `writable: not a sandbox stub` |
| symlink, device, folder with content | keep | `not a plain file` / `not empty` |
| work-tree candidate tracked by git | keep | `tracked` |

The order matters for the trap "no git before the leftovers are gone". Sweep `C` first with filesystem calls only. Only
then, for the work-tree candidates, ask `git ls-files --error-unmatch` (skip the check, and keep the file, if git still
fails). Re-check `lstat` immediately before each `unlink`/`rmdir`.

**Logging:** when anything was found, one line per repository: `sandbox leftovers <repo>: removed N [<paths>]; kept M
[<path>: <why>, ...]` (info level when only removed, warn when something was kept). Nothing when clean.

**Who calls it, and the live-shift guard:**

1. **Every session end, normal or not:** `holdSandboxRepo` (`git/config-lock.ts`) already counts sandboxed sessions per
   common dir and runs `clearLockStub` when the last one releases. Replace that call with `sweepSandboxLeftovers(rootOf(C))`.
   Hold the clone for **every** Claude Code session with a linked-worktree cwd: today only shifts and working mentions take
   a hold, but read-only chats and review runs plant too. Release runs in `spawnSession`'s `onExit` `finally`, which fires on
   a normal end, `kill -9` of the agent, a crash and a timeout. Check that the supervisor's timeout and kill paths still let
   `onExit` run, and add a `finally` if any path skips it. The count is the "other shifts in use" check for the clone. The
   per-worktree `otherShiftsUse` stays as it is for the card-worktree stubs (`removeSandboxStubs`, supervisor around
   line 2407).
2. **Runner start-up, before the first scan** (`runner.ts`, around line 1781): first `killOrphanSessions(this.paths.root)`
   (move it ahead of `this.scan()` and outside the `if (store)`; it is idempotent), so no session of the earlier process is
   still using a mount point. Then sweep every clone the scan will look at (`this.opts.config.repoRoots` / the catalog's
   `localPath`s). Then `await this.scan()`. Leave the later `recoverActiveClones` where it is (its own `killOrphanSessions`
   call then finds nothing).
3. Keep `clearLockStub` in `git()`'s write path as it is.

Several shifts on one clone are safe: with the shield, nothing is shared on the host. Without it, the sweep runs only at a
hold count of 0. A stub is only ever removed when it is empty and read-only, and a real git file (lock, `MERGE_HEAD`) is
created writable, so it never matches.

### Files to change

| File | Change |
|---|---|
| `apps/runner/src/sandbox/main-clone-shield.ts` (new) | `mainCloneShieldArgs`, `shieldAvailable` (cached probe) |
| `apps/runner/src/adapters/claude-code.ts` | wrap `cmd` in the shield in `startShiftSession` and `startChatSession`; take `holdSandboxRepo` for every linked-worktree session |
| `apps/runner/src/git/sandbox-leftovers.ts` (new) | `sweepSandboxLeftovers`, `CLAUDE_CONTROL_NAMES`, quarantine regex |
| `apps/runner/src/git/config-lock.ts` | `holdSandboxRepo` release → full sweep (keep `clearLockStub` exported) |
| `apps/runner/src/runner.ts` | start-up: `killOrphanSessions` → sweep all repo roots → `scan()` |
| `apps/runner/src/config.ts` | `sandbox.mainCloneShield: 'auto' \| 'off'` (default `auto`) |
| `apps/runner/src/git/harden.ts` | comment only: the missing names are now planted inside the shield, not on the host |
| docs: `docs/RUNNER.md` sandbox section | short paragraph on the shield and the sweep |

About 350–450 changed lines with tests. Large.

### Tests

Unit (the builder runs these):

- `test/main-clone-shield.test.ts`: argument order for one and for two common dirs; a bare common dir; `keepReal`; no shield
  for the DevOps engineer, macOS, sandbox `off`, or no linked worktree; the fallback path when the probe fails (one WARN,
  the command unchanged); the wrapped `cmd` keeps `env`, `cwd` and `stdin`.
- `test/sandbox-leftovers.test.ts`, with a **fake sandbox** that plants the full incident set in a temp clone (`git init` +
  `worktree add`): the 18 empty 0444 common-dir names, `config.lock`, the `.claude/*` stubs and `.mcp.json` in `.git`,
  `objects/info/http-alternates`, `.mcp.json` in the work tree, and five `commondir.claude-sandbox-quarantine-<hex>` files.
  - normal end: two holds; the first release removes nothing; the last removes everything; afterwards `git status` and
    `git rev-parse --git-common-dir` succeed in the main clone and the worktree, and a directory listing equals the one
    taken before the plant;
  - simulated kill: a fake session whose process is killed with SIGKILL; `onExit` → release → same result;
  - start-up: fresh module state, planted clone, call the start-up step; the sweep runs before `scanAllRepos`, which then
    lists the repo normally (spy on the order);
  - guards: a real `MERGE_HEAD` (0644, content), a non-empty `.mcp.json`, `.claude/agents/` with a file inside, an empty
    writable `FETCH_HEAD`, a non-empty quarantine file, a symlink at `commondir`: all kept, with the logged reasons;
  - the sweep runs no git before `.git` is clean (a `git` spy that fails while `commondir` is empty).
- Keep green: `sandbox-placeholders.test.ts`, `sandbox-placeholders-leak.test.ts`, `sandbox-stubs-guard.test.ts`,
  `runner-v3.test.ts`, `chat-card-fence.test.ts`, `devops-card-fence-rework.test.ts`, and the config-lock tests.

Real sandbox (leave for the testers; they need real bwrap and Claude Code): `claude-sandbox-real.test.ts`,
`aom-sandbox-real.test.ts`, `gate-fixes-6-git-common-real.test.ts`. Add to the real suite: run one sandboxed command
through the shield. Assert that a listing of `C`, `C/objects/info` and `R` is identical before and after. Assert that inside
the command, writing `C/commondir`, `C/hooks/x`, `C/config`, `C/rr-cache`, `C/.claude/settings.json`, `R/.mcp.json` and
another card's `C/worktrees/<other>/HEAD` all fail, and that a commit in the card worktree still lands in the real
`objects`/`refs`.

### Acceptance criteria → design

| Criterion | How it is met |
|---|---|
| Start/end (normal, `kill -9`, runner restart) leaves nothing new; `git status` and `rev-parse --git-common-dir` work | the shield: plants live in a tmpfs that dies with the namespace. The fallback: sweep at the last release (`onExit` on any end) and at start-up after `killOrphanSessions` |
| A soak of 100 shifts, some killed, leaves no stubs or quarantine files | same; the quarantine renames also land in the tmpfs, and the sweep removes empty ones in fallback mode |
| Every protection still holds | deny lists unchanged; inside the shield each path is still bound over; real-sandbox suites plus the new assertions |
| Start-up cleans a clone with sandbox leftovers before the scan; then a normal repo | `runner.ts`: kill orphans → sweep → scan; unit test on the order |
| A non-empty file at a placeholder path is never removed | the rule table (size > 0, writable, not a plain file, tracked → keep); guard tests |
| Never removes what another live shift uses | sweep only at hold count 0, holds for every linked-worktree session; with the shield nothing is shared |
| Fake-sandbox tests (normal end, kill) assert the result and the non-empty guard | `sandbox-leftovers.test.ts` |

### Risks

- **Nested user namespaces / AppArmor** (Ubuntu's `apparmor_restrict_unprivileged_userns`): the shield must let Claude
  Code's own bwrap start inside it. The probe tries exactly that (`bwrap <shield args> -- bwrap --dev-bind / / -- true`)
  and falls back with a WARN. It could not be tried from inside this design sandbox (no namespaces there), so UAT must
  confirm it on the workstation.
- **Overlay over a lower that changes on the host**: the staleness note above. Only `refs`, `objects`, `logs` and
  `worktrees` are live, and loose refs stay loose only because nothing the runner or an agent runs packs them.
- **Clone filesystem as an overlay lower**: the probe overlays each clone root itself (cached per filesystem), so a
  clone on a filesystem overlayfs refuses (WSL drvfs under /mnt/c, fuse) falls back instead of failing every start.
- **Signals**: bwrap does not forward SIGTERM; kill the process group.
- **Fallback mode** keeps today's live-plant window (the scan can fail while sessions run). GWP-42's broken report makes
  that visible instead of silent.

### UAT

Run a few shifts and kill one (`kill -9` on the claude process, then a runner restart mid-shift). Then run `ls -la` on the
main clone's `.git`, `.git/objects/info` and work tree, run `git status`, and check the repository stays reported and cards
stay eligible. Also grep the runner log for `main-clone shield unavailable`: it must not appear on the production
workstation.
