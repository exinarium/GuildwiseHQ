# Runner tests: move the `~/.cache/aom-runner-tests` folders under the `~/.aom-test` sweep

## Question

Seven runner suites make temp folders under `~/.cache/aom-runner-tests` with `mkdtempSync` and no owner pid file. A killed
run leaves them behind, and the stale sweep for `~/.aom-test` (from the earlier temp-folder work, see
`docs/investigations/GWP-56-9-runner-tests-stop-leaking-temp-folders-into-the.md`) does not cover them. The card asks:

1. Why are these folders 0755?
2. Should they move under `~/.aom-test` (option a), or stay where they are with an owner pid file and the same sweep
   (option b)?

## Findings

### Where the folders are made

All seven suites have their own copy of the same helper: `mkdirSync(~/.cache/aom-runner-tests, {recursive, mode: 0o700})`,
then `mkdtempSync(<base>/<prefix>)`, then their own `afterAll` with `rmSync`.

| Suite | Helper (line) | chmod 0755 | Reaches the real box (bubblewrap)? |
|---|---|---|---|
| `p3-outside-writes.test.ts` | `ceilingRoot()` (33-40) | folder, line 37 | No. `BoxScripted extends ScriptedAdapter` |
| `gate-fixes-5-supervisor.test.ts` | `ceilingRoot()` (33-40) | folder, line 37 | No. `GuardedBox extends ScriptedAdapter` |
| `gate-fixes-6-supervisor.test.ts` | `ceilingRoot()` (33-40) | folder, line 37 | No. `ScriptedAdapter` |
| `p8-always-writes.test.ts` | `nonTmp(prefix)` (47-54) | folder, line 51 | Yes, `p8-home-` in `describe.skipIf(!bwrapOk)` 'p8 R1b' (line 207). The other prefixes go to the scripted runner |
| `p3-outside-writes-box.test.ts` | `nonTmpHome()` (26-32) | home in `outerRun` line 69, each ceiling root line 79 | Yes, `ClaudeCodeAdapter` with `sandbox: 'required'` |
| `gate-fixes-5-box.test.ts` | `nonTmpHome()` (27-33) | home line 68, roots line 78 | Yes |
| `gate-fixes-6-box.test.ts` | `nonTmpHome()` (26-32) | home line 67, roots line 77 | Yes |

`p3-outside-writes-hook.test.ts` makes no such folder. `harness.ts`, `helpers.ts`, `scripted-adapter.ts` and
`vault-fixtures.ts` do not use the path either. No other file in the repository uses `aom-runner-tests` except the GWP-56
report.

### Why outside `/tmp`

The code comments give the reason. Every box has a writable tmpfs at `/tmp`, and the guard treats `/tmp`, `tmpdir()` and
the agent tmp root as the session's own folder (`deleteRoots`/`writeRoots`). A ceiling root or a test home there would hide
the very thing these tests check: a write that has to land on the real disk. So the folders have to live in the account
home. That is the same rule `bin-home.ts` already follows under `~/.aom-test`.

### Why 0755: no access rule needs it

The code does not say why, and neither commit that added the chmods explains it (`ce72ab44`, `7fea55f9`, `aab1e602`). I
checked every path that could need it:

1. **Another account reading the folder.** That is impossible today. Each helper makes the parent
   `~/.cache/aom-runner-tests` with mode 0700, so a 0755 child under it was never reachable by another user. `~/.aom-test`
   is 0700 too (`ensureHomeTestRoot` forces that), so the move changes nothing for other accounts.
2. **The box's own process.** `harnessBwrapArgs` (`src/sandbox/harness-sandbox.ts:133`) uses `--unshare-user` with no
   `--uid`/`--gid`, so the box runs as the same uid. bubblewrap makes the binds as that uid. Inside the box, the parents of a
   bind target are directories on the box's own tmpfs root, so their modes on the host do not matter. The fake runtime
   binary of these same box suites already lives in a 0700 folder under 0700 `~/.aom-test` (`binHome()`, GWP-56), and the
   box runs it fine.
3. **Product checks on folder modes.** The only mode checks on these paths refuse folders that are writable by group or
   others (`mode & 0o022`): `grantPrecheck` and `openGrantFolder` in `src/box/folder-check.ts:248,320`, and
   `src/policy/startup.ts`. 0700 and 0755 both pass. No check needs read or execute bits for others (I grepped `src` for
   `mode & 0o…`).
4. **Deny lists.** `alwaysPathRefusal`, `pathGrantRefusal`/`PATH_GRANT_DENY_REL` and `HOME_SECRET_ENTRIES` name neither
   `.cache` nor `.aom-test`, so a ceiling root under either one is treated the same way. **No change to `apps/runner/src`
   is needed** (this answers the planning note's open question).

**Conclusion:** the 0755 is not an access need. It makes the test home and the ceiling roots look like a real home or
`/srv/app` folder (0755, not writable by others). In the box suites it is part of the setup the box sees, so we keep it
there. The card asks us not to weaken the box suites, and an agent sandbox cannot run them, because nested bubblewrap fails
with "No permissions to create a new namespace". In the suites that never start a real box, nothing besides the test
process reads the folder, so they go to 0700.

### The current sweep

`tmp-root.ts` has `makeHomeTemp(prefix, root)`, which makes a 0700 folder with `.owner-pid` set to the vitest main pid
(`AOM_TEST_RUN_PID`). It also has `ownerAlive`, `sweepStaleHomeTemps(root, now)` and `removeHomeTempsOwnedBy(pid, root)`.
`global-setup.ts` sweeps `~/.aom-test` before the workers fork and removes this run's folders at teardown and on `exit`.
`bin-home.ts` `homeTemp(prefix)` wraps `makeHomeTemp` with a per-file `afterAll` that is registered at import.

`sweepStaleHomeTemps` removes a child only when **both** of these hold: it is older than 6 h, **and** its owner is missing,
unreadable or dead. GWP-56 decided this on purpose (its report, "Pid namespaces"). A run inside a sandbox with its own pid
namespace writes a pid that only means something in that namespace. Another run can read that pid as dead while the first
run is still going. The 6 h age is what protects that live run.

## Options

| | (a) Move under `~/.aom-test` with `homeTemp` | (b) Keep `~/.cache/aom-runner-tests`, add the pid file, sweep that root too |
|---|---|---|
| Pid file and sweep code | Reused as is. Nothing new | Reused, but the sweep runs on a second root, plus a second teardown call and exit hook |
| Teardown | `bin-home.ts`'s `afterAll` and the run teardown already do it | Needs `removeHomeTempsOwnedBy(pid, cacheRoot)` in teardown and in the exit handler |
| Duplicated helpers in 7 suites | Replaced by one shared helper | Still 7 copies, each adding a pid file, or a new helper anyway |
| Paths the box sees | One fixed home folder in place of another. Shorter (better for the 108-byte socket limit) | Unchanged |
| Needed by product code? | No (see finding 4) | No |
| Old leftovers in `~/.cache/aom-runner-tests` | Swept once by the same sweep, and the folder goes when it is empty and idle | Swept |

## Recommendation: option (a)

Move every folder to `~/.aom-test` through `homeTemp()` from `bin-home.ts`. Keep the 0755 chmod only in the suites that
reach the real box. Stop creating `~/.cache/aom-runner-tests`. Clean up what older runs left there with the same sweep
function, then remove the folder once it is empty and idle.

### Sweep rule: keep the 6 h age (a deliberate reading of the card)

The card says (req. 3) that the sweep removes a folder "only when its owner pid is no longer alive". That is a necessary
condition, and it still holds. Acceptance criterion 3 ("run again: the sweep removes those leftovers") reads as if a dead
owner should mean removal right away. **This design keeps GWP-56's rule unchanged** (dead or missing owner **and** older
than 6 h), for four reasons:

- The card also says "GWP-56 behaviour unchanged" and "no second implementation".
- Removing on a dead pid alone would delete the live folders of a run in another pid namespace. Agent and CI sandboxes
  use pid namespaces. That would break the card's own concurrency requirement.
- What a killed run leaves is still removed by the first run that starts 6 h or more later. The kill test shows this by
  backdating the leftovers (see "Kill test" below). The unit test covers the live-pid and dead-pid cases with an injected
  clock.
- If the owner wants removal right away, it is a two-line change in `sweepStaleHomeTemps`. The safe way to do it is to
  write the pid namespace inode next to the pid, which changes the pid file format. That is out of scope here.

## Design

Only test code changes, all under `apps/runner/test/`. No change to `apps/runner/src`.

### 1. `test/tmp-root.ts`: clean up the old cache root (no new pid or sweep logic)

Add one small function that calls the existing sweep. Suggested code (the builder owns it):

```ts
/**
 * Before GWP-85 seven suites made their folders in `~/.cache/aom-runner-tests` (no owner file). They now live under
 * `~/.aom-test`; globalSetup sweeps what older or killed runs left there with the same rule, then removes the folder
 * when it is empty and nothing changed in it for 6 h (a run of an older checkout may still be using it).
 */
export const legacyCacheRoot = (): string => join(userInfo().homedir, '.cache', 'aom-runner-tests');

export function sweepLegacyCacheRoot(root: string = legacyCacheRoot(), now: number = Date.now()): void {
  let idle = false;
  try {
    const st = lstatSync(root);
    const me = uid();
    if (!st.isDirectory() || (me !== undefined && st.uid !== me)) return; // a link, a file or not ours: never touched
    idle = now - st.mtimeMs >= HOME_STALE_MS; // read BEFORE the sweep: removing children bumps the mtime
  } catch {
    return; // missing
  }
  sweepStaleHomeTemps(root, now);
  if (!idle) return;
  try {
    rmdirSync(root); // never recursive: ENOTEMPTY (a young or live child) keeps it
  } catch {
    /* not empty or busy: a later run tries again */
  }
}
```

Rules this keeps:

- It works only on `~/.cache/aom-runner-tests` and its direct children. It never touches `~/.cache` or anything else.
  `homeChildren` already refuses links, files, other owners and children whose real path leaves the root.
- Old leftovers have no owner file, so the GWP-56 rule applies to them: older than 6 h means removed, younger means kept.
  That protects a run of an older checkout (another worktree on the same host) that still writes there.
- The folder itself is removed only when it is empty and was idle for 6 h before the sweep. `rmdirSync` never recurses.

### 2. `test/global-setup.ts`

After `sweepStaleHomeTemps();`, add `sweepLegacyCacheRoot();` with an updated comment. Change nothing at teardown: the
run's own folders are under `~/.aom-test` and are already removed by `removeHomeTempsOwnedBy(process.pid)`.

### 3. `test/bin-home.ts`

No logic change. `homeTemp(prefix)` already does everything the suites need: a 0700 folder under `~/.aom-test`, the owner
pid file, removal in a per-file `afterAll` registered at import, and removal by the run teardown or the next sweep as a
fallback. Update the doc comment so it says the folder is also used for the test homes and ceiling roots that must be
outside every temp root. It is fine to add a small wrapper there, for example `nonTmpHome(prefix, mode?)`, if the builder
prefers one call per suite. In that case the 0755 reason goes in its comment.

### 4. The seven suites

In each one, drop the local `homes`/`roots`/`made` array, the `mkdirSync(base, …)`/`mkdtempSync` lines and the suite's
own `afterAll` removal, and call `homeTemp(prefix)` from `./bin-home.ts` instead. Keep the prefixes (`p3w-root-`,
`gf5-root-`, `p8-home-`, …) so leftovers are easy to identify.

| Suite | New helper body | Mode |
|---|---|---|
| `p3-outside-writes.test.ts` | `return homeTemp('p3w-root-')` | **0700** (drop the chmod). Comment: never reaches a real box, only this process reads it |
| `gate-fixes-5-supervisor.test.ts` / `-6-` | `return homeTemp('gf5-root-')` / `'gf6-root-'` | **0700**, same comment |
| `p8-always-writes.test.ts` | `const d = realpathSync(homeTemp(prefix)); chmodSync(d, 0o755); return d;` | **0755 kept**. The helper also feeds the real inner box (`p8-home-`) |
| `p3-outside-writes-box.test.ts`, `gate-fixes-5-box.test.ts`, `gate-fixes-6-box.test.ts` | `return homeTemp('p3w-home-')` etc. `outerRun` keeps `realpathSync(...)` and the existing `chmodSync(home, 0o755)` and `chmodSync(join(home, r), 0o755)` | **0755 kept** |

Imports: `p3-outside-writes.test.ts` and the two supervisor suites add `import { homeTemp } from './bin-home.ts'`. The box
suites and p8 already import `binHome` from there. Remove imports that are no longer used (`mkdtempSync`, `rmSync`,
`userInfo`, `chmodSync`) so Biome stays green.

**The comment to put where the folder is made** (needed by the acceptance criteria), adapted per suite:

```ts
/**
 * Outside every temp root: each box has its own tmpfs at /tmp and the guard treats /tmp as the session's own, so a folder
 * there would hide the write to the real disk this suite checks. It lives under ~/.aom-test (0700, owner pid file,
 * removed after the file, swept after a killed run). Mode 0755: not an access need (the parent is 0700 and the box runs
 * as the same uid; the runner only refuses folders writable by others). It keeps the home and ceiling roots the box sees
 * shaped like a real home or /srv folder, as before.
 */
```

For the 0700 suites: "Mode 0700: no box or other process reads it; it used to be 0755 for no access reason."

`.owner-pid` inside the test home and ceiling roots does no harm. No assertion lists the top of a home or root:
`readdirSync` is used only on `config/…` and on `secret/` subfolders, and T2 checks named targets.

### 5. `test/home-temp-sweep.test.ts`: unit tests

Keep the existing cases (dead-pid folder removed, live-pid folder kept, missing owner follows the age rule, symlinks never
followed) and add a `describe('sweepLegacyCacheRoot')` block that uses the same `base`/`root` fixture and `child()`
helper:

1. An old child with no owner file and an old child with a dead owner are removed. A young child with no owner and an old
   child with a live owner (`process.pid`) are kept.
2. The root goes when it ends up empty and was idle for 6 h or more before the sweep (backdate the root with `lutimesSync`
   **after** creating its children). The root stays when a child is kept, and it stays when the root's own mtime is
   recent.
3. A symlink as the root does nothing, and a missing root does not throw.
4. A file outside the root (a sibling of `root` under `base`) is never touched.
5. A source guard for acceptance criterion 2: read every `test/**/*.ts` file and expect that only `tmp-root.ts` contains
   `aom-runner-tests`. That stops a new suite from making folders there again.

Optional, if cheap: a live-pid versus dead-pid pair under `~/.aom-test` via `makeHomeTemp('x-', root)` plus a backdated
mtime. The existing case 1 and case 2 already prove this.

## Acceptance criteria → design

| Criterion | How the design meets it |
|---|---|
| Comment and PR say why 0755 (or that it is now 0700) | Section 4 comment in each suite. The PR text reuses "Why 0755" above: no access need; kept in the 4 box-reaching suites, 0700 in the 3 scripted suites |
| No folder directly under `~/.cache/aom-runner-tests` without a pid file | Every folder moves to `~/.aom-test` via `makeHomeTemp` (pid file in the GWP-56 format). Source guard test (5.5) |
| Kill test: leftovers exist, the next run's globalSetup removes them | The leftovers are in `~/.aom-test/<prefix>XXXXXX`, each with `.owner-pid` naming the dead vitest pid. The next run sweeps them once they are 6 h old (see the sweep rule). The manual test backdates them |
| The sweep never removes a live-pid folder (unit test) | Existing `sweepStaleHomeTemps` cases plus 5.1 |
| After a normal full run, both folders are empty or gone | Per-file `afterAll` in `bin-home.ts`, plus `removeHomeTempsOwnedBy` at teardown, empties `~/.aom-test` (GWP-56). Nothing creates `~/.cache/aom-runner-tests` any more, and the legacy sweep empties it and then removes it |
| The listed suites and the rest of the runner suite pass | Only the helper bodies change. The paths the box sees keep the same shape and modes |

## Manual checks for the tester (on a real Linux runner host with bubblewrap)

The agent sandbox cannot run the box suites, because nested bubblewrap fails, so `bwrapOk` is false and those tests skip.
It may also be unable to write the account home's `~/.aom-test`, since the tests use the passwd home and not `$HOME`. The
box-suite runs and the kill test belong on a real host or in CI.

1. **Before:** `ls -la ~/.cache/aom-runner-tests ~/.aom-test`.
2. **Kill test:** run `pnpm -C apps/runner exec vitest run test/p8-always-writes.test.ts test/gate-fixes-5-box.test.ts`
   and send `kill -9 <vitest main pid>` halfway. `ls -la ~/.aom-test` then shows `p8-*`/`gf5-home-*` folders, each with
   `.owner-pid` naming the dead pid. Backdate them with `touch -d '7 hours ago' ~/.aom-test/<each>`, start a new run, and
   check that they are gone before the suites start and that the run passes. Without the backdate they are kept, which is
   the GWP-56 rule.
3. **Old root:** `mkdir -p ~/.cache/aom-runner-tests/old-x && touch -d '7 hours ago' ~/.cache/aom-runner-tests/old-x ~/.cache/aom-runner-tests`.
   After one run, `old-x` and the folder itself are gone.
4. **Concurrency:** start two runs of `gate-fixes-5-box.test.ts` at once. Both pass, and neither run removes the other's
   folders (each has its own owner pid, and young folders are never swept).
5. **Full run:** `pnpm -C apps/runner test`. Afterwards `~/.aom-test` is empty and `~/.cache/aom-runner-tests` is absent.
   Put the before and after listings in the PR.

## Risks

- **Box suites cannot be checked in an agent sandbox.** The change to them is a mechanical swap of the helper body.
  Tester or CI must run them on a host with bubblewrap.
- **Concurrent runs of an older checkout** keep writing to `~/.cache/aom-runner-tests`. The 6 h age rule and the "idle for
  6 h" condition on `rmdir` protect them.
- **Pid namespaces.** Covered by keeping the GWP-56 age rule (see the sweep rule section).
