# GWP-280: Desktop app dependencies — make core CI install and pass the dependency audit

## Question

Core CI on `development` fails before any test runs, for two reasons:

1. `pnpm install` stops with `ERR_PNPM_IGNORED_BUILDS` for `electron-winstaller@5.4.0` (apps/desktop > electron-builder).
2. The audit job (`pnpm audit --audit-level low`, `.github/workflows/ci.yml`) reports 40 findings: electron, plus tar,
   minimatch, extract-zip, glob and semver pulled in by electron-builder.

What is the smallest change that fixes both, with no weakened check, and without breaking the desktop build, its
signed releases or self-update (GWP-268)?

## Findings

### 1. electron-winstaller is not used

- `apps/desktop/electron-builder.yml`: `win.target: [nsis]` (one-click, per user). The release workflow builds Windows with
  `electron-builder --win nsis --x64`. No file in apps/desktop or .github mentions Squirrel or electron-winstaller.
- electron-winstaller is installed only because `electron-builder-squirrel-windows` is a required peer of
  `app-builder-lib`, which pnpm auto-installs. It is the Squirrel.Windows target; NSIS does not use it.
- Its install script (`node ./script/select-7z-arch.js`) picks a 7-Zip binary for Squirrel packaging. Nothing we build
  needs it.

**Decision:** add `electron-winstaller: false` to `allowBuilds`, with a one-line comment (the `ssh2` entry is the model).

### 2. The audit findings, checked against `pnpm audit --audit-level low --json` (run 2026-12-18)

Totals: 3 low, 9 moderate, 28 high (40). The card's figure is correct, with two corrections: the semver finding
also has paths under apps/server (fastify), and every severity fails the job (`--audit-level low`), not just high.

| Package | Found | Advisories | Patched | Path(s) |
| --- | --- | --- | --- | --- |
| electron | 39.8.10 | 12 (5 high, 4 moderate, 3 low) | the highest floor is `>=42.11.16` (GHSA-jr5w-w6x2-84p9, eMudhra certs) | apps/desktop direct |
| extract-zip | 2.0.1 | 2 high | **no patched version published** | electron > extract-zip only |
| tar | 7.5.24 | 19 (18 high, 1 moderate) | `>=8.0.0`, and GHSA-7c32-79xj-j3jp needs `>=8.0.2`; **no 7.x fix** | app-builder-lib > tar; @electron/rebuild > node-gyp@12 > tar |
| minimatch | 10.2.6, 9.0.9 | 2 moderate | `>=11.0.8`; **no 9.x/10.x fix** | app-builder-lib > minimatch; @electron/universal@2 > minimatch |
| glob | 7.2.3 | 1 moderate | `>=14.0.6`; **no 7.x fix** | @electron/asar@3.4.1 > glob (via app-builder-lib, @electron/universal@2, electron-winstaller); electron-winstaller > temp > rimraf@2.6.3 > glob |
| semver | 7.7.4, 7.8.5 | 1 moderate | `>=7.8.6` | app-builder-lib (`~7.7.3`), node-gyp, node-abi, global-agent, simple-update-notifier, fastify (apps/server) |

### 3. What the upgrades fix by themselves

- **electron 42.11.16+** clears all 12 electron advisories. Electron 42 also drops `extract-zip` (it now uses
  `@electron-internal/extract-zip`), which clears both extract-zip findings. extract-zip has no patched release, so an
  override could not have fixed it.
- **electron-builder** cannot fix the rest. The latest stable is 26.18.1 (the lockfile already has 26.18.0), and its
  `app-builder-lib` still asks for `tar ^7.5.7`, `minimatch ^10.2.5`, `semver ~7.7.3`, `@electron/asar 3.4.1` and
  `@electron/universal 2.0.3`. Only 27.0.0-alpha moves to tar 8, minimatch 11, asar 4 and universal 3. A pre-release
  builder is not acceptable for signed releases. **Keep electron-builder at `^26.0.12`; no upgrade.**

So tar, minimatch and glob have no patched release inside the ranges their parents ask for. The card asks to stay
within the parent's range "where possible"; here it is not possible, and each override crosses a major. I checked each
one against the code that actually calls it (below).

### 4. Checking each cross-major override against its callers

All checks below ran in a scratch export of the repository with the proposed changes (not in the worktree).

**tar 7 → 8 (app-builder-lib).** app-builder-lib calls only `create({ file, portable, cwd, prefix }, [dir])`
(targets/archive.js) and `extract({ file, cwd, strip })` (util/electronGet.js). The tar 8 migration notes keep both
commands and these options; it removes callbacks, `sync: true` and the stream-returning API. Smoke test: `create` plus
`extract` with those exact options works on tar 8.1.9.

**node-gyp 12 → 13 (under @electron/rebuild).** node-gyp 12.4 pipes an HTTP body into `tar.extract({...})` as a
stream (`lib/install.js`). tar 8 no longer returns a stream, so forcing tar 8 under node-gyp 12 would break header
downloads whenever a native module is rebuilt. node-gyp 13.2.0 is the release written for `tar ^8.0.2`, so the override
is on node-gyp itself (`'@electron/rebuild>node-gyp': '^13.2.0'`). Its engines (`^22.22.2 || ^24.15.0 || >=26`) match
`.nvmrc` 22.23. The desktop app has no native modules, so electron-builder does not run node-gyp today. This override
is not a vulnerable package itself; it is the one exception to "override only vulnerable packages", and it exists so
the tar fix does not leave broken code behind.

**minimatch 9/10 → 11.** app-builder-lib uses `new Minimatch(pattern, opts)` (fileMatcher.js); minimatch 11 still
exports `Minimatch` from CommonJS. Smoke test passes. The 9.x copy goes away with universal 3, which drops minimatch.

**glob 7 → 14: not forced into @electron/asar 3.** asar 3.4.1 calls `util.promisify(glob.glob)`. glob 14 returns a
promise and never calls the callback, so `createPackage` would hang. That path is used by `@electron/universal` in the
macOS `--universal` release build. Instead:

- `'@electron/asar@<4': '^4.3.4'`. app-builder-lib 26 already loads asar through its `dynamicImport` helper, written
  for ESM-only packages. It uses `createPackageFromStreams(dest, streams)` (the return value is ignored, so 3's
  `WriteStream` versus 4's `void` does not matter) and `statFile(archive, file, false)`; asar 4 has both. Smoke test:
  `createPackage`, `listPackage` and `statFile` work.
- `'@electron/universal@<3': '^3.0.6'`. app-builder-lib loads it with `dynamicImport` and calls
  `makeUniversalApp(opts)`. I diffed the `MakeUniversalOpts` type between 2.0.3 and 3.0.6: it is identical.
- `'rimraf@<3>glob': '^14.0.6'` for the last glob 7 user, `temp > rimraf@2.6.3`, which is reached only through
  electron-winstaller (Squirrel, unused). rimraf 2 calls `glob.hasMagic(p)` and globs only magic patterns. glob 14
  still exports `hasMagic` and `sync`. Smoke test: `rimraf.sync` and callback `rimraf(dir, opts, cb)` both remove a
  temp directory with glob 14.

**semver → 7.8.6.** Same major; `'semver@>=7 <7.8.6': '^7.8.6'`. This also lifts fastify's semver in apps/server
(7.8.5 → 7.8.6, a patch).

### 5. Result in the scratch export (proposed changes applied)

- `pnpm install --lockfile-only` resolves. The lockfile now has electron 42.11.18, tar 8.1.9, node-gyp 13.2.0,
  glob 14.0.7, minimatch 11.0.10, semver 7.8.6, @electron/asar 4.3.4 and @electron/universal 3.0.6. extract-zip,
  glob 7, tar 7 and minimatch 3/9/10 are gone.
- `pnpm audit --audit-level low`: **No known vulnerabilities found** (exit 0).
- `pnpm install --frozen-lockfile`: completes, with no ignored-build error. None of the newly added packages has an
  install script.
- `apps/desktop`: `pnpm typecheck` passes. `pnpm build` (vite + tsup) passes. `pnpm test`: 211/212; the one failure
  (`release.test.ts`, `git ls-files`) happened only because the scratch export is not a git repository. It is not a
  regression.
- `electron-builder --linux dir` could not run here: the sandbox blocks the Electron download from GitHub release
  assets. **Packaging and app start must be proven by the CI desktop jobs.**
- `pnpm peers check` reports a missing `msw` peer for `@vitest/mocker`. It is unrelated, already there today, and does
  not fail install.

### 6. Electron 40, 41 and 42 breaking changes against the app

Source: electron/electron `docs/breaking-changes.md`. The app imports `app, BrowserWindow, clipboard, ipcMain, Menu,
nativeImage, safeStorage, shell, Tray` (src/main/index.ts), `app` (src/main/updates.ts) and
`contextBridge, ipcRenderer` (src/preload/index.ts). The renderer imports nothing from Electron.

| Version | Change | Applies? |
| --- | --- | --- |
| 40 | Deprecated: `clipboard` from renderer processes | No: `clipboard.writeText` is called in the main process (index.ts) |
| 40 | macOS dSYM symbols shipped as .tar.xz | No (we do not use symbol files) |
| 41 | PDFs render in the same WebContents | No |
| 41 | Cookie `changed` event cause values | No |
| 41 | Deprecated: dialog `showHiddenFiles` on Linux | No (no dialogs) |
| 42 | macOS notifications use UNNotification | No (no `Notification`) |
| 42 | Offscreen rendering scale factor 1.0 | No (no offscreen rendering) |
| 42 | **The `electron` npm package no longer downloads its binary in `postinstall`**; it downloads on first run of the `electron` bin (or `install-electron`); `ELECTRON_SKIP_BINARY_DOWNLOAD` is not supported | **Yes, for tooling only** (see below) |
| 42 | Removed `quotas` in `session.clearStorageData` | No |
| 42 | Deprecated array `hslShift` in `nativeImage.createFromNamedImage` | No (only `createFromPath`) |

No source change is needed. `app.getLoginItemSettings().wasOpenedAsHidden` and `setLoginItemSettings` change in 44, and
`safeStorage` in 45/46. Those are reasons not to go beyond 42 in this card.

The tooling effect of 42: electron 42.11.18 has no `postinstall` at all, so the `allowBuilds` entry `electron: true` no
longer runs anything, and its comment ("its install script downloads") becomes wrong. `pnpm --filter @aom/desktop dev`
downloads the binary on first launch. electron-builder downloads its own Electron zip into its cache, as before. No
workflow or e2e spec uses `ELECTRON_SKIP_BINARY_DOWNLOAD` or launches the `electron` bin. Keep the entry (so a later
Electron that brings back an install script is still allowed) and correct its comment.

## Options compared

| Option | Clears audit | Risk | Verdict |
| --- | --- | --- | --- |
| A. electron ^42.11.16 + overrides (asar 4, universal 3, tar 8, node-gyp 13, minimatch 11, semver 7.8.6, rimraf's glob 14); electron-builder unchanged | Yes (verified) | Medium: crosses majors under electron-builder; each call site checked and smoke-tested; macOS universal is proven only by the release workflow | **Recommended** |
| B. Same, but force `glob@<14.0.6` everywhere instead of upgrading asar/universal | Yes | High: asar 3 `createPackage` hangs (promisify on a promise API), which breaks the macOS universal release | Rejected |
| C. Same, but force `tar@<8.0.2` under node-gyp 12 instead of upgrading node-gyp | Yes | node-gyp 12 header download breaks (pipes into a non-stream); latent until a native module appears | Rejected |
| D. electron-builder 27.0.0-alpha (brings tar 8, minimatch 11, asar 4, universal 3 itself) | Probably | Pre-release builder for signed releases and self-update | Rejected |
| E. Remove the Squirrel chain (`electron-builder-squirrel-windows: '-'` or `autoInstallPeers: false`) | Partly (glob via rimraf only) | Changes install behaviour for the whole workspace or drops a declared peer; the card asks for an allowBuilds entry | Not needed |
| F. Electron 43, 44 or 45 instead of 42 | Yes | More breaking changes (44: login items; 45/46: safeStorage); the card asks for the lowest fixing version | Not in this card (see follow-up) |

## Recommendation and design

### Files to change

**`apps/desktop/package.json`**: `"electron": "^42.11.16"` (lowest version that clears all 12 advisories; the lockfile
resolves 42.11.18). Leave `electron-builder` at `^26.0.12`.

**`pnpm-workspace.yaml`**: `allowBuilds`:

```yaml
allowBuilds:
  esbuild: true
  # The desktop app (apps/desktop) runs Electron; from Electron 42 the binary downloads on first run, not in an install
  # script, so this only allows a future install script.
  electron: true
  # electron-builder pulls in electron-winstaller for the Squirrel.Windows target; the app builds NSIS only, so its 7-Zip setup script is not run.
  electron-winstaller: false
  # ssh2 (cloud workstations over SSH) works in pure JavaScript; its optional native add-ons are not built.
  ssh2: false
  cpu-features: false
```

(The builder may phrase the comments differently; keep one comment line per reason, as the file does today.)

**`pnpm-workspace.yaml`**: `overrides`. Append these after the existing entries, with one short comment each, in the
existing `'name@range': '^x.y.z'` / `'parent>child'` form:

```yaml
  # electron-builder 26 asks for semver ~7.7.3; 7.8.6 has the range-parsing ReDoS fix.
  'semver@>=7 <7.8.6': '^7.8.6'
  # minimatch has no fix before 11.0.8; app-builder-lib uses only the Minimatch class, which 11 keeps.
  'minimatch@>=7 <11': '^11.0.8'
  # tar has no fix before 8.0.2; app-builder-lib calls only create() and extract() with options tar 8 keeps.
  'tar@<8.0.2': '^8.0.2'
  # node-gyp 12 pipes into tar 7's stream API; 13 is the release written for tar 8.
  '@electron/rebuild>node-gyp': '^13.2.0'
  # glob has no fix before 14.0.6, and asar 3 cannot use glob 14; app-builder-lib loads asar 4 and universal 3 with
  # dynamic import, through the same functions.
  '@electron/asar@<4': '^4.3.4'
  '@electron/universal@<3': '^3.0.6'
  # rimraf 2 (temp, under the unused Squirrel target) only calls glob.hasMagic and glob for magic patterns.
  'rimraf@<3>glob': '^14.0.6'
```

The existing `'glob@>=14 <14.0.6'` and `'minimatch@>=11 <11.0.8'` entries stay as they are.

**`pnpm-lock.yaml`**: regenerate with `pnpm install` (or `pnpm install --lockfile-only`, then `pnpm install
--frozen-lockfile`). Expected package diff: about +15/−36 packages, listed in §5.

**No source change** in apps/desktop/src (§6). **No change** to `electron-builder.yml`, ci.yml, desktop-release.yml,
signing, publishing or update configuration.

### PR description must state

- The Windows installer target is NSIS (`win.target: [nsis]`), so electron-winstaller (Squirrel) is set to `false`.
- The Electron 40, 41 and 42 breaking changes reviewed; none needs a source change. The one that applies is that the
  `electron` package no longer has a postinstall, so the binary downloads on first run, and the allowBuilds comment
  was updated.
- electron-builder is not upgraded; no signing or update config was changed.
- Each cross-major override and why it is safe (§4), including the node-gyp exception.

### Acceptance criteria mapping

| AC | Met by |
| --- | --- |
| `pnpm install --frozen-lockfile` with no ignored-build error | `electron-winstaller: false`; no new package has an install script (verified) |
| allowBuilds entry with comment, PR says why | allowBuilds block above; PR note on NSIS |
| `pnpm audit --audit-level low` clean, nothing suppressed | electron upgrade + overrides; verified 0 findings; no `auditConfig`/ignore added |
| Electron fixes all 12 advisories; builder upgraded if needed; transitive fixed by overrides | electron ^42.11.16; builder unchanged (no stable fix exists); overrides above |
| Every core CI job passes | Builder runs typecheck/lint and unit suites locally; CI on PR #36 or a new run is the gate |
| Desktop builds and starts; PR lists breaking changes | CI desktop jobs (macOS, Ubuntu, Windows) package unsigned; §6 table goes into the PR |
| No check weakened | Only pnpm-workspace.yaml, apps/desktop/package.json and pnpm-lock.yaml change; no workflow edits |

### Risks

1. **macOS universal build is not in core CI.** `@electron/universal` 3 and asar 4 run only in `desktop-release.yml`
   (`--mac dmg zip --universal`). The API matches (identical options type, same exported functions, smoke-tested), but
   only a release run proves it. Recommend the owner dispatch `Desktop app release` with a pre-release version
   (it only creates a draft) before the next real release.
2. **Packaging not run locally.** The sandbox cannot download Electron from GitHub. CI desktop jobs are the proof for
   asar 4 (all OSes), tar 8 (any `tar.*`/archive target, not used today) and the NSIS/dmg/deb/rpm targets.
3. **Electron 42 is past upstream support** (supported majors today: 43, 44, 45). New Electron advisories may not get a
   42.x fix, and the zero-findings audit would then fail again. That is outside this card's "lowest version" rule, so
   it goes in a backlog suggestion: move to a supported major (43+), handling 44's login-item change.
4. **First-run binary download.** Anyone running `pnpm --filter @aom/desktop dev` offline after a fresh install no
   longer has the binary. Acceptable; the CI jobs do not launch the `electron` bin.

### Tests

- Builder: `pnpm install --frozen-lockfile`, `pnpm audit --audit-level low`, root typecheck and lint, and the unit
  suites (server, runner, shared, web, desktop), with the usual hang limits. `pnpm --filter @aom/desktop build`.
- Not run in the build shift (for the tester / CI): the e2e specs `e2e/tests/desktop-app.spec.ts`,
  `desktop-release.spec.ts`, `desktop-safety.spec.ts` and `approval-passkey.spec.ts` (none launches Electron; they
  should be unaffected). Also the CI desktop jobs on macOS, Ubuntu and Windows.
- No e2e spec changes are needed.
