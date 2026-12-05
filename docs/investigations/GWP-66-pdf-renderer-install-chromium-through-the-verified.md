# GWP-66: PDF renderer installs Chromium through the verified installer and the shared cache

> **Revision 1 (2026-12-05), after GWP-64 and GWP-65 landed.** Assumptions 2, 3 and 4 hold. Assumption 1 does not:
> GWP-65 merged with **no platform pinned** (`PLAYWRIGHT_CHROMIUM.builds['1254'].files` is still `{}`, owner decision
> "merge without pins for now, feature stays inert"). The design is unchanged. What changes: the renderer tells an
> unpinned platform apart with the new `chromiumPlatformPinned` (§2), the findings name the new `chromiumRequestFor`,
> and the release consequence is spelled out (see "Assumptions" and "Risks"): until the digests are pinned, every
> platform, including the prod workstation, has PDF copies off after this change.

## Question

The PDF renderer (`apps/runner/src/storage/pdf.ts`) downloads its own Chrome Headless Shell with
`playwright install --only-shell chromium` into `<dataDir>/browsers`. That download has no checksum, and it skips the
verified user-space installer that the tester flow uses (GWP-35/36). How should the renderer, its start-up repair,
`doctor` and the `pdf-renderer` CLI command get the browser from the verified installer and the shared cache
`<toolchainsRoot>/playwright-browsers`, without racing Check again, and with a clear error on a platform that has no
pinned digest?

## Findings

### What the code does today

| Place | Today |
| --- | --- |
| `storage/pdf.ts` `chromiumPdfRenderer` | `browsersPath` option (the doc says `<data dir>/browsers`). `install()` spawns `node <playwright-core>/cli.js install --only-shell chromium` with `PLAYWRIGHT_BROWSERS_PATH=browsersPath` (execa, test seam `cli`). `status()` and `launch()` use `headlessShellInstalled(browsersPath)`, which reads the revision from playwright-core's `browsers.json` and checks `chromium_headless_shell-<rev>/INSTALLATION_COMPLETE`. `launch()` lets playwright-core find the executable through `PLAYWRIGHT_BROWSERS_PATH` (set only while the module loads, in `loadPlaywright`). |
| `runner.ts:983` | `chromiumPdfRenderer({ browsersPath: join(this.paths.root, 'browsers') })`. |
| `runner.ts:2022` `repairPdfRenderer` | At start (not under VITEST unless `pdfRepair`), if `status()` is not ready, calls `pdf.install()` in the background, with **no lock** and **no tool folder pin**. `stop()` aborts it and waits for it (`runner.ts:2000-2002`). |
| `cli.ts:706` doctor | `chromiumPdfRenderer({ browsersPath: <data>/browsers }).status()`; the "missing" text points to `pdf-renderer install`. |
| `cli.ts:907` `pdfRendererCmd` | `status` or `install` (the latter calls `r.install`, so the unverified spawn). |
| Installer templates (`apps/server/src/installer/templates/linux.sh:215`, `macos.sh:99`) | `runner pdf-renderer install`, never fatal, run **before** the service starts (`linux.sh:365` comes before `install_service`). |
| `storage/service.ts:875` `derivePdf` | Only calls `render()`. The `PdfError.code` goes over the wire in a zod enum (`packages/shared/src/protocol/runner.ts:2758`: `pdf_unavailable` / `pdf_failed` / `pdf_timeout` / `pdf_write_failed`), and the server reads it too (`storage-relay/hub.ts:41`, `public-forms/routes.ts:1503`). |

### What the verified path already offers (`toolchain/playwright.ts`, `user-install.ts`, `ensure.ts`)

- `playwrightBrowsersPath(tcRoot)` = `<tcRoot>/playwright-browsers`. The install folder is
  `chromium_headless_shell-<revision>`, with the executable at `<file.dir>/chrome-headless-shell` and an
  `INSTALLATION_COMPLETE` marker written **into the staged content before the atomic rename**. A folder that is present
  is therefore always complete, and a process killed mid-download leaves only `<root>.stage` behind, which the next run
  cleans up.
- `chromiumBuildFor(version, platform, arch)` gives `{ ok, revision, browserVersion, folder, exe, url, sha256 }`, or
  `{ ok:false, reason:'platform' }` when the platform has no pinned file (message `NOT_MANAGED`, "Playwright's Chromium
  is not managed by Guildwise on this platform"), or `{ ok:false, reason:'version' }` for a Playwright version without a
  pinned build.
- **Landed with GWP-65:** `chromiumPlatformPinned(platform, arch)` (is any build pinned for this platform) and
  `chromiumRequestFor(params, platform, arch)` → `build | skip | fail`, deciding platform first, then version, then
  build. `playwrightChromiumUserInstall`, `planEnvironment` and `ensureTool` all use it. In `ensureTool` an unpinned
  platform still gives `status:'skipped'` (nothing downloaded); a `fail` gives `status:'failed'`. With `params: {}`
  (the repair's extra-tool path) `playwrightPin` is unset, so a missing version is a `skip`, never the lockfile failure.
- `runnerChromiumStatus({ root })` gives the runner's own playwright-core version, mapped to the pinned build, plus
  whether it is installed in the shared cache. `chromiumInstalled(browsersPath, revision)` checks the marker.
  Unchanged by GWP-65; its `supported:false` reason is the `chromiumBuildFor` message.
- `installPlaywrightChromium({ log, installer })` and `playwrightChromiumUserInstall` install through the
  checksum-verified installer. Setup's `installE2eBrowserNow` (`setup/command.ts:26`) adds the one-message `ldd`
  library check, and setup wraps it in `keepingToolPin(policyDir(), ...)`.
- **The ensure lock** (`toolchain/ensure-lock.ts` `withEnsureLock`) is an in-process promise mutex. Every pairing of the
  account shares the tool folder, and all of them run in one process. **The tool folder pin** is applied by
  `Runner.ensureEnvLocked` (`runner.ts:2805-2955`). That method warms and verifies the tree pins (`before`), refuses
  installs into a changed folder (`allowInstalls`), runs the recipe box on Linux (bubblewrap required), blocks
  user-space installs while an approved outside run is active (`userInstallBlocked`), and pins the verified roots in
  `finally` (`treePins.pinAsync`).
- `Runner.toolchainEnsure` (`runner.ts:4324`) already installs a **catalogued tool whose version is fixed in code**
  (`versionPinned && userInstall`, which `playwright-chromium` is: `stacks.ts:794-795`) with no repository. It calls
  `this.ensureEnv(payload with 'none.invalid/no-repository', { toolsOnly, onlyTools:[id], extraTools:[id] })` and
  picks the report item whose `stack !== 'repository'`. That is exactly the lock + box + pin path the repair needs.
  With params `{}`, `playwrightVersionFor` falls back to the runner's own playwright-core version, so this installs
  **the same revision the renderer launches**.
- `toolchain-playwright.test.ts` ("keeps in step with the runner's own playwright-core revision") already guarantees
  that the pinned revision for the runner's playwright-core equals its `browsers.json` headless-shell revision. The
  runner resolves `playwright-core@1.65.0` (revision 1254).
- `user-install.ts` downloads with plain `fetch(url, { redirect: 'follow' })` (`defaultDownload`, lines 199/206), not
  `pinned-fetch.ts`. This card's code therefore does **not** depend on GWP-64.
- **Pins today:** `PLAYWRIGHT_CHROMIUM.builds['1254'].files` is `{}`. No platform is pinned, so `runnerChromiumStatus`
  returns `supported:false` everywhere and `ensureTool` skips the tool everywhere.

## Options

### A. Where the browser comes from

| Option | For | Against |
| --- | --- | --- |
| A1. Renderer keeps `install()`, which now calls `installPlaywrightChromium` | Small diff | The renderer still downloads by itself, outside the lock and the pin, so it fails AC 3. |
| **A2. The renderer never downloads. `PdfRenderer` loses `install()`; it only locates the shared copy. The download is done by the runner (repair) and the CLI, through the existing verified entry points.** | "No `playwright install` in the renderer" holds by construction. One installer, one cache. The repair reuses the lock and pin code that already exists. | Changes the interface (three test fakes lose `install`). |

### B. How the start-up repair takes the lock and the pin

| Option | For | Against |
| --- | --- | --- |
| B1. `withEnsureLock(() => keepingToolPin(...installPlaywrightChromium))` written again in the runner | Self-contained | Duplicates `ensureEnvLocked` (box, `before` set, outside-run block, memo clearing, S6 handling), and `keepingToolPin` uses a fresh `TreePins` beside the runner's memoised one. The two would drift apart. |
| **B2. Factor `toolchainEnsure`'s pinned-tool branch into `Runner.ensurePinnedTool(toolId)` and call it from both `toolchainEnsure` and the repair** | Same lock, same pin, same box, same `userInstallBlocked`, same ldd check, same log as Check again. Two concurrent calls queue, and the second sees `INSTALLATION_COMPLETE`, so there is one download. | On Linux it needs bubblewrap, as every `env.ensure` does (the installer baseline has it). It cannot be cancelled in the middle (see Risks). |

### C. The unpinned-platform error

| Option | For | Against |
| --- | --- | --- |
| C1. New wire code `pdf_unverified` | Distinct on the server | Needs a change to the shared zod enum, the server types and routes, and compatibility with older servers. Out of scope. |
| **C2. Keep the code `pdf_unavailable` on the wire. `PdfError` gains a local `detail` (and a `reason`) that the runner log, doctor and the CLI show.** | No protocol change. The text is clear wherever a person reads it. | The server still only sees "unavailable" (same as today). |

## Recommendation

Use **A2 + B2 + C2**. Also, inside the runner, launch the shared browser only while the Guildwise tool folder
verifies, using the same predicate run environments use for `PLAYWRIGHT_BROWSERS_PATH`. That follows tool-pin-lib B1:
nothing runs from a tool folder that changed outside Guildwise.

## Design

### 1. `apps/runner/src/toolchain/playwright.ts`

Extend `RunnerChromiumStatus` (supported branch) with the absolute executable path and the browser version, so the
renderer does not need playwright-core's resolution or `browsers.json`:

```ts
export type RunnerChromiumStatus =
  | { supported: false; reason: string }
  | {
      supported: true;
      version: string;          // runner's playwright-core
      revision: string;
      browserVersion: string;   // e.g. 158.0.8127.18
      installed: boolean;       // INSTALLATION_COMPLETE present
      browsersPath: string;     // <root>/playwright-browsers
      executablePath: string;   // join(browsersPath, b.folder, b.exe)
    };
```

`runnerChromiumStatus` fills the two new fields from `chromiumBuildFor` (`b.browserVersion`, `b.folder`, `b.exe`).
Existing callers (setup) ignore them. Do not touch `chromiumRequestFor`, `chromiumPlatformPinned` or the pins values
(GWP-65 owns them).

### 2. `apps/runner/src/storage/pdf.ts`

- **Remove** `install()` from `PdfRenderer`, the `cli` option, `playwrightCli()`, `headlessShellInstalled()`, the execa
  import and every `install --only-shell` string. Remove `createRequire`/`readFileSync` if they are no longer used.
- `PdfError`:
  ```ts
  export type PdfUnavailableReason = 'unpinned' | 'missing' | 'untrusted' | 'launch';
  export class PdfError extends Error {
    constructor(readonly code: PdfFailure, readonly detail?: string, readonly reason?: PdfUnavailableReason) {
      super(detail ? `${code}: ${detail}` : code);
      this.name = 'PdfError';
    }
  }
  ```
  `detail` is a fixed string the runner writes itself (never HTML or answer text). The wire still carries only `code`.
- `status()` returns a richer shape (exported type):
  ```ts
  export type PdfStatus =
    | { ready: true; version?: string; executablePath: string; browsersPath: string }
    | { ready: false; reason: 'unpinned' | 'missing' | 'untrusted'; detail: string; browsersPath?: string };
  ```
- Options:
  ```ts
  export interface ChromiumPdfOptions {
    /** The Guildwise tool folder; the browser is <root>/playwright-browsers/chromium_headless_shell-<rev>. Default toolchainsRoot(). */
    toolchainsRoot?: string;
    /** Why the shared copy must not be launched now (the tool folder changed), or null. Default: always usable. */
    untrusted?: () => string | null;
    /** Test seam: where the runner's pinned build is (default runnerChromiumStatus({ root })). */
    locate?: () => RunnerChromiumStatus;
    /** Test seam: a browser binary at this path instead of the located one (kept). */
    executablePath?: string;
    idleMs?: number;
    maxConcurrent?: number;
  }
  ```
- One private `resolveBrowser(): PdfStatus` used by both `status()` and `launch()`:
  1. With `o.executablePath` (test seam): ready if it exists.
  2. `s = locate()`. If `!s.supported`: `{ ready:false, reason:'unpinned', detail }`, where `detail` is
     `no verified Chromium for this platform (<platform>-<arch>)` when `!chromiumPlatformPinned(process.platform, process.arch)`
     (the case on every platform today), and otherwise `no verified Chromium for this runner: <s.reason>` (a runner
     playwright-core version with no pinned build, or an unknown version). Decide with `chromiumPlatformPinned`
     rather than by matching the message text.
  3. If `!s.installed`: `{ ready:false, reason:'missing', detail:'the verified Chromium <browserVersion> (revision <rev>) is not in <browsersPath> yet' }`.
  4. If `untrusted?.()` returns a reason: `{ ready:false, reason:'untrusted', detail }`.
  5. Otherwise ready, with `executablePath: s.executablePath`.
- `launch()`: when not ready, throw `new PdfError('pdf_unavailable', st.detail, st.reason)`. Otherwise
  `loadPlaywright(st.browsersPath)` and `chromium.launch({ headless:true, args, executablePath: st.executablePath })`.
  Always pass the executable explicitly. A launch failure becomes `PdfError('pdf_unavailable', 'the browser did not start', 'launch')`.
  **Do not** swallow an existing `PdfError` in the `catch` (today every error turns into a bare `pdf_unavailable`).
- `render()` keeps its error mapping. `PdfError` passes through unchanged, so the unpinned case surfaces with its detail.
- Nothing in this file spawns a process any more.

### 3. `apps/runner/src/runner.ts`

- **Renderer** (line ~983):
  ```ts
  const tcRoot = opts.toolchainsRoot ?? toolchainsRoot();
  this.pdf = opts.pdfRenderer ?? chromiumPdfRenderer({
    toolchainsRoot: tcRoot,
    untrusted: () => (this.sharedBrowsersUsable(tcRoot) ? null :
      'the Guildwise tool folder changed outside Guildwise: run the trust step on the Desk'),
  });
  ```
  Extract `private sharedBrowsersUsable(root)` from the `browsersPath` callback at line ~1133
  (`this.toolchains.resolve().readDirs.includes(root)`) and use it in both places, so run environments and the PDF
  renderer agree on when the shared cache may be used.
- **`ensurePinnedTool`** (new, private), factored out of `toolchainEnsure`'s "no repository, pinned tool" branch:
  ```ts
  /** A catalogued tool whose version is fixed in code, through env.ensure: the ensure lock, the recipe box and the tool folder pin. */
  private async ensurePinnedTool(toolId: string, o: { requestId?: string; projectId?: string } = {}): Promise<ToolReport | undefined> {
    const report = await this.ensureEnv(EnvEnsurePayloadSchema.parse({
      requestId: o.requestId ?? uuidv7(),
      projectId: o.projectId ?? '00000000-0000-4000-8000-000000000000',
      repos: [{ repoId: '00000000-0000-4000-8000-000000000000', name: 'no-repository',
                remoteUrlNormalized: 'none.invalid/no-repository', projectPath: '' }],
      access: { allowInstall: true, allowDocker: false, sudo: false, allowedPaths: [] },
    }), { toolsOnly: true, onlyTools: [toolId], extraTools: [toolId] });
    return report.tools.find((t) => t.stack !== 'repository');
  }
  ```
  `toolchainEnsure` keeps its policy check (`toolDownloadsAllowed`), its `ensureBusy()` early answer and its repository
  branch. Only the `urls.size === 0 && pinnedTool` case calls the helper; the behaviour stays the same.
- **`repairPdfRenderer`** (line ~2022): no `pdf.install`.
  ```ts
  const done = (async () => {
    const st = await this.pdf.status();
    if (st.ready || abort.signal.aborted) return;
    if (st.reason === 'unpinned') { this.log.info(`pdf renderer: ${st.detail}; PDF copies of form answers stay off`); return; }
    if (st.reason === 'untrusted') { this.log.warn(`pdf renderer: ${st.detail}`); return; }
    this.log.info('pdf renderer: browser missing, installing the verified copy in the background');
    const t = await (this.opts.pdfBrowserEnsure ?? (() => this.ensurePinnedTool(PLAYWRIGHT_TOOL_ID)))();
    if (abort.signal.aborted) return;
    if (t && (t.status === 'ok' || t.status === 'installed')) this.log.info(`pdf renderer: browser ${t.status} (shared copy)`);
    else this.log.warn(`pdf renderer: background install failed: ${t?.detail ?? 'no report'} (run \`guildwise-runner pdf-renderer install\` or Check again)`);
  })().catch(...)
  ```
  `opts.pdfBrowserEnsure` is an optional test seam. Production always uses `ensurePinnedTool`. A `skipped` or
  `failed` report (the `chromiumRequestFor` skip/fail branches of `ensureTool`) falls into the warn line with its
  detail; on today's pins the repair never gets there, because `status()` is already `unpinned`.
- **`stop()`** (line ~2000): fix the comment (nothing writes into `<data dir>/browsers` any more). Abort, then
  `await Promise.race([done, grace])` with the existing `exitGraceMs`. A verified install cannot be cancelled in the
  middle, and its stage-then-rename means an exit mid-download never leaves a broken folder. The repair checks
  `abort.signal.aborted` before it calls ensure, so a stopped runner does not start one.
- **Download policy:** the repair does **not** add a `toolDownloadsAllowed` gate. Today the renderer downloads at start
  without asking, and the new download is strictly safer (a pinned URL and sha256 compiled into the runner release).
  It still respects `userInstallBlocked` (no install while an approved outside run is active) and a changed tool folder
  (`TOOL_FOLDER_CHANGED`), because both come with `ensureEnvLocked`.
- **Test seam for the install:** add `userInstallDeps?: Partial<UserInstallDeps>` to the runner options and merge it
  into `createUserInstaller({...})` in `ensureEnvLocked`. Tests can then stub `download`, `accountHome` and `home`,
  so they never touch the network or the real account home.

### 4. `apps/runner/src/cli.ts`

- **doctor** (line ~706):
  `chromiumPdfRenderer({ toolchainsRoot: toolchainsRoot() }).status()`. No trust check: doctor never hashes the tool
  folder. Lines:
  - ready: `ready (Chrome Headless Shell <browserVersion>, shared verified copy in <browsersPath>)`
  - unpinned (`warn`): `<detail>: PDF copies of form answers stay off` (for example `no verified Chromium for this platform (linux-x64): ...`)
  - missing (`warn`): `missing: run guildwise-runner pdf-renderer install (the runner also installs it on start)`
  - if `<dataDir>/browsers` exists, add a line: `<path> is no longer used and can be removed`. It is information only,
    and nothing is deleted.
- **`pdfRendererCmd`** (line ~907; also fix the duplicated JSDoc above it):
  - `status`: print the same three texts; exit 1 when not ready.
  - `install`:
    1. If status is `unpinned`, print the detail, exit 1 and download nothing.
    2. If status is ready, print "already installed", exit 0.
    3. If a runner of any selected pairing is alive (`runnerAlive(paths.status)`, as `rotate-token` checks), refuse
       with exit 1: `the runner is running: it installs the verified browser itself (restart it, or use Check again)`.
       The runner's lock is per process, so a second process must not install at the same time (see Risks). The
       installer templates call this before the service starts, so on a fresh install it runs normally.
    4. Otherwise run `keepingToolPin(policyDir(), () => installE2eBrowserNow(log), undefined, log)` from
       `setup/command.ts`. This is the same verified path and the same one-message `ldd` report as setup item 11, and
       it keeps the tool folder pin. Print the libs message if there is one, and exit 1 when `!r.ok`.
- Update the command description (`cli.ts:1914`): "install or check the verified browser ... (shared with E2E tests)".
- With today's pins, `install` in the installer templates prints the unpinned line and exits 1; the templates already
  treat it as non-fatal, so a fresh install still finishes.

### 5. `apps/runner/src/storage/service.ts`

Unchanged, apart from an optional log aid: when `err instanceof PdfError && err.reason`, append ` reason=<reason>`
to the `storage.pdf` line. That is local only; the wire code is unchanged.

### 6. Docs (`docs/RUNNER.md`)

- Section "PDF copy of form answers" (line ~1152): the renderer uses the shared verified copy in
  `~/.local/share/guildwise/toolchains/playwright-browsers/chromium_headless_shell-<rev>`, the same one tester shifts
  use (downloaded once per revision). `playwright install` is never run. On a platform with no pinned digest PDF copies
  stay off, with "no verified Chromium for this platform". **State plainly that no platform is pinned yet** (same
  wording as the tester-browser paragraph: until the digests for Chrome 158.0.8127.18 are added to `pins.ts`), so today
  PDF copies are off on every platform; native Windows always. `<data dir>/browsers` is no longer used and can be
  removed by hand; the runner does not delete it. Remove the stale `--with-deps` sentence: missing libraries are
  reported once by the ldd check, with the owner command.
- Line ~924 (installer baseline): "Headless Chromium is downloaded by the runner itself, checksum-verified, into the
  shared cache (once a platform is pinned)".
- End of the "browser for tester shifts" paragraph (line ~3467, after GWP-65's rewrite it still ends with "The PDF
  renderer keeps its own browser in `<data dir>/browsers` (unchanged)"): replace that sentence with "The PDF renderer
  uses the same shared copy (its start-up repair is an `env.ensure` of this one tool, under the same lock and pin)".
- `CHANGELOG.md` (Unreleased): one "Changed" line: the PDF renderer uses the checksum-verified shared Chromium and no
  longer runs `playwright install`; on a platform without a pinned digest (today all) PDF copies are off with a clear
  message; `<data dir>/browsers` can be removed.
- Installer templates: no change needed (the `runner pdf-renderer install` step stays and never fails the install).

### 7. Tests (unit only)

The shipped pins are empty, so **every test that needs a pinned platform must mock `pins.ts`** the way
`toolchain-playwright.test.ts` does (`vi.mock('../src/toolchain/pins.ts', ...)` with a linux-x64 file for revision
1254). Simulate an unpinned platform either with an unmocked test file (the real empty table) or with GWP-65's
delete/restore pattern on `PLAYWRIGHT_CHROMIUM.builds['1254'].files['linux-x64']`.

| File | Cases |
| --- | --- |
| `test/pdf-headless-shell.test.ts` (rewrite) | Use a `locate` stub (or the mocked pins). **Pinned + installed**: status ready, and `executablePath` = `<root>/playwright-browsers/chromium_headless_shell-1254/<dir>/chrome-headless-shell`. **Pinned, folder without marker**: `missing`. **Unpinned**: `{ready:false, reason:'unpinned'}`, and `render()` rejects with a `PdfError` whose code is `pdf_unavailable`, with reason `unpinned` and a detail that contains "no verified Chromium for this platform". **Pinned platform, runner version without a build**: `unpinned` with "for this runner". **`untrusted` callback**: not ready and render refuses. Keep the real-browser case (skipIf no cached shell), now through `executablePath`. |
| new `test/pdf-no-install.test.ts` (or in the same file) | `vi.mock('execa')` and `vi.spyOn(child_process, 'spawn'/'execFile')`. With a pinned stub, call status, render (with a fake playwright via the `executablePath` seam or `vi.mock('playwright-core')`) and close: **no spawn at all**. Also assert that `'install'` / `playwrightCli` is no longer exported (a module-shape check), and that `PdfRenderer` has no `install` key. |
| `test/runner-pdf-repair.test.ts` (rewrite) | (a) Default under tests: no status call and no ensure call. (b) Missing → `pdfBrowserEnsure` seam called once. (c) Ready → not called. (d) Unpinned → not called, info logged. (e) **Lock**: the harness with `platform:'linux'`, a `machine()` executor like `tool-pin-lib-runner.test.ts`, `vi.mock('../src/toolchain/pins.ts')` pinning linux-x64 (as `toolchain-playwright.test.ts` does), and `userInstallDeps` with a stubbed `download` (bytes whose sha256 is the mocked pin) and a tmp `accountHome/home`, with `toolchainsRoot` = that tmp root. Hold `withEnsureLock` in the test, start with `pdfRepair:true`: no `/usr/bin/test -f …chromium_headless_shell-1254…` probe and no download while the lock is held, then exactly one after release. The tool folder pin is recorded afterwards (`new TreePins(policyDir).read().roots[tc]`). (f) **Two concurrent repairs** (call the repair or `ensurePinnedTool` twice at once): `download` called once, and the folder has `INSTALLATION_COMPLETE`. (g) `stop()` during a queued repair: no ensure starts after stop, and stop returns within the grace. Drop the old "kills the installer" execa test. |
| `test/storage-service-pdf.test.ts` | Remove `install` from the fake; the rest is unchanged and must pass. |
| `test/pdf-render.test.ts` | Today it builds the renderer from `browsersPath`. Switch it to `executablePath` (resolved from `PLAYWRIGHT_BROWSERS_PATH` or `~/.cache/ms-playwright` + `chromium_headless_shell-<rev>/chrome-headless-shell-linux64/chrome-headless-shell`), and keep it skipped when absent. Line 136 already uses the seam. |
| `test/toolchain-playwright-status.test.ts` | Add `executablePath` and `browserVersion` to the expectations (with the pins mocked, since the shipped table is empty). |
| cli doctor / pdf-renderer (where cli tests exist) | Unpinned → exit 1 and the message, with no download. Runner alive → refused. |

No suite needs a browser download or the network. The real-browser cases stay `skipIf`.

## Acceptance criteria → design

| AC | Where |
| --- | --- |
| No code path in the renderer, repair, doctor or pdfRendererCmd runs `playwright install` | §2 removes `install`, `playwrightCli` and execa from `pdf.ts`. §3 repair → `ensurePinnedTool`. §4 CLI → `installE2eBrowserNow`. Test: no-spawn case plus module shape. |
| Pinned platform uses `<toolchainsRoot>/playwright-browsers` from the verified installer; no second download if the tester flow already has it | §1 `executablePath` from `runnerChromiumStatus`; §2 `resolveBrowser`; repair returns early when `installed`; ensure probes `INSTALLATION_COMPLETE`. Tests: pdf-headless-shell (path, mocked pins) and repair (c). |
| The repair takes the ensure lock and the tool folder pin; a concurrent Check again plus runner start gives one download and no broken folder | §3 `ensurePinnedTool` → `ensureEnv` → `withEnsureLock` + `ensureEnvLocked` (`pinAsync` in `finally`); the installer's stage + atomic rename + marker. Tests: repair (e), (f). |
| Unpinned: a clear PdfError, doctor reports it, nothing downloaded | §2 `reason:'unpinned'` detail; §3 repair skips; §4 doctor and CLI lines, `install` exits 1 without downloading. Tests: headless-shell unpinned, repair (d), cli. **With today's pins this is the outcome on every platform.** |
| `StorageService.derivePdf` still produces a PDF on prod | `service.ts` is unchanged; the wire codes are unchanged. **Not met at release with today's pins**: it needs the linux-x64 digest in `pins.ts` (GWP-65 merged without it). Once pinned, the runner's start-up repair installs the browser and derivation works; post-release UAT then. |
| Unit tests for the new path, the repair through the lock, the unpinned error | §7. |

## Assumptions about the dependencies (checked after GWP-64 and GWP-65 landed)

1. **Did not hold.** GWP-65 kept the shape `{ path, dir, sha256 }` but pinned **no** platform: `files: {}` (owner
   decision: merge without pins, feature stays inert). Consequence, as foreseen: every platform reports "no verified
   Chromium for this platform", the repair downloads nothing, and doctor and `pdf-renderer status` warn. The code design
   does not change. Tests must mock the pins for every pinned-platform case (§7). The release consequence is in Risks.
2. **Holds.** `chromiumBuildFor`, `runnerChromiumStatus`, `installPlaywrightChromium`, `playwrightChromiumUserInstall`,
   `chromiumInstalled` keep their names and meaning, and `ensureTool` still returns `status:'skipped'` for an unpinned
   platform. GWP-65 added `chromiumPlatformPinned` and `chromiumRequestFor` (and a `status:'failed'` branch for a
   version that applies but has no build); the renderer uses `chromiumPlatformPinned` to word its detail (§2), and the
   repair's report mapping already treats anything but `ok`/`installed` as a failure line.
3. **Holds.** The runner resolves `playwright-core@1.65.0` (`^1.65.0` in `apps/runner/package.json`), revision 1254,
   and the keeps-in-step test is still in `toolchain-playwright.test.ts`.
4. **Holds.** `user-install.ts` still downloads with `fetch(url, { redirect: 'follow' })`, not `pinned-fetch.ts`.

## Risks

- **PDF copies go off on prod at release (new with revision 1).** Today the prod workstation renders PDFs with the
  unverified `playwright install` copy in `<data dir>/browsers`. After this change the renderer refuses anything but
  the verified shared copy, and with no platform pinned there is none, so `derivePdf` answers `pdf_unavailable` on
  every workstation until the linux-x64 digest is pinned. That is what the card's constraints ask for ("without a
  pinned platform, the expected outcome is the clear error") and what the verification rule requires, but it means the
  acceptance criterion "derivePdf still produces a PDF on prod after release" waits for the pins. The owner should
  either get the digests pinned before the 1.10.3 release (the DevOps route agreed for GWP-65: curl from both hosts,
  sha256sum, owner approves in the thread) or accept PDF copies off until then. The existing `<data dir>/browsers` copy
  stays on disk but is not used.
- **Cross-process race:** the ensure lock is per process. `pdf-renderer install` (CLI) or `setup` running while the
  runner installs could collide in `<root>.stage` (same stage file names). The CLI refuses while the runner is alive
  (§4). Setup already has this exposure today. A cross-process lock file in `runUserInstall` (`<root>.stage/<tool>-<version>.lock`)
  would close it for good; that is a backlog suggestion, outside this card.
- **bubblewrap:** on Linux the repair now needs a working bubblewrap (as every `env.ensure` does). Without it the
  repair logs the box error and PDF copies stay off. Bubblewrap is in the installer's core baseline.
- **Strict trust profile:** the repair downloads at start without asking, as today. It now verifies a pinned digest.
  The owner can revisit this; this design keeps current behaviour.
- **Native Windows / unpinned macOS:** PDF copies stop working where they worked unverified before. This is intended
  by the card's constraints; the docs say so.
- **The trust gate in the runner:** while the tool folder has an open trust step, PDF copies are `pdf_unavailable`
  (detail "tool folder changed"). This is consistent with run environments and tool-pin-lib B1.
- **Tests must not write into the real account home:** the installer's root comes from `accountHome()`. Override it
  through the `userInstallDeps` seam, and point the harness `toolchainsRoot` at the same tmp root.

## Size

About 250 to 350 changed lines: `pdf.ts` (−90/+70), `runner.ts` (+70), `cli.ts` (+50), `playwright.ts` (+10),
four test files rewritten or extended (+250), and docs. It crosses storage, runner start-up, the CLI and the toolchain
lock and pin path, so it is recorded as large.
