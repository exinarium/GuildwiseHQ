# GWP-104: the PDF renderer's Chromium install must keep the tool-folder pin

## Question

After the update to runner 1.10.3 (2026-12-06, 08:41) the PDF renderer's start-up repair installed the verified
Chromium into `<toolchainsRoot>/playwright-browsers/chromium_headless_shell-1254` (08:42). At 09:58 the integrity check
reported "the Guildwise tool folder changed outside Guildwise's own installs", toolchains went off for new sessions,
and 24 sessions started without tools until the owner ran `guildwise-runner toolchain trust` at 10:07.

What changed the tree, which gap let it through, and how do we close it without weakening the integrity check?

## Findings

### 1. The runner's repair already installs under the ensure lock and pins afterwards

The planner's note says the background repair does not hold the ensure lock and is not pinned. The code says otherwise,
and it was already so in v1.10.3 (commit `ca01238b` is an ancestor of the `v1.10.3` tag):

- `Runner.repairPdfRenderer` (`apps/runner/src/runner.ts:2118`) calls `ensurePinnedTool(PLAYWRIGHT_TOOL_ID)`
  (`runner.ts:2096`), which calls `ensureEnv` -> `withEnsureLock` -> `ensureEnvLocked` (`runner.ts:2916-2936`).
- `ensureEnvLocked` warms the cache and reads the verdict of every whole root, and allows installs only if the tool
  folder verified (`before`, `runner.ts:2963-2981`). It marks the run in flight (`setRunning`) and creates the user
  installer with that guard (`runner.ts:3004`). In its `finally` it calls `treePins.pinAsync(roots, …)` for the roots
  that verified at the start (`runner.ts:3057-3079`).
- The installer (`toolchain/user-install.ts:336-433`) downloads and unpacks into `<root>.stage` (next to the tool
  folder, outside it). It writes the `markers` (`INSTALLATION_COMPLETE`) into the unpacked content, then renames the
  folder into place in one step. `withStageLock` is a nested lock across processes on the staging folder. It does not
  replace the ensure lock.
- While the run is in flight, `noteTreeStatus` raises no trust step for a root in `runningBefore()` (`runner.ts:2237`).
  `toolsOffNote` tells a session started in that window that "an environment preparation is installing tools right now"
  (`runner.ts:2299-2301`).

So the install itself is atomic, it holds the ensure lock, and the pin taken at the end covers the new browser folder
and its `INSTALLATION_COMPLETE`. The CLI paths behave too: `pdf-renderer install` refuses while the runner runs
(`cli.ts:930-937`) and wraps the install in `keepingToolPin` (`cli.ts:938`, `toolchain/extras.ts:236`). `setup`
does the same (`setup/command.ts:145,157`).

There is one weakness: the only test of this path (`test/runner-pdf-repair.test.ts:220`) checks only that
`roots[tc]` is defined. The one-time adoption had already written that record before the repair, so the test does not
prove the pin covers the installed tree.

### 2. Playwright writes `DEPENDENCIES_VALIDATED` into the browser folder at launch, after the pin

`playwright-core` 1.65.0 (the runner's own copy, `apps/runner/node_modules/playwright-core/lib/coreBundle.js`):

- `_validateHostRequirementsForExecutableIfNeeded` (`coreBundle.js:35344-35360`) runs this:
  `markerFile = join(executable.directory, "DEPENDENCIES_VALIDATED")`. If the file is missing or its mtime is older
  than 30 days, it validates the host libraries and then calls `fs.promises.writeFile(markerFile, "")`, ignoring any
  error.
- It runs at every browser launch that goes through the registry, that is, without `executablePath`
  (`coreBundle.js:41592-41601`). For the headless shell, `executable.directory` is
  `<PLAYWRIGHT_BROWSERS_PATH>/chromium_headless_shell-<rev>` (`coreBundle.js:34404, 34909`): the pinned folder itself.
- `INSTALLATION_COMPLETE` is written only by `playwright install` (never run here), and by our installer, before the
  rename. Nothing writes it after the install.

Who launches through the registry with the shared cache since GWP-66? Every E2E run that gets
`PLAYWRIGHT_BROWSERS_PATH=<toolchainsRoot>/playwright-browsers`:

- tester shifts (`shifts/supervisor.ts:2259-2276`)
- `aom run` services and handoff checks (`runs/manager.ts:1216, 1267`, via `runner.ts:1177`)
- the recipe box (`box/tool-box.ts:774`)

Under bubblewrap with the folder read-only, the write fails silently. A process that can write the folder creates the
file. Examples: a run in sandbox mode `off`, a runtime without the sandbox, or any unboxed Playwright run as the runner
user. That changes the tree: the hash covers names, so a new file always counts (`box/tree-hash.ts:263-319`).

The runner's own PDF renderer passes `executablePath` (`storage/pdf.ts:204-208`), so Playwright takes the
`customExecutablePath` branch and skips this write.

I could not read the prod folder or log from this shift (both are outside my sandbox, and `aom devops` is not available
to this role). The timing fits a later write: the install at 08:42 was pinned, and the flag came 76 minutes later, at
the first E2E launch that could write the folder. A missing pin would have been flagged at the first session start
after 08:42. **One-line confirmation for the owner/DevOps:**
`ls -la --time-style=full-iso ~/.local/share/guildwise/toolchains/playwright-browsers/chromium_headless_shell-1254/`.
`DEPENDENCIES_VALIDATED` should show an mtime of about 09:58, later than `INSTALLATION_COMPLETE` (about 08:42). The
trust step's "what changed" view lists the same single added file.

### 3. What the hash does with a rewrite

The tree hash covers name, kind, permission bits and content, not mtime (`tree-hash.ts:284-317`). Playwright's 30-day
re-validation rewrites the existing marker in place: `writeFile` with `""` truncates, which keeps the mode and inode.
That does **not** change the hash. Only creating the file (or deleting it, or giving it other content or mode) does.

## Options

| | Option | Integrity check | Size | Verdict |
|---|---|---|---|---|
| A | **Write `DEPENDENCIES_VALIDATED` as a second install marker, in staging, before the rename.** Fill it in once, under the ensure lock, for installs that predate it | Unchanged: no exclusion, the marker is pinned like every other file | ~40 product lines | **Recommended** |
| B | Named exclusion of `<tc>/playwright-browsers/chromium_headless_shell-*/DEPENDENCIES_VALIDATED` in `TreePins.excludeOf` | Weaker: `tree-hash` excludes only top-level real directories today. It would need file-level exclusion in the walk, in `warmTree`, in the manifest and in the link rule. The excluded path could then hold any content | ~100 lines in the most sensitive code | Rejected |
| C | Set `PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1` wherever the shared path is handed out | Unchanged, but any new consumer that forgets it brings the bug back. Playwright prints a stderr line on every launch | Small, spread over 4 sites | Rejected as the fix (fragile) |
| D | Make the browser folder read-only (`chmod a-w`) after install | Unchanged | Every `replace` reinstall and `rmSync` must undo it first | Rejected (more moving parts than A) |

Option A meets requirement 4's first branch ("written before the pin is recorded"). It needs no exclusion rule, so the
constraint "never a wildcard" cannot be broken.

What A gives up: for 30 days after the install, Playwright skips its own host-library check, so a host without
Chromium's libraries gets a raw loader error at launch instead of Playwright's friendlier message. The runner already
reports missing libraries itself (`chromiumLibraryReport` in `toolchain/ensure.ts:476-482`, and the library check in
`setup`/`pdf-renderer install`). When the libraries are missing, Playwright's check throws without writing anyway, so a
marker written by us is the only way the folder stays stable once the owner installs the libraries later.

## Design (Option A)

### Files and changes

1. **`apps/runner/src/toolchain/playwright.ts`**
   - Add the named marker list next to `MARKER`:
     ```ts
     const MARKER = 'INSTALLATION_COMPLETE';
     /**
      * Playwright's "host libraries checked" marker. A launch through Playwright's registry (no executablePath) writes it
      * into the browser folder when it is missing or older than 30 days. Written here, before the folder is moved into
      * place, it is part of the pinned tree from the start; Playwright's later rewrite (empty, same mode) leaves the tree
      * hash unchanged.
      */
     export const PLAYWRIGHT_DEPS_MARKER = 'DEPENDENCIES_VALIDATED';
     /** Every file Playwright itself may write into the browser folder after an install: all written at install time. */
     export const PLAYWRIGHT_MARKERS = [MARKER, PLAYWRIGHT_DEPS_MARKER] as const;
     ```
   - `playwrightChromiumUserInstall`: `markers: [...PLAYWRIGHT_MARKERS]`. Keep `present` as `INSTALLATION_COMPLETE`,
     so an existing install is **not** downloaded again.
   - Add the one-time fill for installs made by 1.10.3/1.10.4, which have `INSTALLATION_COMPLETE` but no
     `DEPENDENCIES_VALIDATED`:
     ```ts
     /** A complete install that lacks a marker this runner writes at install time (installed by runner 1.10.3/1.10.4). */
     export function chromiumMarkersIncomplete(browsersPath: string, revision: string): boolean {
       const dir = join(browsersPath, `chromium_headless_shell-${revision}`);
       return existsSync(join(dir, MARKER)) && !lexists(join(dir, PLAYWRIGHT_DEPS_MARKER));
     }
     /**
      * Writes the missing marker(s) into a complete install. Only for callers that hold the tool folder's install path
      * (env.ensure under the ensure lock, which pins afterwards; the CLI inside keepingToolPin). Returns what it wrote.
      */
     export function completeChromiumMarkers(browsersPath: string, revision: string): string[] {
       const dir = join(browsersPath, `chromium_headless_shell-${revision}`);
       if (!existsSync(join(dir, MARKER))) return [];
       const wrote: string[] = [];
       for (const m of PLAYWRIGHT_MARKERS) {
         const p = join(dir, m);
         if (lexists(p)) continue;              // lstat: a link of that name is left for the tree hash to judge
         writeFileSync(p, '', { flag: 'wx' });  // O_EXCL: never follows or overwrites anything
         wrote.push(m);
       }
       return wrote;
     }
     ```
     (`lexists` = `lstatSync` that does not throw. Use the same default mode the installer's
     `writeFileSync(join(content, m), '')` uses, so a filled-in folder hashes the same as a fresh install.)
   - `installPlaywrightChromium` (CLI/setup): after an `ok` result, call `completeChromiumMarkers` for the requested
     build. Get the revision with `chromiumRequestFor(params, platform, arch)` and the root with an optional
     `root = toolchainsRoot()` argument. The caller's `keepingToolPin` pins afterwards. If the folder was not clean before,
     `keepingToolPin` still refuses to pin, as today.

2. **`apps/runner/src/toolchain/ensure.ts`**, `ensureTool`, playwright branch (`ensure.ts:1076-1092`). When the probe
   is `ok`, the tool is `PLAYWRIGHT_TOOL_ID` and `deps.allowInstalls !== false`, call
   `completeChromiumMarkers(playwrightBrowsersPath(deps.toolchainsRoot), r.build.revision)` inside a try/catch. Log
   `Playwright Chromium: completed the browser folder (DEPENDENCIES_VALIDATED)` when it wrote something. On error, log a
   warning and never fail the tool. This runs inside `ensureEnvLocked`, so the `finally` pin covers it. Never call it
   from `planEnvironment`: a plan writes nothing.

3. **`apps/runner/src/runner.ts`**, `repairPdfRenderer`. Today it returns when `st.ready`. Instead, when the browser
   is ready but `chromiumMarkersIncomplete(...)` (use `runnerChromiumStatus({ root: tc })` for path and revision), log
   `pdf renderer: completing the shared browser folder under the tool folder pin`. Then run the same ensure call
   (`this.opts.pdfBrowserEnsure ?? ensurePinnedTool`), still in the background task: no download, ensure lock, pin at
   the end. Every workstation that was updated through 1.10.3/1.10.4 is fixed once, at the first start of this version,
   before any E2E launch can write the file. The rest of the repair stays as it is (background, abortable, start never
   waits).

4. **No change** to `box/tool-box.ts` (`TreePins`, `excludeOf`), `box/tree-hash.ts`, the integrity check
   (`noteTreeStatus`, `toolsOffNote`, `recheckTreeSteps`), `keepingToolPin`, or `storage/pdf.ts`. No new pinning
   mechanism, no exclusion rule.

### Data model / API

No schema, wire or file-format change. New exports: `PLAYWRIGHT_DEPS_MARKER`, `PLAYWRIGHT_MARKERS`,
`chromiumMarkersIncomplete` and `completeChromiumMarkers` in `toolchain/playwright.ts`, plus an optional `root` on
`installPlaywrightChromium`.

### How each requirement / acceptance criterion maps

| Card item | Design |
|---|---|
| R1: every install path records a new pin | Runner: `ensureEnvLocked` `finally` (existing). CLI/setup: `keepingToolPin` (existing). The new tests prove the pin **equals** the post-install tree |
| R2: same ensure lock | Runner path: `withEnsureLock`, already in place, and the fill-in runs inside it. CLI: refuses while the runner runs (`cli.ts:930`), `keepingToolPin` only pins a folder that was clean before |
| R3: reuse the existing path | Yes, no second mechanism |
| R4: Playwright's markers written before the pin, or excluded by a named rule | Both markers are written in staging before the rename (`PLAYWRIGHT_MARKERS`). Older installs are filled in under the lock before the pin. No exclusion rule |
| R5: failed install leaves the pin alone | Unchanged: staging is outside the root, nothing is moved on failure, and the `finally` pin re-records an unchanged root. Covered by a new test |
| R6: outside changes still flagged | No change to hash, exclusions or check. Covered by new tests (a non-marker file, and deleting or changing the marker) |
| AC1 delete browser, reinstall, check clean | Test 1 below |
| AC2 markers do not fail the check | Tests 1 and 2: both markers exist before the pin. A Playwright-style rewrite (`writeFileSync(p,'')`, then an mtime 31 days older) keeps `ok` |
| AC3 manual change flagged | Test 3 |
| AC4 lock ordering during install | Test 4 (and the existing "waits for the ensure lock") |
| AC5 failed install, pin unchanged | Test 5 |
| AC6 CLI/setup still pin | Test 6 |
| AC7 prod log after next update | Manual (test plan step 4). Fill-in at first start, then no flag at later E2E launches |

### Tests for the builder

Real installer as in `test/runner-pdf-repair.test.ts` (the stored zip, `vi.mock` of `pins.ts`, `machine()`). Build the
`TreePins` for assertions with `{ toolchainsRoot: tc }`, as the runner does, so the `devops` exclusion matches.

1. `runner-pdf-repair.test.ts`: **repair, then the check is clean.** Record `pinBefore`, run the repair, then assert:
   - `status(tc).state === 'ok'`, and the pin differs from `pinBefore`
   - `INSTALLATION_COMPLETE` and `DEPENDENCIES_VALIDATED` both exist in `chromium_headless_shell-1254`
   - no `toolchain.trust` step is open (`approvals.list()`), and the toolchains resolve with the tool folder in
     `readDirs`

   Then simulate Playwright's launch: `writeFileSync(DEPENDENCIES_VALIDATED, '')` and `utimesSync` it 31 days back,
   `clearMemo`, `warm`, and expect the status to still be `ok`.
2. **Older install filled in.** Lay out a folder with only `INSTALLATION_COMPLETE` (as 1.10.3 left it) and pin it. Use
   a fake `pdf` whose status is `ready` and the real `ensurePinnedTool`. Run the repair and assert: no download, the
   marker is written, the status is `ok`, and the pin has changed.
3. **Outside change still flagged.** After test 1's state, try each of these in turn: (a) add
   `chromium_headless_shell-1254/chrome-headless-shell-linux64/extra`; (b) delete `DEPENDENCIES_VALIDATED`; (c) write
   `x` into it. Each time, assert `status(tc).state === 'changed'`, a `toolchain.trust:<tc>:<hash>` step is raised, and
   the session note contains "changed outside Guildwise's own installs".
4. **Lock ordering.** Make `download` wait on a promise. While it waits: `runningBefore()` has `tc`, the status
   stays `ok` (staging is outside the root), no trust step is raised, and a second `withEnsureLock` caller has not
   started. Release it, then assert the status is `ok` and the pin covers the browser.
5. **Failed install.** Use a `download` that throws, and separately a zip whose digest does not match. Assert that
   `roots[tc]` equals the value before the repair, there is no `chromium_headless_shell-1254` folder, the status is
   `ok`, and the log says "background install failed".
6. **CLI / setup** (`test/extras.test.ts` or a new `toolchain-playwright-cli-pin.test.ts`): run `keepingToolPin`
   around `installPlaywrightChromium` with an installer stub that writes the real layout through `runUserInstall` (or
   `createUserInstaller` with the stub download). Assert that the pin equals `fullHash(tc)` afterwards and that both
   markers exist. When the folder was dirty before, assert it is not pinned (unchanged behaviour).
7. Unit tests: `playwrightChromiumUserInstall` returns `markers` equal to `['INSTALLATION_COMPLETE',
   'DEPENDENCIES_VALIDATED']`. Extend the existing assertion at `toolchain-playwright.test.ts:267`. Also test
   `completeChromiumMarkers`: it writes only into a complete install, never overwrites, and leaves a symlink of that
   name alone.

The `describe` block in `runner-pdf-repair.test.ts` that runs on Linux x64 already **fails inside this agent sandbox on
the base commit**: no download happens, most likely because the tool box (bubblewrap) cannot start nested. The builder
should confirm this once on base and leave these tests for CI and the tester, rather than chase it. The other tests
(markers, `completeChromiumMarkers`, CLI pin, `user-install`) run anywhere.

Existing suites to re-run for regressions: `user-install.test.ts`, `user-install-lock.test.ts`,
`toolchain-playwright*.test.ts`, `extras.test.ts`, `pdf-*.test.ts`, `runner-pdf-repair.test.ts`, and the tree-pin and
tool-box suites (`grep -l TreePins test/`).

## Risks

- **Not confirmed on prod.** If the prod listing shows no `DEPENDENCIES_VALIDATED`, or the trust step's "what changed"
  names another path, the cause is different. The stronger test 1 then shows whether the repair's pin is the gap. Ask
  for the `ls` above during the test stage.
- **30 days without Playwright's library check** (see Options). The runner's own library report covers it.
- **A different revision** (a repository that pins another Playwright version) gets its own folder through the same
  resolver, so it gets both markers too.
- **Other writers.** Any other file Playwright might add later would still be flagged. For 1.65 these two markers are
  the full list (`.links` and `__dirlock` belong to `playwright install`, which is never run).
- **Out of scope, follow-up:** one optional hardening is to add `PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS` to unboxed
  E2E runs. It is not needed for this fix.

## Recommendation

Build Option A. Write `DEPENDENCIES_VALIDATED` together with `INSTALLATION_COMPLETE` in staging, before the atomic
rename. Fill it in once, under the ensure lock, for installs that predate it, in `ensureTool` and at the PDF repair
when the browser is ready but incomplete, and in the CLI install inside `keepingToolPin`. Strengthen the repair test so
it proves the pin equals the installed tree. The integrity check, `TreePins` and the exclusion list stay as they are.
