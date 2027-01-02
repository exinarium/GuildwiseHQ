# GWP-264: cards loop in stage investigate: shifts keep ending without a result

## Question

Two cards (GWP-247 and GWP-263) failed three times each in stage investigate (workflow code) within ten minutes and were
parked by the loop breaker. Why did every shift end without a report, and what fix stops it?

## Evidence

The owner's answer on the card thread (taken from the loop desk alerts and the shifts' last output):

- GWP-247, alert 09:35:25 UTC, and GWP-263, alert 09:36:07 UTC: "keeps failing: 3 shifts in 10 minutes", each shift
  ended without a report.
- The last output was the same for both: **every** Bash command failed before it started, even `true` and `echo ok`,
  with `bwrap: Can't create file at …/scratch/.git/hooks: Read-only file system`.
- The agent's `scratch/.git` was an **empty folder** (no `HEAD`). Another agent's scratch folder is in the same state
  now, so the next shift of that agent will fail the same way.

## Findings

1. **What breaks.** Claude Code's sandbox (bubblewrap, with the subprocess scrub that is on by default since runner
   1.10.0) protects the git control paths inside a `.git` **directory** it finds in a writable root or the working
   folder (`.git/hooks`, `.git/config`, `.git/config.lock`, ...). It binds the `.git` folder read-only and then binds over
   each protected name; a protected name that does not exist must first be created as a mount point. Inside a read-only
   `.git` that creation fails, and bubblewrap aborts the whole command. This is the same failure class the runner already
   handles for a read-only worktree (`apps/runner/src/adapters/sandbox-placeholders.ts`: missing dotfiles are created as
   placeholders before the session) and for missing names in the shared git dir (`commonDirFence` in
   `apps/runner/src/git/harden.ts` makes `info` and `packed-refs` first). Nothing does it for the agent's own
   folders (`scratch`, `home`, `tmp`).
2. **Why the agent's scratch.** The scratch folder (`<data dir>/agents/<id>/scratch`) is always a write root of the
   session and is the shift's working folder when the shift has no worktree (`apps/runner/src/shifts/supervisor.ts`
   ~1892, `let cwd = sandbox.scratch`). It survives between shifts; the retention prune
   (`apps/runner/src/sandbox/scratch.ts`) only removes entries older than three days. So once an empty `.git` appears
   there, **every** later session of that agent (shift or chat) fails on its first Bash call until a person removes it.
   The agent cannot remove it itself: `rm` goes through the same failing sandbox.
3. **How the empty `.git` got there** is not established (most likely a `git init` or `git clone` into the scratch root
   that the sandbox cut off before `HEAD` was written; the runner never makes a `.git` in scratch: the only runner-made
   clone lives under the DevOps request folder). The fix does not depend on it: the runner repairs the folder before each
   session, whatever made it.
4. **Why it shows up as a loop.** With no working shell the agent cannot run `aom design` / `aom investigate`, so the shift
   ends without a report. `applyShiftEnded` (`apps/server/src/commands/shifts.ts`) records that correctly as a failed
   shift, and `loopBreakerPlan` (`apps/server/src/commands/loop-breaker.ts`) counts it and parks the card after three.
   The server, the loop thresholds, the report command (`investigationReport` in `apps/runner/src/aom/aom-cli.ts`) and
   `ShiftSupervisor.onReportResult` all behave as designed; none of them is the cause.

## Options

| Option | What | Verdict |
|---|---|---|
| A. Repair the agent's write roots in `ensureSandbox` | Before every session, a `.git` **folder** at the root of `scratch`, `home` or `tmp` that is not a repository (no `HEAD`) is removed when empty, or moved aside when not; a repository there that lacks `hooks` gets an empty `hooks` folder (the mount point). | **Recommended.** One seam: `ensureSandbox` is called for every shift (supervisor), chat (chat.ts), delegate and role smoke, for every runtime. Self-healing: the folders already broken on this workstation are fixed on the next shift. Pure filesystem, a few lines, easy to unit test. |
| B. Same repair inside the Claude Code adapter (next to `createSandboxPlaceholders`) | As A, but only for Claude Code sessions, in two places (shift and chat start). | Works, but two call sites instead of one, and the scratch belongs to the agent, not the runtime. |
| C. Deny writes to `scratch/.git` in the policy | Stop the agent making a `.git` there. | Wrong direction: an agent may legitimately `git clone` into scratch; and a deny of a missing path is itself a mount point that can fail. |
| D. Change the server: do not count a shift whose shell never worked | | Hides the symptom; the card would retry forever instead of being parked. The loop breaker did the right thing. |

## Recommendation and design (option A)

### Where

- `apps/runner/src/sandbox/sandbox.ts`, `ensureSandbox`: after the `mkdir` of `home`, `configDir`, `scratch` and `tmp`,
  call the new helper for `[sb.home, sb.scratch, sb.tmp]`, logging what it did through `opts.log?.warn` (absent: stderr,
  like `ensurePnpmLockDirs`). Never throws (best effort, like the rest of the sandbox preparation).
- The helper (new, exported, small): in `apps/runner/src/sandbox/sandbox.ts` or a new
  `apps/runner/src/sandbox/broken-git-dir.ts`.

### Helper behaviour

```ts
/**
 * Claude Code's sandbox binds a `.git` folder in a writable root read-only and then mounts over `hooks`, `config`, ...
 * inside it; a name that is missing cannot be created there and every Bash call of the session fails
 * ("bwrap: Can't create file at <root>/.git/hooks: Read-only file system"). Repairs `<root>/.git` before a session.
 */
export function repairSandboxGitDirs(roots: readonly string[]): string[] /* what was done, for the log */ {
  for (const root of roots) {
    const g = join(root, '.git');
    // lstat; missing, a symlink, or not a directory (a worktree's `.git` file): leave it alone
    // no HEAD (lstat(join(g, 'HEAD')) fails): not a repository git would use
    //   - empty: rmdirSync(g)                                      -> "removed an empty .git from <root>"
    //   - not empty: renameSync(g, join(root, `.git.broken-${Date.now()}`)) -> "moved a broken .git aside in <root>"
    //     (the scratch retention prune removes it after its age limit; nothing is deleted that has content)
    // HEAD present (a repository): if `hooks` is missing, mkdirSync(join(g, 'hooks'))  (an empty folder: the mount point)
    // every step in its own try/catch; never follows a symlink, never runs git
  }
}
```

Notes for the builder:

- Use `lstatSync` throughout (a `.git` symlink, or a `HEAD` symlink, is never followed; a `.git` symlink is left alone).
- Only the `.git` directly under each root; no walk. Nested clones (`scratch/foo/.git`) are not write roots and are
  not affected.
- Do not touch the worktree (`cwd` when it is a card worktree): its `.git` is a file and is already handled by the policy.
- `config` in a repository is not created: git always writes it, and creating one would change a repository's behaviour.
  The `hooks` folder is empty and inert (git runs no hook from an empty folder).
- No server change, no change to the loop breaker, the thresholds or the backoff.

### Data model / API

None. No settings, no protocol change.

### Risks

- An agent that kept a deliberately broken `.git` in scratch loses it: removed only when empty, otherwise moved aside,
  never deleted. Acceptable.
- Another session of the same agent running while the repair renames a no-`HEAD` `.git`: that session was already
  failing on every Bash call; a repository with `HEAD` is never moved.
- Other runtimes (Codex, Gemini, OpenCode) also call `ensureSandbox`; the repair is harmless for them.
- The Guildwise-Cloud copy of the runner (`core/apps/runner`) has the same `ensureSandbox`; per the card it is not
  changed here. A follow-up there may be worth a backlog suggestion once this lands.

## Acceptance criteria mapping

| Criterion | How the design meets it |
|---|---|
| The failure no longer happens | Every session start goes through `ensureSandbox`, which now removes the empty `scratch/.git` (and repairs the other shapes) before Claude Code builds its sandbox, so bubblewrap never needs to create a mount point inside a read-only `.git`. The scratch folders already broken on this workstation are fixed on their agent's next shift. |
| A regression test reproduces the bug without the fix and passes with it | `apps/runner/test/sandbox-git-repair.test.ts` (new): calls `ensureSandbox` (real `runnerPaths` under a temp root) after making `agents/<id>/scratch/.git` as an empty folder, and asserts `scratch/.git` no longer exists. On the base commit it fails (the empty folder survives `ensureSandbox`); with the fix it passes. |

### Tests (unit, `apps/runner/test`)

Through `ensureSandbox` (the seam, so the test fails on the base commit):

1. **Regression:** empty `scratch/.git` -> gone after `ensureSandbox`.
2. `scratch/.git` with content but no `HEAD` (for example a `description` file) -> moved to `scratch/.git.broken-*`,
   content intact; no `scratch/.git`.
3. A repository in scratch with `HEAD` but no `hooks` (`git init --template=` makes exactly that) -> `hooks` exists
   afterwards; `HEAD` and `config` unchanged.
4. A valid repository (`git init`) in scratch -> untouched (same inode, same entries).
5. `scratch/.git` as a file (`gitdir: ...`) and as a symlink -> untouched.
6. The same empty `.git` in `home` -> gone (all three roots are covered).
7. `ensureSandbox` called twice -> idempotent, no error.

Optional, real-sandbox confirmation (skipped where `claude` or a working `bwrap` is missing, like the existing cases):
in `apps/runner/test/claude-sandbox-real.test.ts`, a case that makes an empty `.git` in the agent's scratch **before**
`ensureSandbox` and then runs `echo ok` with the scrub on and `cwdKind: 'scratch'`; expect `ok` and no
`Can't create file`. `runBashAs` calls `ensureSandbox` before its `before` hook, so this needs a small hook that runs
before it (or a second `ensureSandbox` call). Not required for the acceptance criteria.

Run: the new test file plus `apps/runner/test/sandbox-placeholders.test.ts`, `sandbox-caches.test.ts` (unit parts) and
the scratch prune tests. No integration or E2E suites.
