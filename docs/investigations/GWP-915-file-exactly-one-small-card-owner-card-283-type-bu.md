# GWP-915: the desktop app declares its own Geist font dependency

## Question

The setup window of the desktop app bundles the Geist font. Today `apps/desktop/vite.config.ts` finds the font by
resolving `@fontsource-variable/geist` from `apps/web`'s folder, then aliases the import to that folder. The desktop
build therefore depends on another package's `node_modules`. The fix is to declare the font in
`apps/desktop/package.json` and let normal package resolution find it. The window's look and the bundled font files
must not change.

## Findings

1. **Current code** (`apps/desktop/vite.config.ts`):
   - lines 1-2 import `createRequire` from `node:module` and `dirname, join` from `node:path`;
   - lines 6-11 build `geist` with
     `dirname(createRequire(join(import.meta.dirname, '../web/package.json')).resolve('@fontsource-variable/geist/package.json'))`;
   - line 18: `resolve: { alias: { '@fontsource-variable/geist': geist } }`.
   `join` is still needed for `root` and `outDir`. `createRequire` and `dirname` are only used by the lookup.
2. **The only consumer** is `apps/desktop/src/renderer/main.tsx:4`: `import '@fontsource-variable/geist/wght.css';`.
   Nothing else in `apps/desktop` (tsup config, electron-builder.yml, tests, scripts) refers to the alias.
   `scripts/make-icons.mjs` has its own `createRequire`. It is unrelated, so leave it alone.
3. **Versions:** `apps/web/package.json` has `"@fontsource-variable/geist": "^5.3.0"`. `pnpm-lock.yaml` resolves it to
   `5.3.0` for `apps/web` and `apps/runner`, with one package entry (`'@fontsource-variable/geist@5.3.0': {}`). The
   desktop importer (lockfile lines 236-268) has no entry yet, and `apps/desktop/node_modules/@fontsource-variable`
   does not exist. That is why the alias was added.
4. **Why a devDependency is right:** Vite bundles the font into `dist/renderer/assets`. electron-builder packs only
   `dist/**`, a few icons and `package.json` (`electron-builder.yml` `files:`), so the packaged app never needs the npm
   package at runtime. This matches the card.
5. **Baseline, measured in this shift** (renderer built from the base commit into a scratch folder with
   `pnpm --dir apps/desktop exec vite build --configLoader runner --outDir <scratch> --emptyOutDir`). Five Geist files
   were emitted:

   | file | sha256 |
   |---|---|
   | `geist-cyrillic-ext-wght-normal-DjL33-gN.woff2` | `2317fa4bb293c9c0b110e18315d529235c47a0ddd3338cea3d8c7955e927899e` |
   | `geist-cyrillic-wght-normal-BEAKL7Jp.woff2` | `6894439694946a589d157ece003086960a6a4013d74a813dab7602efdb3d8c09` |
   | `geist-latin-ext-wght-normal-DC-KSUi6.woff2` | `824f485b5d26e2f2da3c2b236132ece1bc8e4e43373452950bb0e40548b4313f` |
   | `geist-latin-wght-normal-BgDaEnEv.woff2` | `19f9c92546aa300c312235e3125af1b81394d8db9a4bc4a425cd5b641d2d54e1` |
   | `geist-vietnamese-wght-normal-6IgcOCM7.woff2` | `8fa40e5d248247735eb97a0bd593b8852440430600d6ba01364c31fe0abc1fe1` |

   All five `url(...)` entries in the built CSS are relative (`./geist-...woff2`), and the CSS has no `http(s)://`.
   Vite names files by content hash. With the same package version (5.3.0 from the same store), the file names and
   hashes after the change must be exactly these.
6. **Tests:** `apps/desktop/test/renderer-look.test.ts` checks the `Geist Variable` rule, the `wght.css` import line in
   `main.tsx`, `assetsInlineLimit: 0` in `vite.config.ts`, and the exact CSP string in `index.html`. None of these
   depend on the alias, so the tests should pass unchanged. E2E: `e2e/tests/desktop-look.spec.ts` (only local
   requests, `document.fonts.check('14px "Geist Variable"')`) and `desktop-app.spec.ts` serve the built renderer.
   They do not need changes.
7. **Lockfile procedure (ledger):** in GWP-894 and GWP-911 the renewal was requested on the Desk and done once by the
   owner's side from the worktree root, with pnpm 12.30.1: `pnpm install --lockfile-only --ignore-scripts`, then
   `pnpm install --frozen-lockfile`. In GWP-894, `aom devops install pnpm` refused because of
   `patchedDependencies`, so the Desk route is the reliable one. `packageManager` is `pnpm@12.30.1`.

## Options

| Option | Notes | Verdict |
|---|---|---|
| (a) devDependency in `apps/desktop` and no alias | Normal resolution. The lockfile gains one importer entry. The package already exists, so no new download. | **Chosen** (the card asks for it) |
| (b) Keep the alias, but resolve from the workspace root | Still depends on another package's install. | Rejected |
| (c) Commit the `.woff2` files | Binaries copied by hand, and they can drift from the web app. | Rejected (also rejected in GWP-913) |

## Design

### `apps/desktop/package.json`

Add one line in `devDependencies`, in alphabetical order, as the first entry:

```json
  "devDependencies": {
    "@fontsource-variable/geist": "^5.3.0",
    "@types/react": "^19.0.0",
    ...
```

Change nothing else. Do not add `geist-mono`: the desktop window does not use it.

### `apps/desktop/vite.config.ts`

Expected result:

```ts
import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** The renderer (React) of the desktop app, loaded from disk by the main process. */
export default defineConfig({
  root: join(import.meta.dirname, 'src/renderer'),
  base: './',
  plugins: [react()],
  build: {
    outDir: join(import.meta.dirname, 'dist/renderer'),
    emptyOutDir: true,
    // the window's CSP blocks data: URLs, so every font and image is emitted as a file (never inlined)
    assetsInlineLimit: 0,
  },
});
```

- Remove `import { createRequire } from 'node:module';`, remove `dirname` from the `node:path` import, remove the
  `geist` constant with its doc comment, and remove the `resolve:` line.
- Keep `assetsInlineLimit: 0` and its comment: `renderer-look.test.ts` checks for it.

### `pnpm-lock.yaml`

Do not regenerate it yourself. After the `package.json` edit is committed, ask on the Desk
(`--topic environment`) for this to be run once in the card worktree root, with pnpm 12.30.1:
`pnpm install --lockfile-only --ignore-scripts`, then `pnpm install --frozen-lockfile`. No `pnpm update`, no commit.
Ask for the output, `git diff --stat` and `sha256sum pnpm-lock.yaml`.

The only expected lockfile change is in the `apps/desktop:` importer, as the first entry under `devDependencies:`:

```yaml
    devDependencies:
      '@fontsource-variable/geist':
        specifier: ^5.3.0
        version: 5.3.0
      '@types/react':
```

There should be no change under `packages:` or `snapshots:`, because `@fontsource-variable/geist@5.3.0` is already
there. If anything else moves (a peer dedupe or another version), stop and ask before committing (ledger: GWP-894).
The frozen install also creates the `apps/desktop/node_modules/@fontsource-variable/geist` link that the build needs.

If the Edit tool cannot change `apps/desktop/package.json`, say so in the same Desk question and ask the owner's side
to add the line as well.

## Risks

- **Stale or different store content:** the font files could differ if a different 5.3.x were resolved. The lockfile
  pins 5.3.0, and the baseline hashes above catch any drift.
- **The build runs before the frozen install:** without the link, Vite fails with "failed to resolve import
  @fontsource-variable/geist/wght.css". Build only after the renewal.
- **Other places that reach into `apps/web`** (`app.css` `@import "../../../web/src/tokens.css"` and the logo SVG
  imports in `App.tsx`) are relative source imports, not folder lookups in `vite.config.ts`. They are out of scope.
  Do not touch them (card constraint: only three files change).

## How each acceptance criterion is met

| Acceptance criterion | Design | Check |
|---|---|---|
| package.json lists geist ^5.3.0 in devDependencies | package.json edit | `git diff` |
| vite.config.ts has no geist alias or folder lookup | vite.config.ts edit | `grep -n "createRequire\|alias\|web/" apps/desktop/vite.config.ts` returns nothing |
| Lockfile renewed by the owner's side; only the desktop importer moves; frozen install passes | Desk request | lockfile diff shows only the 3 lines above; the Desk answer includes the frozen install's exit 0 |
| Same Geist files in the built renderer | normal resolution of the same 5.3.0 | rebuild into a temporary `--outDir`; the 5 names and sha256 values equal the table in Findings 5 |
| No external font requests; CSP unchanged | nothing in CSS or HTML changes | `grep -o 'url([^)]*)'` on the built CSS gives only `./geist-*.woff2`; `renderer-look.test.ts` checks the CSP |
| Desktop unit tests and E2E specs pass | — | `pnpm --filter @aom/desktop test`; the desktop E2E specs (`desktop-*.spec.ts`) are run by the tester, or by the builder if the environment allows |
| Only 3 files change | — | `git diff --stat 1610e59f5...HEAD` |

## Recommendation

Build option (a) as above. The change is about 10 lines, plus the lockfile lines from the owner's side. No tests need
changes, because the existing unit and E2E tests already cover the font and the CSP. The backlog item
535a3d10-aa86-497b-832d-1eeb79f40e52 should be linked to this card by the owner or the BA.
