# GWP-432: cards loop in stage investigate again (regression of GWP-264)

## Question

The loop signature of GWP-264 (`code` / `investigate`: shifts end without a report, three in ten minutes) came back on
2026-12-20, after the GWP-264 fix (commit 286b8af97, 2026-12-16) landed. Why does the fix not hold, and what is the
smallest change that stops it?

## Evidence

- The GWP-264 fix: `repairBrokenGit([home, scratch, tmp])` in `ensureSandbox`
  (`apps/runner/src/sandbox/sandbox.ts`, lines 288-323, called at line 344). It handles two shapes of a `.git`
  **directory** at an agent-folder root:
  1. no `HEAD`: removed when empty, otherwise moved to `.git.broken-<ms>`;
  2. `HEAD` present: an empty `hooks` folder is made when missing. Nothing else is checked.
- Its tests exist (the planning note missed them): `apps/runner/test/sandbox-broken-git.test.ts`, five cases through
  `ensureSandbox` (empty `.git`, `.git` with content and no `HEAD`, `HEAD` without `hooks`, valid repository, `.git`
  file and symlink).
- Ledger, after the fix landed (cards GWP-424/GWP-426, 2026-12-19/20):
  - 8dce20ed: the planner shift of GWP-426 failed with bwrap pointing at **`.../scratch/.git/config`**, not at
    `hooks`; the planner's working folder is its scratch folder.
  - 7fcc07ff: the investigator scratch of GWP-424/GWP-426 is in the same state.
  - e4d26d1a (host check): agent scratch folders held a `.git` "skeleton" (`branches`, `info`, `modules`,
    `remotes`, `worktrees`, `commondir`, `config.worktree`; no `HEAD`, no `hooks`, no `config`). These are the names
    Claude Code makes itself while it builds its sandbox; it never makes `hooks` or `config`.
- Claude Code 2.1.332 (the installed binary): inside a git dir it protects `hooks`, `config`, `config.lock`,
  `config.worktree`, `config.worktree.lock`, `commondir`, `remotes`, `branches`, `info`, `objects/info/*` and
  `worktrees`. `hooks` and `config` are always bound by path (a missing one needs a bwrap mount point); the lock files
  and the other names are pre-created by Claude Code or "denied as written" without a mount point.
- Why the folder is read-only for bwrap: when the shift's working folder is the scratch folder (no worktree:
  `supervisor.ts` line 1935, `let cwd = sandbox.scratch`), the runner adds the deny rule
  `Edit(<cwd>/.git/**)` (`claude-policy.ts` line 1062). Claude Code turns Edit deny rules into sandbox write denies,
  so an existing `scratch/.git` is bound read-only, and a protected name missing inside it cannot be created:
  `bwrap: Can't create file at .../scratch/.git/<name>: Read-only file system`. Every Bash call of the session fails,
  `aom design` / `aom investigate` can never run, and the shift ends without a report.

## Findings

1. **The cause of the regression is a shape the repair keeps: a `.git` with `HEAD` but without `config`.** That is
   exactly what a `git init` (or `git clone`) in the scratch root leaves inside Claude Code's sandbox: git writes
   `HEAD` (and `refs/`, `description`, `info/`) before `config`, and the sandbox denies the write of `.git/config`
   (and of `config.lock`, which git uses to write it), so `git init` stops after `HEAD`. The GWP-264 repair sees
   `HEAD`, adds `hooks` and keeps the folder; the next session then fails on the next missing mount point,
   `config` (the GWP-426 error). The repair runs at the start of each shift, so the folder is never fixed and every
   shift of that agent fails: the loop is back.
2. **The `hooks` errors of GWP-264 are fixed** (the shift starts with `hooks` in place); only the error moved from
   `.git/hooks` to `.git/config`. The loop signature does not show the path, so it looks like the same bug.
3. **The lock-file hypothesis of the planning note does not hold.** `config.lock` and `config.worktree.lock` are not
   bound when they are missing in a writable root (Claude Code denies them "as written" and cleans them up after each
   command); the runner makes them only for a read-only worktree, and that is right. Creating a `config.lock` in a
   repository would also stop every later `git config` write. Not part of the fix.
4. **A `.git` made during a shift** is not repaired until the next shift starts. That costs at most the one shift that
   made it (the agent cannot remove it: `rm` goes through the same failing sandbox). With finding 1 fixed, the next
   shift starts clean, so no loop. Not changed here (it would need a watcher or a repair between Bash calls).
5. Server side (`applyShiftEnded`, `loopBreakerPlan`, `detectLoops`): behaves as designed; no change.

## Options

| Option | What | Verdict |
|---|---|---|
| A. Keep a `.git` at an agent-folder root only when it is a repository git made completely: `HEAD` **and** `config` exist; anything else is removed when empty, otherwise moved aside | One more condition in `repairBrokenGit` | **Recommended.** Removes every half-made shape (the `config` error and any later name) instead of patching names one by one; nothing with content is deleted; a complete repository is kept as before. |
| B. Create an empty `config` (and `hooks`) in a `.git` with `HEAD` | Make the missing mount points | Works for `config` today, but turns a failed `git init` into a repository that looks valid and still lacks `objects`; the next protected name Claude Code adds breaks it again. |
| C. Do not add `Edit(<cwd>/.git/**)` when the working folder is the scratch folder | No read-only bind, no failure | Wider change in the security policy (a sandboxed command could write hooks of a scratch repository); out of scope for a minimal fix. |
| D. Repair also during the shift | Watcher or per-command check | Larger, and finding 4 shows it is not needed to end the loop. |

## Design (option A)

### Where

`apps/runner/src/sandbox/sandbox.ts`, `repairBrokenGit` only. No new module, no new call site, no change to
`ensureSandbox`'s signature, the policy, the placeholders or the server.

### Behaviour

```ts
/**
 * A `.git` folder at the root of an agent folder that git did not finish (no HEAD, or no config: a `git init` or clone
 * the sandbox cut off, or the names Claude Code makes itself) makes Claude Code's sandbox fail every Bash call: it binds
 * `.git` read-only and must create `hooks` and `config` mount points inside it. Best effort, never throws: such a `.git`
 * is removed when empty or moved aside; a complete repository without `hooks` gets an empty one.
 * Files and symlinks are left alone; git is never run.
 */
async function repairBrokenGit(roots: string[], log?: Logger): Promise<void> {
  for (const root of roots) {
    const dotGit = join(root, '.git');
    try {
      const st = await lstat(dotGit).catch(() => null);
      if (!st || !st.isDirectory()) continue;
      const has = (n: string) => lstat(join(dotGit, n)).then(() => true, () => false);
      const complete = (await has('HEAD')) && (await has('config'));
      if (!complete) {
        // unchanged: rmdir when empty, else rename to `${dotGit}.broken-${Date.now()}` and log
      } else {
        await mkdir(join(dotGit, 'hooks'), { recursive: true });
      }
    } catch (e) { /* unchanged */ }
  }
}
```

Notes for the builder:

- Only the condition changes (`!hasHead` becomes "not HEAD and config"); the remove / move-aside / log code stays.
  Update the doc comment as above (it must say why `config` counts).
- `lstat` only: a `config` or `HEAD` symlink counts as present and is never followed; a `.git` symlink or `.git` file
  is still skipped.
- Do not create `config`, `config.lock` or `config.worktree.lock` anywhere (finding 3, option B).
- Log text for the moved case may say why ("no HEAD or config"); keep it one line.

### Data model / API

None.

### Risks

- An agent that kept a repository without `config` at its scratch root loses it from that place: it is moved to
  `.git.broken-*` with its content, never deleted; the scratch retention prune removes it after its age limit.
  A repository git made completely always has `config`, so a working repository is never moved.
- A `.git` made during a shift still breaks the rest of that one shift (finding 4); the next shift starts clean.
- The behaviour of a **complete** repository at the scratch root inside Claude Code's sandbox was not run here (this
  sandbox cannot start bwrap). The optional real-sandbox case below covers it on a host where it can run.
- `apps/runner` in Guildwise-Cloud (`core/apps/runner`) has its own copy of the sandbox code; not changed here.

## Acceptance criteria mapping

| Criterion | How the design meets it |
|---|---|
| The failure no longer happens | Before every shift, chat, delegate and role smoke, `ensureSandbox` now moves aside the half-made `scratch/.git` (HEAD, no `config`) that kept failing on `.git/config`; with no `.git` there, Claude Code needs no mount point inside a read-only folder and Bash works. The scratch folders already in this state are fixed on their agent's next shift. |
| A regression test reproduces the bug without the fix and passes with it | New case in `apps/runner/test/sandbox-broken-git.test.ts` (below, case 1): on the base commit the `.git` survives `ensureSandbox` (only `hooks` is added), so the test fails; with the fix it passes. |

### Tests (unit, `apps/runner/test/sandbox-broken-git.test.ts`, all through `ensureSandbox`)

1. **Regression (new):** `scratch/.git` with `HEAD`, `description` and an empty `refs/heads`, no `config` (what a
   cut-off `git init` leaves) -> after `ensureSandbox` there is no `scratch/.git`; a `scratch/.git.broken-*` holds
   `HEAD` and `description` unchanged.
2. **New:** the same with `HEAD` and `hooks` but no `config` (the state after the GWP-264 repair) -> moved aside.
3. **Update** "adds hooks to a repository that has HEAD but no hooks": the fixture also gets a `config` file
   (`[core]\n\trepositoryformatversion = 0\n`); expect `hooks` added, `HEAD` and `config` unchanged, nothing moved.
4. **Update** "leaves a valid repository ... untouched": the fixture gets `HEAD`, `config` and `hooks`; expected
   entries `['HEAD', 'config', 'hooks']`.
5. Existing cases (empty `.git`, no `HEAD` with content, `.git` file, `.git` symlink, idempotent, `home` covered):
   unchanged.

Optional, not needed for the criteria (skipped where `claude` or a working bwrap is missing):
`apps/runner/test/claude-sandbox-real.test.ts`, a builder run with `cwdKind: 'scratch'` and the scrub on, after making
`HEAD` and `description` (no `config`) in the agent's `scratch/.git` and calling `ensureSandbox` again in `before`;
expect `PROBE-OK` and no `Can't create file` (on the base commit it should fail on `.git/config`).

Run: `apps/runner/test/sandbox-broken-git.test.ts`, `sandbox.test.ts`, `sandbox-placeholders.test.ts`,
`sandbox-leftovers.test.ts` (unit). No integration or E2E suites.
