# Building and running E2E in a box with a read-only node_modules

Date: 2026-12-28. Base: `development` at `b83ea8608`. pnpm 12.8.1 (workstation), `packageManager` pnpm@12.30.1, Node 22.23.5.

## 1. Question

A tester box has a read-only `node_modules` (at least `node_modules/.bin`). On GWP-389, GWP-788 and GWP-804 the Test stage
stopped: the E2E global setup needs `apps/server/dist`, `apps/web/dist` and `apps/runner/dist`; they were missing or
old, and `pnpm build` (or the `e2e` script, which runs `pnpm -C .. build` first) failed with `ERR_PNPM_CMD_SHIM_CHMOD`.
Each time a person built outside the box with `pnpm --config.verify-deps-before-run=false -r --if-present build`.

What is the real cause, and what change lets a tester build and run E2E in the box, never test an old build, and still
see a plain message when the lockfile really differs from what is installed?

## 2. Findings

All experiments ran in this design shift's own sandbox, where `node_modules/.bin` is a read-only mount (the same as a
tester box), plus a small throw-away pnpm workspace in the scratch folder for the destructive cases.

### 2.1 Root cause: pnpm's verify-deps-before-run starts an install (confirmed)

pnpm 12 checks the install state before every `pnpm run`, `pnpm -r run` and `pnpm exec` (`verifyDepsBeforeRun`, default
`install`; `pnpm config get verify-deps-before-run` prints `undefined`, so the default applies). When it judges the
workspace out of date it runs an install first. The install relinks the bin shims in `node_modules/.bin`, which fails on
a read-only `.bin`:

| Case (scratch workspace, `.bin` read-only) | Default (`install`) | `--config.verify-deps-before-run=error` |
|---|---|---|
| In sync | runs the script | runs the script |
| `package.json` no longer satisfied by the lockfile | install starts, `Failed to write shim file ... node_modules/.bin/tsx: Permission denied`, exit 1; a `node_modules/tsx` link is **left behind** | `ERR_PNPM_VERIFY_DEPS_BEFORE_RUN: a modified manifest is no longer satisfied by the lockfile / help: Run "pnpm install"`, exit 1, nothing written |
| An install setting differs from the one recorded (`--config.dedupe-peer-dependents=false`) | install runs (rewrites `.modules.yaml` and the state file) | `The value of the dedupePeerDependents setting has changed`, exit 1 |
| No `node_modules/.pnpm-workspace-state-v1.json` | install runs | `Cannot check whether dependencies are outdated`, exit 1 |
| `--config.verify-deps-before-run=false` / `warn` | runs the script (`warn` prints `Your node_modules are out of sync with your lockfile`) | |

With a read-only bind mount over existing shims the same install fails on `chmod` instead of `open`, which is
`ERR_PNPM_CMD_SHIM_CHMOD`. So the card's hypothesis holds: the error is always pnpm's own pre-run install, never the
build. The recorded state (`node_modules/.pnpm-workspace-state-v1.json`) holds the workspace projects and install
settings (`dev`, `production`, `optional`, `nodeLinker`, `overrides`, `allowBuilds`, ...). Any drift there (an install
done with other settings or another environment, a merge that changed a manifest, a missing state file) makes pnpm want to
install even when the lockfile matches what is installed. That is why the person outside the box also needed
`--config.verify-deps-before-run=false`.

`e2e/global-setup.ts` sets `pnpm_config_verify_deps_before_run ??= 'false'`, but only inside Playwright, after the `e2e`
script's `pnpm -C .. build` has already failed, and the outer `pnpm -C e2e e2e` checks before either of them.

`verifyDepsBeforeRun` is not one of the recorded settings: running with `--config.verify-deps-before-run=error` in the
worktree did not report a changed setting. Environment (`pnpm_config_verify_deps_before_run=false`) and `--config.*` both
override a value in `pnpm-workspace.yaml` (tested in the scratch workspace), so the hand-off checks (`OFFLINE_ENV` in
`apps/runner/src/checks/offline-env.ts`) and `aom devops install` keep their behaviour whatever the yaml says.

### 2.2 Second cause: Vite writes into node_modules

With the deps in sync, `pnpm build` in this box succeeded (all four app builds in about 7 s, `git status` clean apart
from the sandbox's own untracked placeholders). A listing of the `node_modules` folders before and after showed these
writes:

- `apps/web/node_modules/.vite-temp/` and `apps/desktop/node_modules/.vite-temp/`: Vite's default config loader
  (`bundle`) writes `vite.config.ts.timestamp-*.mjs` there. With those folders read-only the build fails:
  `apps/web build: Error: EACCES: permission denied, open '.../apps/web/node_modules/.vite-temp/vite.config.ts.timestamp-...mjs'`
  (same for desktop), `ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL`.
- `node_modules/.pnpm-workspace-state-v1.json` (lastValidatedTimestamp) and `node_modules/.pnpm-task-run-state-v1/`:
  pnpm's own bookkeeping. With the folders read-only pnpm skips both silently and the run succeeds (tested: root and app
  `node_modules` folders `a-w`, a manifest touched, `pnpm -r --filter @aom/runner --filter @aom/server build`, exit 0).
- tsup (server, runner) writes nothing under `node_modules`.

`vite build --configLoader runner` and `--configLoader native` both build `apps/web` with read-only `node_modules`
folders. `runner` output is byte-identical to the default loader's (`sha256` of all 50 files in `apps/web/dist`
compared). `runner` is preferred: it does not depend on Node's type stripping for the config and its imports.

### 2.3 What already exists

- The runner builds the worktree before every tester shift (`ensureE2eBuild` in `apps/runner/src/shifts/supervisor.ts`,
  `apps/runner/src/toolchain/worktree-build.ts`): it runs the root `pnpm run build` in its run-step sandbox and keeps
  its own stamp outside the worktree (key: tracked files outside the E2E globs and `docs/`). The harness cannot read that
  stamp, and it does not cover a build that did not run (`not_run`) or a merge after the shift started.
- `e2e/support/preflight.ts` checks only that `main.mjs`, `aom-runner.mjs` and `index.html` exist; its fix line is
  `pnpm_config_verify_deps_before_run=false pnpm build`.
- `e2e/scripts/copy-cached-deps.sh` compares the cache's lockfile with the worktree's, not what is installed.
- `node_modules/.pnpm/lock.yaml` is pnpm's copy of the lockfile that was installed. It is byte-identical to the last YAML
  document of `pnpm-lock.yaml` (the file now has two documents: the package-manager document and the main one). That is
  a cheap, exact "installed = lockfile" check that never needs pnpm.
- CI (`.github/workflows/ci.yml`) has no E2E job. It installs with `--frozen-lockfile` and builds desktop with
  `pnpm --filter @aom/desktop build`. Both Dockerfiles (this repository and Guildwise-Cloud) `COPY . .` and run the app
  builds without `.git`.

## 3. Options

### A. Box-safe pnpm setting

| Option | Effect | Verdict |
|---|---|---|
| A1 `verifyDepsBeforeRun: false` in `pnpm-workspace.yaml` | never installs, never checks | Rejected: hides a real mismatch for everyone. |
| A2 `verifyDepsBeforeRun: warn` | never installs, prints a warning and goes on | Rejected: E2E would run against wrong deps after a warning that scrolls away. |
| A3 `verifyDepsBeforeRun: error` | never installs; a real mismatch says `Run "pnpm install"` | Changes every developer's `pnpm run` (no auto-install any more). In the box it still stops on state drift when the lockfile matches, which only an install fixes, so the tester is still stuck. |
| A4 Leave the workspace default. The box uses entry points that do their own lockfile check, then run pnpm with the check off for that one command. | Developers, CI, runner unchanged. Box: no install ever; real mismatch gives one plain line. | **Chosen.** |

### B. Freshness of `dist`

| Option | Verdict |
|---|---|
| B1 Compare mtimes | Rejected by the card (checkouts reset mtimes). |
| B2 Stamp with the HEAD commit only | Every e2e-only commit by the tester would mark all dists stale and trigger rebuilds. |
| B3 Stamp with a source key: top-level git tree ids at HEAD except `e2e/` and `docs/`, plus the hash of the uncommitted tracked diff outside them | **Chosen.** Cheap (two git calls), deterministic, the same exclusions as the runner's own build stamp, so a runner build is "current" for the harness. |
| B4 Read the runner's stamp | Rejected: it lives in the runner's private folder, by design. |

Untracked files are not part of the key: the sandbox shows mask placeholders (`.env.*`, `.npmrc`, `yarn.lock`, ...) as
untracked in the box but not outside, which would make every runner build look stale. Their contents are secret-like
and must not be read either.

### C. Guard outcome when stale

Build in the global setup (C1) or stop with one line (C2). **Chosen: C1, with C2 as the fallback.** The build takes
seconds, works in the box after this change, and the runner already built in most shifts, so the build is rare. It stops
with one line when the lockfile differs, when git is not available, when the build fails, or when the build ran but a
dist is still not current.

## 4. Design

### 4.1 New: `scripts/build-stamp.mjs` (+ `scripts/build-stamp.d.mts`)

Plain Node ESM, no dependencies, like the other build helpers (`apps/server/scripts/build-library-manifest.mjs`). The
`.d.mts` lets `e2e/*.ts` import it under the e2e `tsc` check. Exports:

```js
export const BUILT_APPS = [
  { app: 'server', dir: 'apps/server', files: ['dist/main.mjs', 'dist/admin-create.mjs', 'dist/superadmin-create.mjs'] },
  { app: 'web', dir: 'apps/web', files: ['dist/index.html'] },
  { app: 'runner', dir: 'apps/runner', files: ['dist/aom-runner.mjs'] },
];
export const STAMP_FILE = 'dist/.build-stamp.json';      // { v: 1, commit, key }; no time, so it is deterministic
export const BUILD_COMMAND = 'node scripts/build.mjs';   // the command every one-line message names

/** { commit, key } of the work copy, or null when git is not available (no .git, no git binary). */
export function sourceKey(root) {
  // git --no-optional-locks -C root rev-parse HEAD
  // git --no-optional-locks -C root ls-tree HEAD             -> top-level "<mode> <type> <oid>\t<name>", drop e2e and docs
  // git --no-optional-locks -C root diff --binary --ignore-submodules=all HEAD -- . ':(exclude)e2e' ':(exclude)docs'
  // key = sha256(lines.join('\n') + '\0' + sha256(diff))
}

/** Installed deps vs lockfile, without pnpm. */
export function installedLockfile(root) {
  // node_modules/.pnpm/lock.yaml missing -> { ok: false, line: 'dependencies are not installed (no node_modules/.pnpm/lock.yaml): an install is needed ...' }
  // last YAML document of pnpm-lock.yaml (split on lines that are exactly '---'), trailing whitespace trimmed,
  // compared with lock.yaml trimmed; also accept the whole file being equal (a lockfile with one document)
  // differs -> { ok: false, line: 'pnpm-lock.yaml differs from what is installed in node_modules (node_modules/.pnpm/lock.yaml): an install is needed (pnpm install --frozen-lockfile; in a tester shift: aom devops install pnpm)' }
}

/** Per app: 'current' | 'missing' (a required file or the stamp is absent) | 'stale' (stamp key differs). */
export function buildState(root, key) { /* ... */ }

/**
 * The E2E guard. Order: lockfile check -> source key -> states. All current: { state: 'current' }.
 * Otherwise, unless opts.build === false, run the build (below), then check again: { state: 'built', apps, ms }.
 * Any other end: { state: 'stop', line } where line is ONE line ending in `run: node scripts/build.mjs`
 * (or the lockfile line, which names the install instead). Never throws.
 */
export function ensureFreshBuild(root, opts) { /* ... */ }

/** Runs the build the box can run: pnpm with the check off for this one command, after installedLockfile() passed. */
export function runBuild(root) {
  // execFileSync('pnpm', ['--config.verify-deps-before-run=false', '-r', '--if-present', 'build'],
  //   { cwd: root, stdio: 'inherit', env: { ...process.env, pnpm_config_verify_deps_before_run: 'false' } })
}
```

CLI: `node ../../scripts/build-stamp.mjs` (no arguments, run from an app folder at the end of its build) writes
`./dist/.build-stamp.json` with the current `sourceKey` of the repository root. When git is not available (Docker builds,
the Guildwise-Cloud image) it writes nothing and exits 0. It never fails a build.

Message examples (each is the whole output of a stop):

```
E2E build: apps/server/dist is stale (built from 1a2b3c4, the work copy is at 5d6e7f8 with other sources): run: node scripts/build.mjs
E2E build: apps/web/dist is missing (no dist/index.html): run: node scripts/build.mjs
E2E build: the build failed (exit 1, output above): run: node scripts/build.mjs, or ask DevOps to run it outside the sandbox
E2E build: pnpm-lock.yaml differs from what is installed in node_modules (node_modules/.pnpm/lock.yaml): an install is needed (pnpm install --frozen-lockfile; in a tester shift: aom devops install pnpm)
```

### 4.2 New: `scripts/build.mjs` (the box build command)

`node scripts/build.mjs`: `installedLockfile` (stop with its line, exit 2), `runBuild`, then `buildState` of the three
apps (stop with the line if one is not current, exit 1), else one line
`Built apps/server, apps/web, apps/runner at <commit7> in <n>s`. It is started with `node`, not through `pnpm`, so pnpm's
own pre-run check never runs before the lockfile check. Option `--check`: no build, prints the state per app, exit 0 or 1
(for preflight and people).

### 4.3 Changed: app build scripts

| File | `build` script |
|---|---|
| `apps/web/package.json` | `vite build --configLoader runner && node ../../scripts/build-stamp.mjs` |
| `apps/desktop/package.json` | `vite build --configLoader runner && tsup` (no stamp: E2E does not use it, but `-r build` builds it) |
| `apps/server/package.json` | the existing chain `... && node scripts/build-library-manifest.mjs && node ../../scripts/build-stamp.mjs` |
| `apps/runner/package.json` | `tsup && node ../../scripts/build-stamp.mjs` |

The stamp lives inside each `dist`, so the start of a build removes it (vite `emptyOutDir`, tsup `clean: true` in the
server config and in the runner's first config). A build that fails halfway therefore leaves no stamp, and the next
check says `missing`. `dist/` is already git-ignored, so no ignore rule is needed. The root `build` script stays
`pnpm -r --if-present build`, so the runner's pre-shift build (`pnpm run build`), CI and developers write the same
stamps.

`scripts/package-runner.sh`: after `cp -r apps/runner/dist "$PKG/dist"` add `rm -f "$PKG/dist/.build-stamp.json"`, so
the released runner package keeps its contents. The web stamp is written only where git exists. The images build
without `.git`, so no image ships it.

### 4.4 Changed: `e2e/package.json` (builder may edit it: package.json is not test content)

`"e2e": "node ../scripts/build.mjs && playwright test"`. Outside a box the outer `pnpm -C e2e e2e` still auto-installs as
today. Then the lockfile check passes and the build runs as before.

### 4.5 E2E harness (tester, recorded with `aom e2e-change`)

The builder may not edit `.ts` files under `e2e/`. These are small calls into the module above:

- `e2e/global-setup.ts`, at the top of `globalSetup()` (after `requireBindable`, before `prepareDb`):
  ```ts
  import { ensureFreshBuild } from '../scripts/build-stamp.mjs';
  const build = ensureFreshBuild(ROOT);
  if (build.state === 'stop') { console.error(build.line); process.exit(1); }
  if (build.state === 'built') console.log(`e2e build: rebuilt ${build.apps.join(', ')} in ${Math.round(build.ms / 1000)}s`);
  ```
  `process.exit` keeps it to one line (a thrown Error would add a stack). Nothing needs cleaning up at that point.
  `combined/global-setup.ts` and `video/playwright.video.config.ts` reuse this setup.
- `e2e/guide-global-setup.ts`: the same, before it starts `paths.server`.
- `e2e/hosted-global-setup.ts`: no change. It runs against an external hosted build (`AOM_E2E_HOSTED_APP`), not these
  dists.
- `e2e/support/preflight.ts`, check `build`: use `buildState(ROOT, sourceKey(ROOT).key)`, report `stale`/`missing` per
  app, fix line `run: node scripts/build.mjs`. Check `dependencies`: add `installedLockfile(ROOT)`.

### 4.6 Docs: `e2e/README.md`, new section "Running E2E in a box"

- Why: pnpm's pre-run check installs when it thinks the deps are out of date, and that fails on a read-only `.bin`
  (`ERR_PNPM_CMD_SHIM_CHMOD`).
- Build: `node scripts/build.mjs` (never `pnpm build` in a box).
- Run: `pnpm_config_verify_deps_before_run=false pnpm -C e2e e2e` (build, then all specs) or
  `pnpm_config_verify_deps_before_run=false pnpm -C e2e e2e:run` / `full:shift` / `regression` (no build step; the guard
  builds when needed). The variable switches off only pnpm's own check for that command, because the harness does the
  lockfile check itself.
- The guard: the three outcomes (current, `e2e build: rebuilt ...`, one `E2E build: ...` line) and what each stop line
  asks for.
- Lockfile differs: the exact line, then `aom devops install pnpm` in a shift, `pnpm install --frozen-lockfile`
  elsewhere. Do not run `pnpm install` in the box.
- Update step 2 (the build is still the runner's; the guard covers a stale one), step 6's command (add the variable inside
  `sh -c`), and the step 10 table (build line: `node scripts/build.mjs`).

### 4.7 Tests (builder)

`scripts/build-stamp.test.mjs` (node:test) and a root script `"test:scripts": "node --test scripts/*.test.mjs"`. Each test
uses a temporary git repository with a fake `apps/*/dist` layout and a fake `node_modules/.pnpm/lock.yaml`, and no pnpm:

1. `sourceKey` is unchanged by a commit that touches only `e2e/` or `docs/`, and changes for one under `apps/` or for an
   uncommitted tracked edit under `apps/`. An untracked file does not change it.
2. `buildState`: no dist is `missing`, a missing required file is `missing`, another key is `stale`, the same key is
   `current`.
3. `installedLockfile`: two-document lockfile equal to `lock.yaml` is ok; a changed byte gives the "differs ... an install
   is needed" line; a missing `lock.yaml` gives the "not installed" line; a one-document lockfile works too.
4. `ensureFreshBuild` with an injected build function: current means no build call; stale or missing means one build
   call and then `built`; a build that does not fix it, or a failed build, means `stop` with exactly one line (no `\n`)
   naming `node scripts/build.mjs`; a lockfile mismatch means `stop` with the lockfile line and no build call.
5. The CLI writes the stamp in a git repository and writes nothing (exit 0) without one.

So `ensureFreshBuild` should take an optional `{ build?: (root) => void }` for tests (default `runBuild`).

## 5. Acceptance criteria to design

| Criterion | Where it is met | How to verify |
|---|---|---|
| Build and `e2e` run in a box with read-only `node_modules`, no install, no write | 4.2 (no pnpm pre-check, own lockfile check), 4.3 (Vite `--configLoader runner`), 4.4 | Make the **folders** read-only, not the files. `chmod -R` would follow into `.pnpm` hard links and change the shared store: `find node_modules apps/*/node_modules packages/*/node_modules e2e/node_modules -maxdepth 1 -type d -exec chmod a-w {} +`, keep a `find ... -printf '%p %s %T@\n'` listing before and after, run `node scripts/build.mjs`, then restore with `u+w`. |
| `git status` clean after the build | dist and stamps in ignored `dist/`; the runner loader writes no temp file | `git status --short` before and after |
| Missing dist: build or one line | 4.1 `ensureFreshBuild` + 4.5 | unit test 4; delete `apps/web/dist`, start the harness |
| Stale dist: build or one line, never an old build | source key 3.B3, stamp in dist | unit tests 1, 4; commit a change under `apps/server` |
| Current dist: no rebuild, no slowdown | two git calls and three small reads | unit test 4 (no build call); setup time before and after |
| Lockfile differs: plain message | `installedLockfile` line, before any pnpm call | unit test 3 |
| README section | 4.6 | review |
| Root cause in the PR | section 2.1 of this report | PR description |
| CI green | build script changes run in the desktop job; no workflow change | CI run |

## 6. Risks

- **Guildwise-Cloud builds `core/apps/web` with `AOM_WEB_EXTENSION`.** `--configLoader runner` changes how that config
  is loaded (output was identical here). Watch the hosted build in Guildwise-Cloud CI after the merge. Fallback: keep
  the flag only in `scripts/build.mjs` by running Vite there directly. That is more code, so do it only if needed.
- **The runner's pre-shift build must be able to run `git`** for the stamps to be written (it runs in the run-step
  sandbox with the root read-only). Without git the stamp is missing and the guard rebuilds once per run in the box
  (seconds), and is then still `missing`, so it stops with the one line. Check one tester shift's progress after the
  merge.
- **The lockfile comparison depends on pnpm's `lock.yaml` format.** If a later pnpm writes `lock.yaml` differently, the
  tester sees a false "differs" stop, which is loud, not silent. Unit tests pin the current format.
- **GWP-303 (hand-off checks reinstall when pnpm settings change):** not triggered. `pnpm-workspace.yaml` and
  `pnpm-lock.yaml` are not changed, and no dependency is added.
- **Overlap with GWP-823** (same group, finalize): it edits `e2e/support/runner.ts` and `e2e/global-setup.ts`. The
  guard call is a few lines at the top of `globalSetup()`, so a merge is simple. Merge main before the Test stage.

## 7. Out of scope / follow-ups

- The tester-shift environment could set the variable itself. That is runner product behaviour for every project, so
  it is not done here.
- `pnpm -C e2e test:unit` and `test:scripts` are not in CI. Adding them changes the workflow, which this card avoids.
