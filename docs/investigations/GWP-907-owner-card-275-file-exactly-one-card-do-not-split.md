# GWP-907: the desktop app shows the Electron icon

## Question

When electron-builder packages `apps/desktop` it prints `application icon is not set` and uses the default Electron
icon for the app, the installers and the Linux desktop entry. The tray shows a placeholder. What must change so that
macOS, Windows and Linux show the Guildwise mark, made from the logo files already in the repository, and so that CI
fails when the icon goes missing?

## Findings

### The packaging config sets no icon

`apps/desktop/electron-builder.yml` has no `icon` key at the top level or under `mac`, `win`, `linux`, `nsis` or `dmg`.
`apps/desktop/build/` holds only `entitlements.mac.plist` and `tray.png`. electron-builder 26.18.0 (the version in
`pnpm-lock.yaml`) resolves the icon in `PlatformPackager.getOrConvertIcon` / `resolveIcon`
(`app-builder-lib/out/platformPackager.js:644-687`). When no candidate exists it logs
`default Electron icon is used  reason=application icon is not set` and uses the Electron icon.

The way it resolves a configured icon matters for the CI guard (`app-builder-lib/out/util/iconConverter.js`):

- A configured path is tried first, then **the defaults** `icon.<fmt>`, `icons`, `icon`, `icon.png`, `icon.svg`, ...
  in `build/` and in the project folder. If a configured file is deleted but another default file exists, electron-builder
  **silently** uses that one and prints no warning.
- The Linux icon set falls back to `mac.icon`, then to the Electron icon (`targets/LinuxTargetHelper.js:146-162`).
- A `.icns` file is used as it is. A `.ico` file is used as it is, but it must contain a 256 px entry. A folder of `NxN.png`
  files is used as the Linux set as it is. Only PNG or SVG sources are converted at package time.
- A **single** PNG for Linux is used as it is, in one size (the planning note asked about this). A 1024 PNG would install
  only `hicolor/1024x1024/apps/guildwise.png`, which many icon themes do not list. So Linux needs a PNG set.
- NSIS takes the installer icon from `win.icon` when `nsis.installerIcon` is not set (`targets/nsis/NsisTarget.js:295`).
  The shortcuts point at the exe, which gets the `win.icon` icon. The DMG volume icon defaults to the app's icns. One
  icon per platform therefore covers every installer target that is configured (nsis, dmg + zip, deb + rpm).

So a grep for the warning catches a project with no icon at all. It does **not** catch a configured file that was deleted
while another default file is still there. The guard needs both checks.

### The runtime icons

- `apps/desktop/src/main/index.ts:455` `createWindow`: `new BrowserWindow({...})` has no `icon` option. On Windows and
  Linux the window and taskbar use the exe or Electron default. On macOS the option is ignored and the Dock uses the
  bundle icon.
- `index.ts:613`: `new Tray(nativeImage.createFromPath(join(__dirname, '../../build/tray.png')))`. `build/tray.png` is a
  16x16 **solid blue disc** (`#2b4cd9`, decoded from the file). It is a placeholder, not the Electron icon and not the
  Guildwise mark. It has no `@2x` file, so it is blurry on HiDPI screens.
- `__dirname` is `dist/main` in both a dev run and the packaged app (`app.asar/dist/main`). `../../build/<file>` resolves
  to `apps/desktop/build/<file>` in dev and to `app.asar/build/<file>` when packaged. electron-builder does not pack
  `build/` (buildResources) unless it is listed under `files:`, which the config already does for `build/tray.png`.
  Runtime icons only need the same listing. `nativeImage` reads asar paths and picks a `name@2x.png` next to `name.png`
  on its own.
- `core/tray-model.ts` carries no image, so it stays unchanged. No E2E spec, `scripts/smoke-start.mjs` or other test
  refers to `tray.png` or to an icon.

### The logo sources in the repository

| File | What it is |
|---|---|
| `apps/web/public/brand/logo-mark.svg` | The square mark: a 64x64 rounded tile (`#0D1220`), three white arc segments and a bar converging on a lime node, with a faint hairline border. **This is the file `LogoMark` in `apps/web/src/components/Logo.tsx` renders** (`src="/brand/logo-mark.svg"`), so it is the canonical mark. |
| `apps/web/public/brand/favicon.svg` | The same mark **drawn for 16 px** by the brand (comment in the file: one unbroken arc, heavier stroke, bigger node, no hairline border). It is the web favicon. |
| `logo.svg`, `logo-light.svg`, `logo-dark.svg`, `logo-hq*.svg` | Lock-ups with the word mark (and the HQ tag). Too wide for an icon. |
| `logo-mark-mail@2x.png` | 72x72 raster of the mark for e-mail. Too small for any app icon. |

`apps/web/src/brand.ts` holds only the name constant. Recommendation: build the app icons from `logo-mark.svg`, and the
tray icon (16 and 32 px) from `favicon.svg`, the brand's own small-size drawing of the same mark. Both are existing
logo files. Nothing is redrawn or recoloured.

### Tooling: no new dependency is needed

The machine has no rasteriser (no ImageMagick, rsvg-convert, Inkscape or Pillow). The Electron binary is not installed
in the worktree. `@napi-rs/canvas` is only a transitive dependency of `pdf-parse`. The ledger shows that adding a
dependency is costly here: `aom devops install pnpm add` drops `--filter` (ledger 9d418d14), and a lockfile change has
broken the handoff checks before (GWP-303).

electron-builder 26.18 already ships the right tool. `app-builder-lib/out/toolsets/icons.js` exports
`getIconsToolsetPath()` and `runIconsTool({ inputFile, outputFormat, outDir })`. They download
`icons@1.2.3/icons-bundle.tar.gz` from `electron-userland/electron-builder-binaries`, checksum-pinned (sha256 `4e5bb546…`),
into the electron-builder cache. That bundle is `icon-tool.js` with resvg-wasm and wasm-vips (Lanczos3). Its upstream
source (`packages/icons/assets/src/*.ts`) shows:

- SVG input is rasterised at 1024 px wide with no background, so transparency is kept.
- `--format=set` writes `16,24,32,48,64,128,256,512` as `NxN.png` and never upscales.
- `--format=ico` writes a Vista+ ICO with PNG frames 16, 24, 32, 48, 64, 128 and 256.
- `--format=icns` writes ic04/ic05 (16/32 ARGB) and PNG ic07–ic14 up to ic10 (1024), the same as `iconutil` writes.

electron-builder calls this same tool whenever it converts a PNG or SVG icon at package time. Using it to generate the
committed files adds no dependency and no lockfile change, and gives the same output electron-builder would make itself.

## Options

| | A. Commit generated icns, ico and PNG set (made with electron-builder's icon tool) | B. Commit SVG copies and let electron-builder convert at package time | C. Add `@resvg/resvg-js` (or sharp) as a devDependency and write icns/ico ourselves |
|---|---|---|---|
| New dependency | none | none | yes, plus a lockfile change |
| Packaging | uses the files as they are: deterministic, no conversion | converts on every package run | uses the files as they are |
| Card requirement 1 (".icns for macOS, .ico for Windows, PNG set for Linux") | met literally | not met literally | met |
| Runtime PNGs (window, tray) | from the same set | still needs a generator | yes |
| Own container code to get right | none | none | ICNS and ICO writers to write and maintain |
| Generation needs network | once, the checksum-pinned bundle from GitHub | no | the registry, through DevOps |

**Recommendation: A.**

## Design

### Files (all in `apps/desktop` except the CI workflow)

New, committed binary files in `apps/desktop/build/`:

| File | Made from | Used by |
|---|---|---|
| `icon.icns` | `logo-mark.svg`, padded to Apple's icon grid (see below) | `mac.icon`: the .app in Finder and the Dock, and the DMG |
| `icon.ico` | `logo-mark.svg` | `win.icon`: the exe, the NSIS installer and uninstaller, the shortcuts and the taskbar |
| `icons/16x16.png` … `icons/512x512.png` (8 sizes) | `logo-mark.svg` | `linux.icon`: the deb and rpm hicolor icons and `Icon=` in the desktop entry |
| `tray.png` (16x16, **replaces** the blue disc) | `favicon.svg` | the tray and menu-bar item |
| `tray@2x.png` (32x32) | `favicon.svg` | the same, on HiDPI screens (`nativeImage` picks it on its own) |

`build/icons/512x512.png` is the high-resolution PNG the card asks for. The 1024 px image is inside `icon.icns` (ic10).
`build/icons/256x256.png` is the window icon.

**macOS padding.** Since macOS 11, Dock icons are drawn as an 824x824 tile centred on a 1024x1024 canvas. A full-bleed
tile looks oversized next to other apps. The card allows padding. The generator does not redraw anything. It writes a
temporary copy of `logo-mark.svg` with only the `viewBox` attribute changed, from `0 0 64 64` to
`-7.767 -7.767 79.534 79.534` (64 × 1024 / 824 = 79.534; (79.534 − 64) / 2 = 7.767), and passes that copy to the tool.
The script computes these numbers from the source viewBox and fails if the viewBox is not `0 0 64 64`. Windows and Linux
use the tile full-bleed, as is usual there.

**No macOS template image.** A template image would need a black-only derivative of the mark (the tile removed, the strokes
recoloured). The card allows that, but it carries the most risk of looking "altered". The colour favicon tile reads well on
both light and dark menu bars. If the owner wants a template image later, it can be a follow-up.

### Generator script (dev-only): `apps/desktop/scripts/make-icons.mjs`

Plain ESM, in the same style as `scripts/smoke-start.mjs`. Add a package script `"icons": "node scripts/make-icons.mjs"`.

```js
// Makes the app's icon files in build/ from the brand files of the web app. Nothing is drawn here: logo-mark.svg (the
// mark LogoMark shows) for the app icons, favicon.svg (the brand's 16 px drawing of the mark) for the tray. Uses
// electron-builder's own icon tool (checksum-pinned download, the one it runs when it converts icons).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const fromBuilder = createRequire(require.resolve('electron-builder'));      // app-builder-lib is its dependency
const { runIconsTool } = fromBuilder('app-builder-lib/out/toolsets/icons.js');
const BRAND = join(DESKTOP, '../web/public/brand');
// 1. set   <- logo-mark.svg                 -> copy NxN.png into build/icons/ (rm the folder first)
// 2. ico   <- logo-mark.svg                 -> build/icon.ico
// 3. icns  <- padded temp copy of logo-mark -> build/icon.icns
// 4. set   <- favicon.svg  (in a temp dir)  -> 16x16.png -> build/tray.png, 32x32.png -> build/tray@2x.png
// print each output with its source file
```

- `runIconsTool` writes `icon.icns` / `icon.ico` / `NxN.png` into `outDir`. Use a `mkdtemp` folder per run and copy the
  files out.
- Resolving `app-builder-lib` through `electron-builder` works with pnpm: it sits next to it in
  `node_modules/.pnpm/electron-builder@26.18.0…/node_modules/`. This is a deep import of an internal module. That is
  acceptable for a dev-only script on a locked version. Say so in a comment and in the README.
- Running it needs `github.com` and `release-assets.githubusercontent.com` (the bundle download). In the build sandbox,
  run the script with those hosts in `allowed_domains`. If that is refused, ask `aom devops` to run
  `pnpm --filter @aom/desktop icons` in the worktree. `ELECTRON_BUILDER_ICONS_TOOLSET_DIR` can point at an extracted bundle
  instead. Do not hand-make the files any other way.
- Commit the generated files. CI never runs the script.

### Packaging config: `apps/desktop/electron-builder.yml`

Keep the current style: paths relative to `apps/desktop` with the `build/` prefix, as `entitlements` already does, and a
short comment.

```yaml
files:
  - dist/**
  # the window and tray icons main/index.ts loads (build/ is not packed unless listed)
  - build/icons/256x256.png
  - build/tray.png
  - build/tray@2x.png
  - package.json
linux:
  icon: build/icons          # the PNG set: deb/rpm hicolor icons and the desktop entry
  ...
mac:
  icon: build/icon.icns      # the .app, the Dock and the dmg
  ...
win:
  icon: build/icon.ico       # the exe, the nsis installer and uninstaller, the shortcuts
  target: [nsis]
```

Add a comment at the top of the icon keys: `# Icons: build/, made by scripts/make-icons.mjs from apps/web/public/brand (README).`
Do not add `nsis.installerIcon`, `dmg.icon` or a top-level `icon`: the defaults take the platform icon. Change nothing
else in the file (signing, targets, protocols, artifact names).

### Runtime: new `apps/desktop/src/core/icons.ts` and `src/main/index.ts`

```ts
/** The icon files the main process loads, relative to apps/desktop. electron-builder.yml packs them (files:) at the same
 *  place in the app, so `dist/main/../../<path>` resolves in a dev run and in app.asar. */
export const WINDOW_ICON = 'build/icons/256x256.png';
/** tray@2x.png next to it is picked on HiDPI screens. */
export const TRAY_ICON = 'build/tray.png';
```

In `index.ts`, add a helper `const appFile = (p: string): string => join(__dirname, '../..', p);` and then:

- `createWindow`: add `icon: appFile(WINDOW_ICON),` to the `BrowserWindow` options. macOS ignores it and uses the bundle
  icon. No other option changes.
- `startApp`: `new Tray(nativeImage.createFromPath(appFile(TRAY_ICON)))`. Same behaviour, new file.
- No `app.dock.setIcon`: the packaged bundle covers the Dock. A dev run on macOS keeps Electron's Dock icon, which the
  acceptance criteria allow. The tray shows the mark in dev too.

`core/` stays free of Electron imports (README rule), so the test can import `icons.ts`.

### CI guard: `.github/workflows/ci.yml`, job `desktop`, step `Build and package (unsigned)`

New script `apps/desktop/scripts/check-icons.mjs`. It exports pure functions for the test and runs as a CLI:

- `iconPaths(yml)`: every `icon:` value in `electron-builder.yml`, and every literal `- build/...` entry under `files:`.
- `platformsWithoutIcon(yml)`: those of `mac`, `win` and `linux` whose top-level section has no `icon:` line. Use the
  line-section parsing that `test/release.test.ts` uses, with no YAML library. Normalise CRLF, because Windows checkouts
  have CRLF.
- `missingIcons(dir)`: the paths from `iconPaths` that do not exist under `dir`. A folder must exist and contain at least
  one `NxN.png`.
- CLI: on any problem, print `::error::` plus a clear message naming the file or platform (for example
  `build/icon.ico (win.icon) is missing; run pnpm --filter @aom/desktop icons`) and exit 1. Otherwise print the icons it
  checked.

Step (bash on all three systems, as the smoke step already does; still no signing secret):

```yaml
      - name: Build and package (unsigned)
        shell: bash
        run: |
          set -euo pipefail
          node apps/desktop/scripts/check-icons.mjs
          pnpm --filter @aom/desktop build
          pnpm --filter @aom/desktop package 2>&1 | tee "$RUNNER_TEMP/desktop-package.log"
          if grep -Eq 'application icon is not set|default Electron icon' "$RUNNER_TEMP/desktop-package.log"; then
            echo "::error::electron-builder packaged the app without the Guildwise icon (application icon is not set)"
            exit 1
          fi
        env:
          CSC_IDENTITY_AUTO_DISCOVERY: 'false'
```

`pipefail` keeps the exit code of a failed package run. The existence check catches a deleted file that electron-builder
would otherwise replace silently with a fallback. The grep catches the case where no icon resolves at all.
`desktop-release.yml` packages with the same `electron-builder.yml` (only `-c` signing overrides), so its packages get
the icons without a change there. Leave it unchanged: the card asks for a change only if it had its own config.

### README: `apps/desktop/README.md`

Add a short "Icons" section. List the files in `build/` and the source of each (table above). Say they are generated by
`pnpm --filter @aom/desktop icons` with electron-builder's own icon tool (it downloads its checksum-pinned bundle once),
that the generated files are committed, and that CI checks them (`scripts/check-icons.mjs`). Add `icons.ts` to the
`src/core/` list.

### Tests: new `apps/desktop/test/icons.test.ts` (vitest; import the .mjs with `// @ts-expect-error` as `release.test.ts` does)

1. `platformsWithoutIcon(real yml)` is `[]`, and `missingIcons(apps/desktop)` is `[]`.
2. Negative cases: a yml string without `icon:` under `win:` gives `['win']`. A temp folder holding only a copy of
   `electron-builder.yml` gives every icon path as missing. A temp folder where `build/icons` is empty reports it.
3. File checks, reading bytes 16–23 of the PNG IHDR: every `build/icons/NxN.png` has size N for 16, 24, 32, 48, 64, 128,
   256 and 512; `tray.png` is 16x16 and `tray@2x.png` is 32x32. `icon.icns` starts with `icns` and contains an `ic10`
   entry. `icon.ico` starts with `00 00 01 00` and has a 256 entry (width byte 0).
4. `WINDOW_ICON` and `TRAY_ICON` (and the `@2x` file) exist under `apps/desktop` and appear under `files:`.
5. `src/main/index.ts` uses `WINDOW_ICON` in the window and `TRAY_ICON` in the tray, and the literal
   `'../../build/tray.png'` is gone. This is a text check, as `release.test.ts` does for workflows.
6. `ci.yml` runs `check-icons.mjs` and greps `application icon is not set` in the desktop job.

Run `pnpm --filter @aom/desktop test` and typecheck. Do not run E2E. Do not edit the E2E specs: none needs a change.

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| No "application icon is not set" on mac, win and linux | explicit `icon` per platform pointing at committed files; CI grep proves it on all three runners |
| macOS .app and DMG in Finder and the Dock | `mac.icon: build/icon.icns`; the DMG volume icon defaults to it |
| Windows installer, exe, shortcuts and taskbar | `win.icon: build/icon.ico` (multi-size up to 256); NSIS takes it for the installer and uninstaller; shortcuts use the exe icon; window `icon` |
| Linux packages and desktop entry | `linux.icon: build/icons` (8-size hicolor set); electron-builder writes `Icon=guildwise` |
| Main window | `BrowserWindow.icon = build/icons/256x256.png` (Win/Linux); macOS Dock from the bundle |
| Tray and menu bar, packaged and dev | `tray.png` and `tray@2x.png` from `favicon.svg`, listed in `files:`; the same path in dev and in asar |
| Same artwork, sources named | generator uses only `logo-mark.svg` and `favicon.svg`, with format conversion, resizing and macOS padding only; the PR names the source of each file (table above) |
| CI fails without an icon | `check-icons.mjs` (deleted or unconfigured icon) plus the warning grep; no signing secret |
| Nothing else changes | only the icon keys, the `files:` entries, two `index.ts` lines, CI step, README; unit tests, smoke start and E2E unchanged |

## Risks and traps

- **Silent fallback.** Deleting `build/icon.ico` alone would not make electron-builder warn if `build/icons` still
  exists, because it converts from there. That is why the existence check exists. Keep both checks.
- **Windows shell.** The step switches from pwsh to bash on Windows. The commands are plain pnpm calls, and the smoke step
  already uses bash there.
- **Deep import.** `app-builder-lib/out/toolsets/icons.js` is internal. It is only used by the dev script, on the locked
  26.18.0. If a later electron-builder moves it, only regenerating breaks, not CI or packaging.
- **Network for generation.** See the generator section. Do not substitute another rasteriser silently. If the bundle
  cannot be fetched, ask DevOps to run the script.
- **Do not remove `build/tray.png` from `files:`.** The tray must keep working in packaged builds. Check that
  `scripts/smoke-start.mjs` still passes in CI (it does not look at icons).
- **Visual check.** Only Linux can be packaged on this workstation (deb/rpm need `rpm` for the rpm). macOS and Windows
  come from the CI runners. The tester or the PR should attach the CI artefacts or screenshots, and name any platform that
  was not checked by eye.
- **Release workflow.** No change. Its next run picks up the icons through the shared config.
