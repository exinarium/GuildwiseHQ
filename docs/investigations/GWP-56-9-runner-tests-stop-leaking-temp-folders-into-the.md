# Runner tests: stop leaking temp folders into the account home

## Question

Some runner tests make their temp folders in the account home on purpose, because the bare-binary rule refuses a binary under `/tmp`, the system tmp, the agent tmp root or the runner data root. Those folders pile up: the devbox home held 7,941 of them. The question is how to keep them under one parent, `~/.aom-test/` (mode 0700), create them lazily, and have the next run clean up after a killed run. This is test code only.

## Findings

### 1. Why the folders leak (confirmed with a small vitest 4.1.12 probe)

| Leak | Cause | Evidence |
|---|---|---|
| `.aom-test-bin-*` (by far the most) | `binHome()` registers its `afterAll` **the first time it is called**. Every caller calls it from inside a running test, and vitest silently drops an `afterAll` registered during a test: `getCurrentSuite()` falls back to the default collector, whose hooks were already copied into the file's hooks at collection time. So the folders are **never** removed, even after a clean run. | Probe: an `afterAll` registered inside an `it` never ran. On this workstation's home there are 9,777 `.aom-test-bin-*` against about 86 of each real-suite prefix, so about 28 per run lost every time. |
| `.aom-codex-real-*`, `.aom-codex-harness-*`, `.aom-gemini-real-*`, `.aom-opencode-real-*`, `.aom-claude-backend-real-*` | `mkdtempSync` runs at module load. When the CLI is absent every suite in the file is skipped, and vitest then marks the **file** suite `skip` (`interpretTaskModes`: "if all subtasks are skipped, mark as skip"), so the file-level `afterAll` does not run either. | Probe: a file-level `afterAll` in a file whose only `describe` was `skipIf(true)` did not run. About 86 of each are on this workstation, one per run. `.aom-claude-backend-real-*` (82) is not named in the card but leaks the same way. |
| `.aom-egress-*` (88 here, not in the card) | `harness-sandbox.test.ts:405` makes the folder inside the test and removes it on the last line, with no `try/finally`. Any failure or timeout before that line leaks it. | Count on this workstation. |
| `.aom-head-fence-*`, `.aom-ref-fence-*` | `git-deny-forms.test.ts:205` and `:292` make the folder in the `describe` body (that is, at collection). Their `afterAll` works on a normal end, so they leak only when the run is killed. | 1 on the devbox. |
| Others in the home, created at load, which leak only when killed | `git-harden.test.ts:29` (`.aom-git-harden-`), `own-repo-sandbox.test.ts:21` (`.aom-own-repo-`), `aom-only-shell.test.ts:19` (`.aom-aomonly-`), `harness-sandbox.test.ts:50` (`.aom-harness-sbx-`) | Found by grep. |
| Others in the home, created in a test, which leak only when killed | `devops-install.test.ts:765` (`.aom-install-home-`, removed in `finally`); fixed-name bases created inside tests: `delegate-real` (`.aom-real-delegate-test`), `claude-sandbox-real` (`.aom-real-sandbox-test`), `claude-subagents-real` (`.aom-real-subagent-test`), `devops-box-real` (`.aom-real-box-test`), `aom-sandbox-real` (`.aom-real-aom-sandbox-test`, also `BUNDLE_DIR`), `gate-fixes-6-git-common-real` (`.aom-real-sandbox-test-gf6`), `devops-box-runner-built.test.ts:429` (`.aom-real-box-runner-test`) | Found by grep. |

Requirement 1 says "any other runner test that creates an `.aom-*` folder in the home is moved too", so all of the above are in scope.

Out of scope: `~/.cache/aom-runner-tests/` (`p3-outside-writes*`, `p8-always-writes`, `gate-fixes-5/6-box`, `gate-fixes-5/6-supervisor`). It is not an `.aom-*` entry in the home, it is deliberately mode 0755, and it is one fixed parent. I suggest it as a follow-up.

### 2. Constraints checked in the source (no change there)

- `src/adapters/bin-lookup.ts`:
  - R2 refuses a binary under a forbidden root, using a prefix test with a separator. `~/.aom-test` is not under `/tmp`, the system tmp, the agent tmp root (the per-run `aom-vt*` root under the system tmp) or the runner data root (`~/.aom-runner`). `.aom-test` is a sibling of `.aom-runner`, not a child.
  - R3 refuses a binary if the file **or any parent folder** can be written by group or others, or belongs to another user. So `~/.aom-test` **must** be 0700 (or at least not group/other-writable) and owned by the user. That is why the mode must be enforced when the folder already exists.
- Unix socket paths are limited to 108 bytes (see the comment in `test/tmp-root.ts`). Several suites put sockets under these folders (`<root>/<name>/ipc/ipc.sock`, `<dir>/p.sock`). `~/.aom-test/` adds 5 characters over `~/.aom-`, so the new prefixes are chosen so that **no path gets longer than today** (table below).
- `vitest.config.ts` already wires `globalSetup: ['test/global-setup.ts']` and uses the default isolation (one module graph per test file). The probe confirmed that a **top-level `afterAll` in a helper module** runs once for each test file that imports it.
- `global-setup.ts` runs in vitest's main process before the workers fork, sets env vars that the workers inherit (`TMPDIR`, `AOM_AGENT_TMP_ROOT`) and has an `exit` handler for Ctrl-C. The same pattern carries the owner pid.

## Options compared

| Topic | Option | Verdict |
|---|---|---|
| Owner pid in the pid file | (a) the worker's `process.pid` | Workers are reused and die before teardown, so the main process cannot tell its own folders from a dead run's. |
| | (b) the **vitest main process pid**, passed by `globalSetup` in an env var (`AOM_TEST_RUN_PID`), falling back to `process.pid` | **Chosen.** Concurrent runs never touch each other's folders. The run's own teardown and exit handler can remove exactly its own folders, which also covers a crashed worker. |
| Normal-end cleanup | (a) fix every caller's hooks | Fragile: helpers are called inside tests. |
| | (b) helper module registers one `afterAll` **at import** that removes every folder it made in this file, plus `globalSetup` teardown removes all folders owned by this run as a safety net | **Chosen.** |
| Where the code lives | `tmp-root.ts` for the plain fs logic (imported by `global-setup.ts` in the main process, no vitest import), and `bin-home.ts` for the vitest-facing helper (`homeTemp`, `binHome`) | **Chosen.** Keeps `global-setup.ts` free of vitest hooks, and keeps `binHome()`'s import path and signature for its 13 importers. |
| Pid reuse protection (also store the process start time) | Optional | Not needed for size S: a reused pid only **keeps** a folder longer (the safe direction). |

## Recommendation and design

### A. `apps/runner/test/tmp-root.ts`: plain fs primitives (no vitest import)

```ts
export const HOME_TEST_DIR = '.aom-test';
export const OWNER_FILE = '.owner-pid';
export const RUN_PID_ENV = 'AOM_TEST_RUN_PID';
const HOME_STALE_MS = 6 * 3600_000;

/** `~/.aom-test` from the passwd entry (not $HOME: tests change HOME). */
export const homeTestRoot = (): string => join(userInfo().homedir, HOME_TEST_DIR);

/** Creates ~/.aom-test (0700) or checks the existing one: a real dir (not a link), ours, mode forced to 0700. Throws otherwise. */
export function ensureHomeTestRoot(root = homeTestRoot()): string {
  try { mkdirSync(root, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  const st = lstatSync(root);
  if (!st.isDirectory()) throw new Error(`${root} is not a plain directory`);       // a symlink fails here too
  const me = uid(); if (me !== undefined && st.uid !== me) throw new Error(`${root} belongs to another user`);
  if ((st.mode & 0o777) !== 0o700) chmodSync(root, 0o700);
  return root;
}

export const runOwnerPid = (): number => Number(process.env[RUN_PID_ENV]) || process.pid;

/** A fresh 0700 folder `<root>/<prefix>XXXXXX` with the owner pid file in it. Returns the path as mkdtemp gives it (callers realpath it where they do today). */
export function makeHomeTemp(prefix: string, root = homeTestRoot()): string {
  const d = mkdtempSync(join(ensureHomeTestRoot(root), prefix));
  chmodSync(d, 0o700);
  writeFileSync(join(d, OWNER_FILE), `${runOwnerPid()}\n`, { mode: 0o600 });
  return d;
}

/** Is `pid` a live process? EPERM (another user's) counts as alive; a zombie does not. */
export function ownerAlive(pid: number): boolean { /* process.kill(pid, 0); EPERM → true; then the zombie check as in alive() */ }

/** The direct children of `root` we may delete: real dirs (lstat, never a link or file), ours, whose realpath's parent is realpath(root). */
function ownedChildren(root: string): Array<{ dir: string; mtimeMs: number; owner: number | null }> { /* owner: parse OWNER_FILE with /^\d+\s*$/ after lstat says it is a regular file, else null */ }

/** globalSetup: removes children older than 6 h whose owner is missing, unreadable or dead. Never throws. */
export function sweepStaleHomeTemps(root = homeTestRoot(), now = Date.now()): void
/** Teardown and exit handler: removes the children whose owner pid is `pid` (this run). Never throws. */
export function removeHomeTempsOwnedBy(pid: number, root = homeTestRoot()): void
```

Safety rules for both sweeps. Unit-test every one of them (section E).

- If `root` is missing, or is not a real directory (for example a symlink), or belongs to someone else, return without doing anything.
- Use `readdirSync(root)` and look only at direct children. For each child, `lstatSync`: skip anything that is not a directory (that skips a symlink, a plain file or a socket), and skip it if its uid is not ours.
- Check that `dirname(realpathSync(child)) === realpathSync(root)`. If not, skip it.
- Stale means `now - lstat(child).mtimeMs >= 6 h` **and** the owner is `null`, or `!ownerAlive(owner)`.
- Remove with the existing `removeTree` (Node's recursive `rm` unlinks symlinks inside the tree and never follows them).
- Kill no processes (unlike `sweepStaleRoots`). The pid file is the only owner signal.
- Never touch anything outside `root`, and never touch the legacy `~/.aom-*` folders.

### B. `apps/runner/test/global-setup.ts`: extend it, do not add a second globalSetup

- At start, before the workers fork: `sweepStaleHomeTemps()`, then try `ensureHomeTestRoot()`. On failure, log a warning and go on, so a bad `~/.aom-test` only fails the tests that need it. Then set `process.env[RUN_PID_ENV] = String(process.pid)`, saved and restored like `VARS` (add it to the list).
- Teardown, after `killProcsUnder(root)`: `removeHomeTempsOwnedBy(process.pid)`.
- `onExit` (Ctrl-C or SIGTERM through `process.exit`): after `killAndRemoveSync(root)`, `removeHomeTempsOwnedBy(process.pid)`. **Note for the test plan:** to leave leftovers on purpose, kill the main vitest process with **SIGKILL** (`kill -9`). With Ctrl-C the exit handler already cleans up.

### C. `apps/runner/test/bin-home.ts`: the vitest-facing helper

```ts
import { afterAll } from 'vitest';
import { makeHomeTemp, removeTree } from './tmp-root.ts';

const made = new Set<string>();
// Registered at import (that is, at collection): runs once after each test file that imports this module. A hook
// registered from inside a running test is dropped by vitest, which is why binHome() used to leak every folder.
afterAll(() => { for (const d of made) removeTree(d); made.clear(); });

/** A 0700 folder under ~/.aom-test (outside every temp root the bare-binary rule refuses), removed after the file. Call it inside a test or hook, never at module load. */
export function homeTemp(prefix: string): string { const d = makeHomeTemp(prefix); made.add(d); return d; }
export function removeHomeTemp(d: string): void { if (d) { removeTree(d); made.delete(d); } }
export function binHome(): string { return homeTemp('bin-'); }   // same signature; 13 importers unchanged
```

`binHome()` keeps its name, its signature and its "removed after the file" behaviour. None of its 13 importers needs a change.

### D. Per-file changes: lazy creation and the new prefixes

Rule: no `mkdtemp` and no `mkdir` in the home at module load or in a `describe` body. Create the folder in `beforeAll`/`beforeEach`/the test. **Put the `beforeAll` inside the `describe.skipIf(...)` block**, so a skipped suite creates nothing. If a file shares one `root` across several describes and only some of them may be skipped (`harness-sandbox`, `git-harden`, `aom-only-shell`), use a lazy getter instead of a top-level `beforeAll`: `let root = ''; const R = () => (root ||= homeTemp('hs-'));`. Call `R()` wherever `root` was used inside tests and hooks. A top-level `beforeAll` would still run, and create the folder, when the file's other describes run. Use `homeTemp(prefix)` and keep the existing `realpathSync(...)` wrapper where the file has one. Each new prefix keeps the full path no longer than today's.

| File | Today | New `homeTemp` prefix | Shape of the change |
|---|---|---|---|
| `bin-home.ts` | `~/.aom-test-bin-` | `bin-` | Section C. |
| `codex-real.test.ts:17` | load | `cx-r-` | `let root = ''` at module level; `beforeAll(() => { root = homeTemp('cx-r-') })` inside the `describe.skipIf(!BIN)`. Drop the top-level `afterAll` (the helper removes the folder) or keep an `afterAll(() => removeHomeTemp(root))` inside the describe. |
| `codex-harness-real.test.ts:36` | load | `cx-h-` | Same, inside `describe.skipIf(!BIN \|\| !bwrapOk)`. The module-level helpers that use `root` read the `let`. |
| `gemini-real.test.ts:37` | load | `gem-r-` | Same. `servers` closing stays in a top-level `afterAll`. |
| `opencode-real.test.ts:26` | load | `oc-r-` | Same. |
| `claude-backend-real.test.ts:35` | load | `cb-r-` | Same pattern, inside its skip-guarded describe. |
| `git-deny-forms.test.ts:205` | describe body | `hf-` | Move `root`, `repo` and the setup that follows into a `beforeAll` of that describe (`let root = '', repo = ''`). |
| `git-deny-forms.test.ts:292` | describe body | `rf-` | Same. |
| `git-harden.test.ts:29` | load | `gh-` | Lazy getter: 3 unguarded describes plus 1 `skipIf(!bwrapOk)`. |
| `own-repo-sandbox.test.ts:21` | load | `or-` | `let root`, set in a `beforeAll` of its single describe. |
| `aom-only-shell.test.ts:19` | load, plus describe-body `mkdirSync`/`writeFileSync` under `root` | `ao-` | Lazy getter. Move the describe-body fixture writes (lines 23–40) into that describe's `beforeAll`. The `const` paths become `let` set there. The `skipIf(!bwrapOk)` describe at :164 uses the getter in its tests. |
| `harness-sandbox.test.ts:50` | load | `hs-` | Lazy getter: the two `skipIf(!ok \|\| !probe)` describes use `root`, but the egress describe runs without bwrap. |
| `harness-sandbox.test.ts:405` | in the test, no `finally` | `eg-` | `const dir = homeTemp('eg-')`. The helper removes it even if the test fails. `p.close()` goes in a `try/finally`. |
| `devops-install.test.ts:765` | in the test | `ih-` | `homeTemp('ih-')`. Keep the existing `finally` removal or drop it in favour of the helper. |
| `delegate-real`, `claude-sandbox-real`, `claude-subagents-real`, `devops-box-real`, `aom-sandbox-real`, `gate-fixes-6-git-common-real` | fixed `~/.aom-real-*` base, made in the test | `rd-`, `rs-`, `rsa-`, `rb-`, `ras-`, `rg6-` | Replace `HOME_BASE` with a lazy `const homeBase = () => (base \|\|= homeTemp('rs-'))` and keep `mkdtempSync(join(homeBase(), 'r-'))`. In `aom-sandbox-real`, `BUNDLE_DIR` becomes `join(homeBase(), 'dist')`, computed where it is used. Replace their `afterAll(rmSync(HOME_BASE))` with `removeHomeTemp(base)`. |
| `devops-box-runner-built.test.ts:429` | fixed `~/.aom-real-box-runner-test` | `rbr-` | Same as the row above. |

If the builder finds another `userInfo().homedir`/`homedir()` + `mkdtemp`/`mkdir` of an `.aom-*` name under `apps/runner/test`, it gets the same treatment. Grep `homedir` plus `mkdtemp|mkdirSync` before finishing.

### E. New unit test: `apps/runner/test/home-temp-sweep.test.ts`

The sweep deletes things, so cover it directly. Point `root` at a folder under `tmpdir()` (the functions take `root` and `now` as parameters, so the test never touches the real home):

1. A child that is old and has no pid file is removed. One with a pid file naming a dead pid (spawn and wait for `true`, then use its pid) is removed. One whose pid file has garbage in it is removed.
2. A child that is old but has a pid file naming `process.pid` (alive) is kept. A child younger than 6 h with no owner is kept.
3. A **symlink** child pointing to a scratch folder outside `root`, aged with `lutimesSync`, is kept, and its target and the target's content are untouched. A plain **file** child is kept.
4. If `root` itself is a symlink, nothing is removed, and `ensureHomeTestRoot` throws.
5. `ensureHomeTestRoot` on an existing 0755 folder resets it to 0700.
6. `removeHomeTempsOwnedBy(pid)` removes only the children whose pid file names `pid`.

## Acceptance criteria mapped to the design

| Acceptance criterion | How it is met |
|---|---|
| After a full run there are no new `.aom-*` in the home and `~/.aom-test/` is empty | Every site in D goes through `homeTemp` under `~/.aom-test/`. The import-time `afterAll` in `bin-home.ts` (the fix for the main leak), plus the teardown `removeHomeTempsOwnedBy(process.pid)`, empty it. |
| `~/.aom-test/` is 0700 after a run | `ensureHomeTestRoot()` in globalSetup and on every `makeHomeTemp`. |
| Killed run: leftovers older than 6 h are removed by the next run's globalSetup | Pid file = the main vitest pid. After `kill -9` that pid is dead, so `sweepStaleHomeTemps()` runs before the workers fork. |
| Younger than 6 h, or a live owner: kept | Both conditions are required for a delete (E.2). |
| A symlink or file in `~/.aom-test/` is not followed, and nothing outside it is deleted | `lstat`-only children, real dirs only, a realpath parent check, and a root that is a symlink is refused (E.3, E.4). |
| Skipped codex/gemini/opencode suites create nothing | `beforeAll` inside the `describe.skipIf` (D). The suites skip on `AOM_*_REAL_BIN` being unset. |
| No home folder at module load | D: no `mkdtemp`/`mkdir` at top level or in a `describe` body. Importing creates nothing (registering an `afterAll` touches no files). |
| The tmp-root refusal is unchanged; `runner-bare-bin`, `runner-bare-bin-box`, `bin-lookup` and the gate-fixes box tests pass | No diff under `apps/runner/src`. `~/.aom-test` is outside all forbidden roots and is 0700, so R3 holds. |
| The full suite passes | Run it (section F). |

## F. Verification for the builder

- `cd apps/runner && npx vitest run test/home-temp-sweep.test.ts test/bin-lookup.test.ts test/runner-bare-bin.test.ts test/runner-bare-bin-box.test.ts test/git-deny-forms.test.ts test/git-harden.test.ts test/own-repo-sandbox.test.ts test/aom-only-shell.test.ts test/harness-sandbox.test.ts`, then the full `npx vitest run` (a few tests are timing-sensitive under load: rerun a failure on its own, as the repo's CLAUDE.md says).
- Before and after: `ls -a ~ | grep '^\.aom-'`. Nothing new may appear besides `.aom-test`, and `ls -A ~/.aom-test` must be empty after the run. Do **not** remove the legacy folders.
- `git diff --stat` touches only `apps/runner/test/**` (and `vitest.config.ts` only if needed; it should not be).
- If the shell sandbox refuses writes in the account home, today's `binHome()` fails the same way. Check that on the base commit once, say so in the handoff, and leave the home-side checks to the tester.

## Risks

- **Socket path length.** The prefixes in D keep every path at or below today's length. Do not use long, readable prefixes.
- **Pid namespaces.** A run inside a pid-namespaced sandbox writes a namespace-local pid. Another namespace may see it as dead, but the 6 h age rule still protects a live run (no run lasts 6 h).
- **A test that lists the contents of the returned folder** would now see `.owner-pid`. None was found (the `readdirSync(root)` asserts are all on tmp roots). If one shows up, filter `OWNER_FILE` in that test.
- **`AOM_TEST_RUN_PID` reaches the processes the tests start**, like `AOM_AGENT_TMP_ROOT` does today. That is harmless. If an env-filter test lists every `AOM_*` variable, adjust that test, not the runner.
