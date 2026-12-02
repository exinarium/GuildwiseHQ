# A14a: the development environment check installs the pinned Playwright Chromium, and tester shifts get it

## Question

Testers cannot run `pnpm exec playwright test`: Playwright looks for `chromium_headless_shell-<rev>` under the agent's
`~/.cache/ms-playwright`, which nothing fills (`browserType.launch: Executable doesn't exist`). Ten ledger entries record the
same stop (GWP-1, 3, 5, 12, 15, 16, 26). How should the development environment check (`env.ensure`) install the Chromium
that matches the repository's pinned Playwright, checksum-verified, into one shared folder, and how do tester shifts, the
tool box and run environments find it, without any system package and without blocking a project because of missing OS
libraries?

## Findings

### What exists

| Piece | Where | Fits? |
|---|---|---|
| Stack detection, tool table, `ensureEnvironment` | `apps/runner/src/toolchain/{detect,stacks,ensure,types}.ts` | Yes: add a stack and a tool. |
| Checksum-verified user-space installer | `toolchain/user-install.ts` (`Archive`, `installArchive`, `runUserInstall`, `createUserInstaller`) | Yes: download into `<root>.stage`, check sha256, unpack, atomic rename, `present` marker for idempotence; refuses a destination outside `<toolchainsRoot>`. |
| Pinned checksums where the vendor publishes none | `toolchain/pins.ts` (`ANDROID_CMDLINE_TOOLS`, `YTDLP`) | Yes: same pattern for the browser. |
| Guildwise tool folder `~/.local/share/guildwise/toolchains` | `user-install.ts toolchainsRoot()` | Yes. It is tree-pinned (`box/tree-hash.ts`, re-pinned at the end of every `env.ensure`), writable only in the recipe box, and readable in every agent sandbox through the detected `guildwise` toolchain entry (`registry.ts detectToolchains`, `readDirs: [gw]`). |
| PDF renderer browser | `storage/pdf.ts` (`chromiumPdfRenderer.install` runs `playwright-core cli.js install --only-shell chromium`, `headlessShellInstalled`), `cli.ts pdfRendererCmd`, `runner.ts repairPdfRenderer` | Only partly, see below. |
| Tester shift env | `sandbox/test-services.ts testerShiftEnv`, merged in `shifts/supervisor.ts` (`Object.assign(s.env, testerEnv)`, ~line 2150) | Yes: add one variable. |
| Tool box env | `box/tool-box.ts toolBoxExecutor` (exact env: `opts.env`, `HOME`, `PATH`), plans from `recipeBoxPlan` / `depsBoxPlan` | Yes: add the variable to the plan. |
| Run environments and handoff checks | `runs/manager.ts baseEnv()` and `scrubbedEnv()` | Yes: same variable. The run sandbox binds `/` read-only and masks only secrets and the runner data dir, so the tool folder is readable. |

### Facts about Playwright 1.65 (the version GuildwiseHQ pins: `pnpm-lock.yaml` has `'@playwright/test@1.65.0'`, `playwright-core@1.65.0`)

- `playwright-core/browsers.json`: `chromium-headless-shell` revision `1254`, browserVersion `158.0.8127.18`. A headless
  launch (Playwright's default) uses the headless shell, not full Chromium. The E2E config sets no `channel` and no
  `headless: false`.
- Download URL (from the `DOWNLOAD_PATHS` table in `lib/coreBundle.js`):
  `https://cdn.playwright.dev/builds/cft/<browserVersion>/<suffix>` with suffix
  `linux64/chrome-headless-shell-linux64.zip`, `linux-arm64/chrome-headless-shell-linux-arm64.zip`,
  `mac-x64/chrome-headless-shell-mac-x64.zip`, `mac-arm64/chrome-headless-shell-mac-arm64.zip`. These are the Chrome
  for Testing builds (the same objects are at `storage.googleapis.com/chrome-for-testing-public/<browserVersion>/<suffix>`).
- Layout Playwright expects: `<PLAYWRIGHT_BROWSERS_PATH>/chromium_headless_shell-<rev>/chrome-headless-shell-linux64/chrome-headless-shell`,
  plus an empty `INSTALLATION_COMPLETE` in `chromium_headless_shell-<rev>/`. That is the zip's top folder unpacked
  unchanged into the revision folder.
- **Playwright's own installer verifies no checksum** (no sha check in the registry or `browserFetcher` code), and
  Chrome for Testing publishes no sha256 either. So `playwright install` (what the PDF renderer runs today) cannot meet the
  card's integrity requirement.
- On launch Playwright writes `DEPENDENCIES_VALIDATED` into the executable folder and ignores a write error
  (`writeFile(...).catch(() => {})`). A read-only cache therefore works; it just re-runs its `ldd` check on each launch.
- When OS libraries are missing, Playwright's launch fails with a boxed message naming `sudo npx playwright install-deps`.
  That is the message testers would see today. It is not something an agent can fix.

### Constraints found in the code that shape the design

1. **Any environment state other than `ready` holds back every agent card of the project on that workstation**
   (`apps/server/src/dispatcher/candidates.ts`, `env:` clause). So whatever we make "required" can stop builders too.
2. **The tool folder is tree-pinned.** Writing into it outside `env.ensure` (for example from `repairPdfRenderer` at runner
   start) would make it fail verification ("the Guildwise tool folder changed outside Guildwise's own installs") and take
   every Guildwise tool off the agents' PATH. The browser must be installed only through `ensureEnvironment`'s
   user-installer path (under the ensure lock, re-pinned afterwards).
3. **The runner data dir (`<dataDir>/browsers`, where the PDF renderer keeps its browser) is masked in every sandbox**, so it
   cannot be the shared cache.
4. **`RepoView.read` returns only the first 256 KiB.** GuildwiseHQ's `pnpm-lock.yaml` is 240 KB today, so lockfile parsing
   needs a larger read.
5. The `guildwise` toolchain entry exists only when `<gw>/bin` exists. On a workstation with no other Guildwise tool, the
   browser folder would not be readable in the sandbox unless the entry also counts the browser folder.
6. A sandbox cannot reach `cdn.playwright.dev` or `storage.googleapis.com` (checked from this shift: both blocked by the
   allowlist). `env.ensure` downloads from the runner process (`defaultDownload`), not from an agent sandbox, so this does
   not affect production. It does mean the sha256 pins have to be read by someone with network access (see Risks).

## Options

### A. How the browser is installed and verified

| Option | Integrity | Reuse | Verdict |
|---|---|---|---|
| A1. Run `playwright install --only-shell chromium` (the PDF renderer's way) with `PLAYWRIGHT_BROWSERS_PATH` set | **None**: Playwright verifies nothing | Reuses `pdf.ts` | Rejected: fails the checksum requirement and the mismatch criterion. |
| A2. **Our own `Archive` through `user-install.ts`**, sha256 pinned in `pins.ts` per revision and platform, unpacked into the Playwright layout with `INSTALLATION_COMPLETE` written before the atomic rename | sha256 pinned at pin time (same rule as Android cmdline-tools: "where the vendor publishes none, the sha256 is pinned here") | Reuses the `aom toolchain ensure` installer, tree pin, ensure lock | **Chosen.** |
| A3. A2, but take the checksum from GCS object metadata (`md5Hash`/`crc32c` from `storage.googleapis.com/storage/v1/b/chrome-for-testing-public/o/...`) at install time, so a new Playwright needs no runner release | md5 from a second vendor host | Needs a new `md5` algorithm in `Checksum` | Not now. Possible follow-up if runner releases lag Playwright bumps. |

With A2, a Playwright version this runner has no pin for makes the item fail with a clear message ("Playwright 1.66.0 uses
Chromium revision 1260, which this runner version has no checksum for: update the runner, or keep @playwright/test at a
version this runner knows (1.65)"). That is "never latest" and "checksum-verified" taken strictly.

### B. Where the shared cache lives

| Option | Verdict |
|---|---|
| `<dataDir>/browsers` (the PDF renderer's folder) | Rejected: masked in every sandbox, and outside the tool folder `installArchive` may write. |
| **`<toolchainsRoot>/playwright-browsers`** | **Chosen**: inside the pinned, checksum-only tool folder; already readable in sandboxes, the recipe box (writable), the deps box (read-only) and run environments; one per workstation account, so shared by every agent. |

### C. What to do with the PDF renderer

The card asks to reuse the PDF renderer's Chromium handling "where it fits". Its installer does not fit (no checksum, the
runner's own Playwright version instead of the repository's, a masked location, and it runs at runner start, outside the
pin, constraint 2). What does fit, and is reused: the revision/marker logic of `headlessShellInstalled` (generalised to take
the revision) and the `<browsers>/chromium_headless_shell-<rev>/INSTALLATION_COMPLETE` convention. Moving the PDF renderer
onto the verified shared cache is a follow-up (it needs the start-up repair to go through the ensure lock and pin). The PDF
installer is left unchanged in this card, so this card adds no second unverified installer.

### D. What "needs Playwright" means (detection)

| Trigger | Required for Ready? | Version |
|---|---|---|
| **E2E suite in the repository**: a `playwright.config.{ts,js,mts,cts,mjs,cjs}` within the scanned depth, or `@playwright/test` in `dependencies`/`devDependencies` of any scanned `package.json` | **Yes** (counts toward the verdict, like any tool) | The lockfile pin |
| **Tester role only** (the org has an active tester agent; the repository has no Playwright) | **No, advisory**: installed if it can be, reported, but never changes the verdict | The runner's own `playwright-core` version (no repository pin exists) |
| Neither | Not asked; report and Ready unchanged | none |

Why the tester-only case is advisory: agents are org-wide, so almost every project of an org with a tester would otherwise
become "not ready" (and hold back its builders, constraint 1) for a browser download its repository cannot even use (no
Playwright package to launch it). Making it advisory keeps "projects without an E2E suite: Ready unchanged" true in
practice. This reading is my decision and is noted for the owner.

### E. Missing OS libraries

Chromium's shared libraries come from the OS. After the browser is installed (or found), on Linux the check runs
`/usr/bin/ldd <executable>` in the recipe box and collects `<soname> => not found`. When any are missing it adds **one**
report item, `Chromium system libraries`, status `needs_access`, detail `missing: libnss3.so, libasound.so.2, ...`, fix
`Ask the machine owner to run: sudo apt-get install -y libnss3 libasound2t64 ...` (exact command for the detected package
manager and distribution). The item is **advisory**: the environment stays Ready, so builders are not held back and no shift
fails. Testers are told in their instructions what to do when launch fails on libraries (record browser E2E as not run, do
not ask DevOps), so no shift loops.

## Recommendation and design

### 1. New module `apps/runner/src/toolchain/playwright.ts`

One home for everything Playwright: version reading, revision lookup, the install plan, the library check, the env helper.

```ts
export const PLAYWRIGHT_BROWSERS_DIR = 'playwright-browsers';
export const playwrightBrowsersPath = (tcRoot = toolchainsRoot()): string => join(tcRoot, PLAYWRIGHT_BROWSERS_DIR);

/** The Playwright version the lockfile pins (exact x.y.z), or null. Reads pnpm-lock.yaml, package-lock.json, yarn.lock, bun.lock. */
export function pinnedPlaywrightVersion(repo: RepoView): { version: string; lockfile: string } | null;

/** Revision + browserVersion + file for a version, from pins.ts; null when this runner has no pin for it. */
export function chromiumBuildFor(version: string, platform: Platform, arch: string):
  { revision: string; browserVersion: string; url: string; dir: string; exe: string; sha256: string } | null;

/** headlessShellInstalled generalised: <browsers>/chromium_headless_shell-<rev>/INSTALLATION_COMPLETE exists. */
export function chromiumInstalled(browsersPath: string, revision: string): boolean;

/** The UserInstallResolver of the `playwright-chromium` tool (Archive, sha256 pinned, into the revision folder). */
export const playwrightChromiumUserInstall: UserInstallResolver;

/** `ldd` of the executable in the recipe box: the missing sonames (Linux only; [] elsewhere). */
export async function missingChromiumLibraries(exec: Executor, exe: string): Promise<string[]>;

/** The one advisory report for missing libraries, with the owner's command for this machine. */
export function chromiumLibrariesReport(missing: string[], detected: DetectedManager[], osRelease: string | null): ToolReport;

/** { PLAYWRIGHT_BROWSERS_PATH } when the shared cache exists, else {}. */
export function playwrightBrowsersEnv(tcRoot?: string): Record<string, string>;

/** The runner-side install entry point (for GWP-36): runs the resolver through createUserInstaller. */
export async function installPlaywrightChromium(o: { version?: string; log: (l: string) => void; installer?: UserInstaller }): Promise<UserInstallResult>;
```

Lockfile parsing (exact version, never a range):
- `pnpm-lock.yaml`: package keys `'@playwright/test@<x.y.z>'` (quoted or not, possibly with a `(peer)` suffix); fallback `playwright@<x.y.z>`.
- `package-lock.json`: JSON, `packages["node_modules/@playwright/test"].version` (also nested `.../node_modules/@playwright/test`).
- `yarn.lock` (v1 and berry): the block whose header names `@playwright/test@`, then `version "x.y.z"` / `version: x.y.z`.
- `bun.lock`: `"@playwright/test": ["@playwright/test@x.y.z"`.
- Several versions: the highest wins, and the log line says so. `@playwright/test`, `playwright` and `playwright-core`
  are released together, so one version stands for all three.
- Read with a larger limit: add an optional `maxBytes` to `RepoView.read(rel, maxBytes?)` (`detect.ts viewOf` honours it
  up to 16 MiB; the default stays 256 KiB). Only regexes and `JSON.parse`; no lockfile text goes into a report.

### 2. Pins (`toolchain/pins.ts`)

```ts
/**
 * Playwright's Chrome Headless Shell (Chrome for Testing builds, served by cdn.playwright.dev). Neither Playwright nor
 * Chrome for Testing publishes a checksum, so the sha256 of each file is pinned here, read at pin time: download the file
 * from cdn.playwright.dev AND storage.googleapis.com/chrome-for-testing-public, the two digests must agree.
 * `versions`: Playwright x.y (or an exact x.y.z override) -> revision, from that release's playwright-core/browsers.json.
 */
export const PLAYWRIGHT_CHROMIUM = {
  versions: { '1.65': '1254' },
  builds: {
    '1254': {
      browserVersion: '158.0.8127.18',
      files: {
        'linux-x64':    { path: 'linux64/chrome-headless-shell-linux64.zip',         dir: 'chrome-headless-shell-linux64',     sha256: '<pin>' },
        'linux-arm64':  { path: 'linux-arm64/chrome-headless-shell-linux-arm64.zip', dir: 'chrome-headless-shell-linux-arm64', sha256: '<pin>' },
        'darwin-x64':   { path: 'mac-x64/chrome-headless-shell-mac-x64.zip',         dir: 'chrome-headless-shell-mac-x64',     sha256: '<pin>' },
        'darwin-arm64': { path: 'mac-arm64/chrome-headless-shell-mac-arm64.zip',     dir: 'chrome-headless-shell-mac-arm64',   sha256: '<pin>' },
      },
    },
  },
} as const;
```

A platform without a pinned file (or Windows) gets no plan (`null`), which the tool reports as `skipped` with
"not managed on this platform" and which never counts toward the verdict (see 4).

A unit test keeps this table in step with the runner's own dependency: the runner's `playwright-core/browsers.json`
`chromium-headless-shell` revision must be in `builds`, and its version must map to it in `versions`.

### 3. The install plan (`playwrightChromiumUserInstall`)

`Archive` per build:
```ts
{
  url: `https://cdn.playwright.dev/builds/cft/${b.browserVersion}/${file.path}`,
  checksum: { algo: 'sha256', hex: file.sha256 },
  format: 'zip',
  tool: 'playwright-chromium', version: revision,
  into: { dir: join(ctx.root, 'playwright-browsers', `chromium_headless_shell-${revision}`), mode: 'replace' },
  present: join(<that dir>, 'INSTALLATION_COMPLETE'),
  markers: ['INSTALLATION_COMPLETE'],   // NEW Archive field
}
```

One small, generic change to `user-install.ts`: an optional `Archive.markers?: string[]`. These are empty files written into
the unpacked content folder **before** the rename, so the marker shows up only with a complete install. `present` then makes
the second run a no-op ("already installed", nothing downloaded), and a checksum mismatch already throws before anything is
unpacked ("checksum mismatch: refused (...)"), which ends as a `failed` item with that text. Nothing else in the installer
changes: https only, stage dir, `/usr/bin/unzip` by absolute path, and only inside the tool folder.

The version comes in through `ctx.params.playwrightVersion` (from detection). If it is absent (the tester-only case and
`aom toolchain ensure playwright-chromium`), the runner's own `playwright-core` version is used: read its `package.json`
with `createRequire`, the same way `pdf.ts playwrightCli` does.

### 4. Stack, tool and verdict (`stacks.ts`, `types.ts`, `ensure.ts`)

New `StackSpec` `playwright` (name `Playwright (E2E)`), appended to `STACKS` after `node`:
- `detect`: config file or `@playwright/test` dependency (scan `package.json` files from `repo.files`, at most 40, like
  `readAll`). Evidence = the config path or `<dir>/package.json`. Params: `playwrightVersion` and `playwrightLock` from
  `pinnedPlaywrightVersion`. If there is no lockfile pin, the tool fails with "no pinned Playwright version: commit the
  lockfile" (we never pick latest).
- `tools`: `['playwright-chromium']`.
- No `deps`.

New `ToolSpec` `playwright-chromium` (name `Playwright Chromium`):
- `checks`: `[one('/usr/bin/test', ['-f', <revision dir>/INSTALLATION_COMPLETE])]`. A file check in the recipe box, so it
  needs no special case in `probe`. On no pin it is `[]`, which makes `probe` say "not found" before the resolver explains.
- `userInstall: playwrightChromiumUserInstall`, `versionPinned: true` (so `aom toolchain ensure playwright-chromium` may
  install it without a project), `recipes: () => ({})`.
- `manual`: "Guildwise installs Playwright's Chromium into <tcRoot>/playwright-browsers itself (checksum verified); nothing
  to install by hand". Do **not** append the generic "register it with aom toolchain add" text; treat it like `strictNode`.
- The report's `version` is `158.0.8127.18 (revision 1254)`.
- No build for the request: `chromiumBuildFor` says why (`{ missing: 'version' | 'platform' | 'pin' }`). Watch out for
  this: if the resolver just returns `null`, `ensureTool` falls through to `systemDependency` ("system dependency: Guildwise
  does not install system packages"), which is the wrong message. So:
  - unknown Playwright version or no lockfile pin: the resolver **throws** `UserInstallError` with the clear message
    ("Playwright 1.66.0 uses Chromium revision 1260 ... update the runner"). `createUserInstaller` turns that into
    `{ ok: false, detail }`, so the item is `failed` with that text;
  - a platform with no pinned file (Windows, or a platform whose sha256 is not pinned yet): `ensureTool` returns early,
    before probing, with `status: 'skipped'`, detail "Playwright's Chromium is not managed by Guildwise on this platform",
    and the report is advisory.

Tester role (advisory trigger):
- `packages/shared/src/devops/environment.ts`: `EnvEnsurePayloadSchema` gets an optional `testerRole: z.boolean().optional()`.
  It is backward compatible: an older runner strips it, and an older server sends none.
- `apps/server/src/commands/workstation-setup.ts environmentRequestEvents`: send
  `testerRole: EXISTS (SELECT 1 FROM agents WHERE org_id = $org AND status = 'active' AND role_key = 'tester')`.
- `ensureEnvironment`: when `p.testerRole` and no detection needs `playwright-chromium`, add it like `extraTools` with
  `params: {}` and mark it advisory.

Advisory items (no shared schema change): `ensureEnvironment` keeps a local `advisory = new Set<ToolReport>()`. The verdict
and the `problems` list skip reports in the set. The summary gets `; needs the owner: <tool> (<detail>)` for advisory
non-ok items. These are advisory: (a) the tester-only `playwright-chromium`, (b) `Chromium system libraries`, (c) a
`skipped`/"not managed on this platform" browser item.

Library check, after step 2 of `ensureEnvironment`, Linux only, when `playwright-chromium` ended `ok` or `installed`:
`missingChromiumLibraries(deps.exec, exe)` (the recipe box binds `/usr`, `/lib*`, `/etc`, so `ldd` sees the system
libraries). Parse lines matching `/^\s*(\S+) => not found/`. When there are none, add nothing. Otherwise push
`chromiumLibrariesReport(...)`:
- detail `system libraries missing for Chromium: <sonames, max 12, then "and N more">`
- fix `Ask the machine owner to run: <ownerCommand(pkg(manager, ...packages), detected)>` (reuse `ownerCommand` and the
  `pkg` helper, which needs exporting from `stacks.ts`), then ` (Guildwise does not install system packages), then check
  again.`
- Package names come from a small soname table in `playwright.ts`, per manager. Derive it from Playwright's own
  `nativeDeps` (`lib2package` for `ubuntu22.04-x64` / `ubuntu24.04-x64`): apt picks the `t64` names (`libasound2t64`,
  `libatk1.0-0t64`, `libatk-bridge2.0-0t64`, `libcups2t64`, `libatspi2.0-0t64`, `libglib2.0-0t64`) when
  `/etc/os-release` says Ubuntu >= 24.04 or Debian >= 13, else the plain names. Add dnf, pacman, zypper and apk names for the
  same ~20 sonames (`libnss3.so`, `libnssutil3.so`, `libsmime3.so`, `libnspr4.so`, `libasound.so.2`, `libatk-1.0.so.0`,
  `libatk-bridge-2.0.so.0`, `libatspi.so.0`, `libcups.so.2`, `libdbus-1.so.3`, `libdrm.so.2`, `libgbm.so.1`,
  `libxkbcommon.so.0`, `libXcomposite.so.1`, `libXdamage.so.1`, `libXfixes.so.3`, `libXrandr.so.2`, `libX11.so.6`,
  `libxcb.so.1`, `libXext.so.6`, `libexpat.so.1`, `libglib-2.0.so.0`, `libgio-2.0.so.0`, `libgobject-2.0.so.0`,
  `libpango-1.0.so.0`, `libcairo.so.2`). An unknown soname is listed in the detail without a package.
- Status `needs_access`, advisory. The web panel (`RepoSetupStatus.tsx`) already shows any item's status, detail and
  "How to fix", whatever the environment state, so no web change is needed.

### 5. Readability and env wiring

- `toolchain/registry.ts detectToolchains`: the `guildwise` entry also counts when `<gw>/playwright-browsers` exists (it has
  no bin), the way `dotnet` counts by read dir: `if (binDirs.length || (readDirs.length && (e.name === 'dotnet' || e.name === 'guildwise')))`.
  Then the cache is readable in every agent sandbox that has the Guildwise tools, and dropped with them if the folder fails
  its pin. Do **not** put `PLAYWRIGHT_BROWSERS_PATH` into that entry's env (that would reach every role); it goes only where
  the card asks.
- `sandbox/test-services.ts testerShiftEnv`: new input `browsersPath?: string`; when set and `isTester`, add
  `PLAYWRIGHT_BROWSERS_PATH: browsersPath`. `supervisor.ts` passes `playwrightBrowsersPath()` only when the folder exists
  and `tc?.readDirs` holds a folder containing it (so we never point at a path the sandbox cannot read).
  `testerScratchNote` (or a new `testerBrowserNote`) adds two lines: the browser comes from the shared cache in
  `$PLAYWRIGHT_BROWSERS_PATH` (do not run `playwright install`, do not override the variable); and if launch fails because
  of missing system libraries, the owner has the command on the Development environment, so record the browser E2E as not
  run and do not ask DevOps.
- `box/tool-box.ts`: `ToolBoxPlan.browsersPath?: string`; `recipeBoxPlan` and `depsBoxPlan` set it when
  `before.includes(toolchainsRoot)` and the folder exists (`depsBoxPlan` needs a `toolchainsRoot` argument: add it as an
  optional last parameter). `toolBoxExecutor` adds `PLAYWRIGHT_BROWSERS_PATH` to its exact env. In the deps box the folder
  is read-only, so a stray `playwright install` in a project's install step fails instead of writing into the pinned folder.
- `runs/manager.ts`: `baseEnv()` and `scrubbedEnv()` merge `playwrightBrowsersEnv()` (through a `deps.browsersPath?()`
  hook for tests). In the sandboxed case `XDG_CACHE_HOME` points into the private tmp, so without this Playwright would look
  there.
- Nothing is ever written to an agent's `~/.cache/ms-playwright`.

### 6. "Check again" and versions

"Check again" is `env.ensure`. Detection re-reads the lockfile every time. A new pinned version means a new revision
folder: the probe misses and the install runs. The old revision folder stays but is never used, because Playwright resolves
by revision. Runs for different projects are serialised by `withEnsureLock`, so two projects on the same revision download
once. The tool folder is re-pinned at the end as usual. Pruning old revisions is a later concern; it is not needed for the
criteria.

### 7. Entry point for GWP-36

`installPlaywrightChromium({ version?, log })` in `playwright.ts`, plus the catalogue tool `playwright-chromium` with
`versionPinned: true`. `aom toolchain ensure playwright-chromium` and the `env.ensure` `extraTools` path then install the
runner's own revision through the guarded path. GWP-36 (the installer) calls one of these. It must still respect the tree
pin (install before the first pin, or through `env.ensure`); that is its design.

### 8. Docs

- `docs/RUNNER.md`, the "Tester shifts and the E2E suite" paragraph under "Integration tests by the tester" (~line 3194),
  and the tester-shift notes near "Tester shifts (Test stage)": the shared browser cache
  (`~/.local/share/guildwise/toolchains/playwright-browsers`, read-only to agents, `PLAYWRIGHT_BROWSERS_PATH` set for
  tester shifts, the tool box and run environments); how the version is chosen (lockfile pin -> revision -> pinned
  sha256; unknown version = clear failure, update the runner); the missing-libraries message (one advisory item, owner's
  command, environment stays Ready); tester-role-only projects are advisory.
- `docs/RUNNER.md` "Repository setup, toolchain and rights (DevOps)": the new stack and tool row; and in `pins.ts` style,
  how to re-pin (download from both hosts, digests agree).
- `e2e/README.md` "Tester shift setup": step 1 drops the `playwright-browsers` toolchain; step 3 drops
  `PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/ms-playwright` (the runner sets it; do not override). That README is in
  `e2e/**`, the E2E path. It is a doc only, and the builder may edit it. If that is refused, leave it to the tester.

## Files to change

| File | Change |
|---|---|
| `apps/runner/src/toolchain/playwright.ts` | **new**: section 1 |
| `apps/runner/src/toolchain/pins.ts` | `PLAYWRIGHT_CHROMIUM` |
| `apps/runner/src/toolchain/user-install.ts` | `Archive.markers` written before the rename |
| `apps/runner/src/toolchain/types.ts` | `RepoView.read(rel, maxBytes?)` |
| `apps/runner/src/toolchain/detect.ts` | `viewOf` honours `maxBytes` (cap 16 MiB) |
| `apps/runner/src/toolchain/stacks.ts` | `playwright` stack, `playwright-chromium` tool, export `pkg` |
| `apps/runner/src/toolchain/ensure.ts` | advisory set, tester-role extra tool, library check after the tools, `manual` text without "aom toolchain add" for this tool |
| `apps/runner/src/toolchain/registry.ts` | `guildwise` entry counts the browser folder |
| `apps/runner/src/sandbox/test-services.ts` | `testerShiftEnv({ browsersPath })`, tester browser note |
| `apps/runner/src/shifts/supervisor.ts` | pass `browsersPath` (exists and readable), add the note |
| `apps/runner/src/box/tool-box.ts` | `ToolBoxPlan.browsersPath`, set in both plans, added to the env |
| `apps/runner/src/runner.ts` | pass `tcRoot` to `depsBoxPlan`; `browsersPath` hook for the run manager |
| `apps/runner/src/runs/manager.ts` | `baseEnv` / `scrubbedEnv` get the variable |
| `apps/runner/src/storage/pdf.ts` | `headlessShellInstalled` delegates to `chromiumInstalled` (behaviour unchanged) |
| `packages/shared/src/devops/environment.ts` | optional `testerRole` on `EnvEnsurePayloadSchema` |
| `apps/server/src/commands/workstation-setup.ts` | send `testerRole` |
| `docs/RUNNER.md`, `e2e/README.md` | section 8 |

No web change. No migration.

## Acceptance criteria -> design

| Criterion | Where |
|---|---|
| Fresh workstation: Check again installs the pinned Chromium into the shared cache, Ready | Stack `playwright` + tool `playwright-chromium` (4), plan (3), pins (2), cache in the tool folder (B) |
| Tester shift runs `pnpm exec playwright test` with no DevOps request and no "Executable doesn't exist" | `testerShiftEnv` + readable cache (5); layout matches Playwright's (Findings) |
| Tester env and tool box carry `PLAYWRIGHT_BROWSERS_PATH`; binary readable and executable in the sandbox | (5): `testerShiftEnv`, `ToolBoxPlan.browsersPath`, `guildwise` read dir; zip keeps the exec bits, the tool folder is 0755 |
| Downloaded once per revision, reused by all agents and a second Check again | `present` marker + revision-keyed folder (3, 6); probe ok skips the install |
| Changing the pin + Check again installs the new browser; the old one is not used | (6) |
| Checksum-verified; mismatch fails clearly and installs nothing | `installArchive` digest check before unpack (3) |
| No system package; missing libraries: one clear message with the exact command; shift not failed | (E), (4) library check, advisory, tester note (5) |
| No tester role and no E2E suite: not asked, Ready unchanged | (D), detection returns null; tester-only is advisory |
| Unit tests for detection, lockfile version, env wiring, missing-libraries message | Test plan below |
| `docs/RUNNER.md` updated | (8) |

## Test plan (unit, builder)

- `toolchain-playwright.test.ts`:
  - detection: config only, `@playwright/test` in `e2e/package.json` only, neither (null), `playwright-core` alone (null:
    the runner app's own dependency must not trigger it);
  - lockfile: pnpm (quoted key, peer suffix), npm v3 `packages`, yarn v1 and berry, bun.lock, several versions (highest),
    a lockfile over 256 KiB (pin past the old read limit), no lockfile;
  - revision lookup: `1.65.0 -> 1254`, exact override wins, unknown version -> null with the message text;
  - plan: URL, sha256, `into`, `present`, `markers` per platform; Windows -> null.
- `user-install` (extend the existing test): `markers` written into the content before the rename; a mismatch leaves no
  folder and no marker; a second run with `present` downloads nothing.
- `toolchain-ensure` (extend, stub `userInstaller` and `exec`): E2E repository -> item installed -> Ready; second run ->
  `ok`, installer not called; checksum failure -> `failed` + verdict `failed`; tester-only -> advisory (Ready even when
  it fails); `ldd` output with two `not found` -> exactly one `Chromium system libraries` item, `needs_access`, fix contains
  `sudo apt-get install -y libnss3 libasound2t64`, state stays `ready`; no tester and no E2E -> no Playwright item at all
  and the summary is unchanged.
- `testerShiftEnv`: variable present for testers with `browsersPath`, absent for others and without it.
- `tool-box`: `toolBoxExecutor` env carries the variable when the plan has it; `recipeBoxPlan` / `depsBoxPlan` set it
  only when the tool folder verified and the browser folder exists.
- `registry`: `guildwise` entry present with only `<gw>/playwright-browsers`.
- pins consistency: the runner's `playwright-core/browsers.json` revision is in `PLAYWRIGHT_CHROMIUM`.

Left for the tester and the owner (manual): the real run on the prod workstation (rename the cache, Check again, Ready,
then an E2E tester shift).

## Risks

1. **The sha256 pins must be read with network access.** This sandbox cannot reach either host. The builder should ask
   DevOps (`aom devops`) to download the four zips for 158.0.8127.18 from both hosts and report their sha256. If a pin is
   unknown when the build lands, ship the platforms that are pinned; the rest report "not managed on this platform"
   (advisory, never blocking). linux-x64 is the one the prod workstation needs.
2. **Runner releases must track Playwright bumps.** A repository that moves to a Playwright with a new revision fails the
   item (and, for an E2E repository, holds the project back) until a runner with the new pin is installed. The message
   says exactly that. Option A3 is the follow-up if this hurts.
3. **Tree pin cost.** The unpacked shell is about 250 MB. The first pin after install hashes it once; after that the
   digest cache keys on stat data. Check that the `pending` budget (32 MiB) does not leave the folder `pending` for agents
   right after an install: `env.ensure` uses `pinAsync`, which warms first, so it should not.
4. **`ldd` on a binary.** It is run in the recipe box (no home, no secrets) on a checksum-verified file. Use
   `/usr/bin/ldd` by absolute path. On a system without `ldd` (musl or Alpine), skip the check with a log line.
5. **The PDF renderer still uses its own unverified install** into `<dataDir>/browsers`. That is unchanged behaviour,
   with a follow-up suggested.
6. Merge overlap: GWP-25 also edits `sandbox/test-services.ts` and `docs/RUNNER.md` (different paragraphs).
