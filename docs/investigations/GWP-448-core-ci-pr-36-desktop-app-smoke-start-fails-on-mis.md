# GWP-448: Desktop app smoke start fails on the renderer CSP message

## Question

On the development to main PR #36 (head caa335e61), the Core CI 'Desktop app' check fails on ubuntu, windows and macos.
The packaged app's renderer logs a console error ending in "Note that 'script-src' was not explicitly set, so
'default-src' is used as a fallback". The smoke start (`apps/desktop/scripts/smoke-start.mjs`) fails on every console
error. What causes the message, which merge made it fatal, and what change fixes it without loosening the CSP or the
smoke start?

## Findings

### 1. The quoted text is a suffix, not the whole message

Chromium never logs "Note that 'script-src' was not explicitly set ..." on its own. It appends that sentence to a
**CSP violation** report when the blocked directive was taken from `default-src`. A policy with no `script-src`
directive raises no warning by itself. So a script action was really refused in the renderer.

The renderer policy (`apps/desktop/src/renderer/index.html:5`, from commit 7ce83f0ba) is:

```
default-src 'self'; style-src 'self' 'unsafe-inline'
```

The effective script policy is therefore `'self'`, with no `'unsafe-eval'` and no `'unsafe-inline'`.

### 2. What is refused: zod's eval probe in the renderer bundle

I built the renderer with the repository's own config (`vite build`, output in a scratch folder) and inspected it:

- The built `index.html` loads one external module script (`./assets/index-<hash>.js`, same origin). It has no inline
  script, so `'self'` covers it.
- The bundle is 1.1 MB because the renderer imports values from `@aom/shared` (`OFFICE_TEXT`, `WIN_SETUP_TEXT`,
  `MAINTENANCE_WORDS`, `SAFETY_CHOICE_WORDS`, `presetName`). The files that define them (`setup/office.ts`,
  `setup/windows.ts`, `safety.ts`) import zod and build schemas at module top level. `@aom/shared` is not marked
  side-effect free, so the whole barrel and zod 4.6.7 end up in the renderer.
- Zod 4 has a JIT for object schemas. When it builds the first `z.object(...)`, it reads
  `allowsEval`, which runs `try { Function(""); return true } catch { return false }`. In the bundle this is:
  `var ue=p(()=>{if(it.jitless||...)return!1;try{return Function(``),!0}catch{return!1}})` and
  `c=!it.jitless,l=c&&ue.value` inside the object schema constructor.
- I loaded the built bundle in Node with jsdom and a proxy on `Function`. Loading the module made **33** `Function`
  calls: first the `Function("")` probe, then the generated object parsers. Under the renderer CSP, the first call
  (the probe) is refused. Zod catches the `EvalError` and falls back to the non-JIT parser, so the app works. But
  Chromium still reports the violation on the console as an error:
  `Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following
  Content Security Policy directive: "default-src 'self'". Note that 'script-src' was not explicitly set, so
  'default-src' is used as a fallback.`
- The smoke start sends `Log.enable` after the page is up. CDP replays earlier entries on `Log.enable`, so the smoke
  start sees this `level: 'error'` entry and fails, as designed.
- I ran the same load with `globalThis.__zod_globalConfig = { jitless: true }` set first. That is where
  `z.config()` stores its settings in zod 4.6. The bundle then made **0** `Function` calls.

I could not start the packaged Electron app in this sandbox (no Electron binary, no Xvfb), so the exact Chromium
console line above is inferred from the bundle evidence and Chromium's CSP reporting. The builder's smoke start run
and CI confirm it.

No other CSP source in the renderer is involved. The CSS (5.9 kB) loads no `url(...)`, `@import` or fonts. The main
process sets no CSP header (`apps/desktop/src/main/index.ts` only calls `win.loadFile(.../renderer/index.html)`, with
`contextIsolation` and `sandbox` on). The renderer does not load server pages, so `apps/server/src/app.ts`
`contentSecurityPolicy` is not involved.

### 3. Why setting `script-src 'self'` alone does not fix CI

The card brief's fix is to add `script-src 'self'`. Alone, that only changes the wording of the same error to
`... directive: "script-src 'self'".` without the "Note that ..." suffix. The eval is still refused, the console
error is still logged, and the smoke start still fails (correctly). The only CSP change that would silence it is
`'unsafe-eval'`, which the card forbids, and rightly so. The fix must stop the renderer from trying to eval.

### 4. Which merge made it fatal

| What | Commit | Notes |
| --- | --- | --- |
| Renderer CSP without `script-src` | 7ce83f0ba (2026-12-16) "Add the desktop app window, tray and React setup view ..." | The policy itself is fine. |
| zod-bearing `@aom/shared` values imported by the renderer | eb61fea99 / 56083c221 and the GWP-249 merge 4047a4588 (Windows setup, safety choice, maintenance note) | From these commits, every renderer start logged the refused-eval error. Nothing read the console, so nobody noticed. |
| **Smoke start added to CI, failing on any console error (with the Electron 45 bump)** | 0cb1641de (2026-12-20) "Desktop app: move Electron to 45, async safeStorage, smoke start in CI", landed on development by **merge 9d368de46** (2026-12-21, "Merge Desktop app: move Electron to a supported major (43+)", card GWP-412) | **This merge made the existing error fatal.** |

The Electron 45 upgrade itself is not the trigger. Every Chromium version reports a refused eval under this policy.
The planning note and brief say "the Electron 45 renderer now logs the script-src warning as an error". That is not
accurate: the error is a real CSP violation, and it existed before 9d368de46. The smoke start in that merge is what
made it fatal.

## Options

| Option | Effect | Verdict |
| --- | --- | --- |
| A. Add `script-src 'self'` only | Same refused eval with different wording; CI still red | Not enough |
| B. Add `'unsafe-eval'` | Silences it by loosening the CSP | Forbidden by the card |
| C. Filter or allow-list the message in smoke-start | Hides a real violation | Forbidden by the card |
| D. **Set zod `jitless: true` in the renderer before any schema is built, and add `script-src 'self'` explicitly** | No eval is attempted, so no violation. The effective script policy stays exactly `'self'` | **Recommended** |
| E. Keep zod out of the renderer (zod-free word modules in `@aom/shared`, or `sideEffects: false`) | Also removes the eval and shrinks the 1.1 MB bundle | Larger and cross-package (`sideEffects` affects the server and web builds too). Good follow-up, not needed for CI |

Option D changes nothing functionally. Under this CSP, zod already fell back to the non-JIT path because the probe
failed, so the renderer's parsing behaviour is identical. Zod documents `jitless` for exactly this case
(environments that disallow eval, such as a CSP without `'unsafe-eval'`).

## Design (option D)

### Files

1. **New `apps/desktop/src/renderer/zod-config.ts`** (a side-effect module):

   ```ts
   // The renderer's Content-Security-Policy allows no eval. Tell zod not to probe for or use its JIT
   // (new Function), which would be refused and logged as a CSP violation.
   import { z } from 'zod';

   z.config({ jitless: true });
   ```

   `zod` is already a dependency of `@aom/desktop` (`^4.6.6`). Zod 4.6 stores the config on
   `globalThis.__zod_globalConfig`, so it also applies if the bundle ever holds a second zod copy.

2. **`apps/desktop/src/renderer/main.tsx`**: import it **first**, before anything that pulls in `@aom/shared`:

   ```ts
   import './zod-config.ts';
   import { createRoot } from 'react-dom/client';
   import { App, type Bridge } from './App.tsx';
   import './app.css';
   ```

   ES modules run in import order, so the config is set before `App.tsx` → `@aom/shared` builds its schemas.
   Biome's organize-imports treats a bare side-effect import as a group boundary and does not move it. Run
   `pnpm lint` to confirm.

3. **`apps/desktop/src/renderer/index.html:5`**: set `script-src` explicitly, with the same sources as the old fallback:

   ```html
   <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'" />
   ```

   No `'unsafe-inline'`, no `'unsafe-eval'`, no wildcard. `style-src` is unchanged.

4. **New unit test `apps/desktop/test/renderer-csp.test.ts`** (vitest, no Electron):
   - Read `src/renderer/index.html` and parse the meta CSP. Assert that `script-src` is present, that its sources are
     exactly `'self'`, and that no directive contains `'unsafe-eval'` or a `*` source. Also assert that `script-src`
     has no `'unsafe-inline'` and that `default-src` is still `'self'`.
   - `await import('../src/renderer/zod-config.ts')`, then assert `z.config().jitless === true`.
   - Assert that the first import statement in `src/renderer/main.tsx` is `./zod-config.ts`. This guards the ordering
     the fix depends on.

5. **`apps/desktop/README.md`** (after line 37): add one sentence. The smoke start also fails on any renderer console
   error, including CSP violations. The renderer policy allows no eval, so zod runs `jitless` (set in
   `src/renderer/zod-config.ts`, imported first in `main.tsx`).

Do **not** change `scripts/smoke-start.mjs`, `test/smoke-start.test.ts`, `apps/server/src/app.ts` or `packages/shared`.

### Verification for the builder

- `pnpm --filter @aom/desktop typecheck`, `pnpm --filter @aom/desktop test` (unit only), and `pnpm lint`.
- Bundle check: `vite build` (`pnpm --filter @aom/desktop build`). Then confirm that the zod config call precedes the
  first schema construction in `dist/renderer/assets/index-*.js`. For example, load the bundle in Node with jsdom and
  a `Proxy` on `globalThis.Function`, as described in Findings 2. It must make 0 calls; the base commit makes 33.
- Smoke start: if an Electron binary and a display are available, package the app and run `node
  apps/desktop/scripts/smoke-start.mjs --exe <exe>`. Negative check: temporarily add `console.error('x')` in
  `main.tsx`, confirm the smoke start fails, then revert. If this cannot run in the sandbox, say so in the handoff:
  CI on PR #36 is the final check on all three platforms.

### Risks

- **Import order.** If someone later moves `import './zod-config.ts'` below `App.tsx`, the error returns. The unit
  test guards the order, and the smoke start would catch it anyway.
- **Rolldown execution order.** Vite 8 bundles with rolldown. For plain ESM modules it keeps the source import order.
  The bundle check above confirms it.
- **Behaviour.** None. Under this CSP, zod already used the non-JIT path.

## Acceptance criteria mapping

| Criterion | Design |
| --- | --- |
| `script-src` set explicitly; the "script-src was not explicitly set" message is gone | `index.html` gets `script-src 'self'`. The underlying violation is removed by `jitless`, so no CSP error is logged at all |
| Effective script policy no looser | `script-src 'self'` equals the old `default-src 'self'` fallback; no `'unsafe-inline'`, `'unsafe-eval'` or wildcard (unit test) |
| Smoke start still fails on every console error | `smoke-start.mjs` and its test are untouched; negative check in verification |
| 'Desktop app' green on ubuntu, windows, macos; others green | The fix is platform independent (renderer bundle and HTML). Confirmed on PR #36 after the merge to development |
| Cause and merge named | Findings 4: merge 9d368de46 (GWP-412, commit 0cb1641de) made the existing refused-eval CSP error fatal |

## Follow-ups (outside this card)

- The web app served by `apps/server` very likely has the same zod probe under the server CSP (`script-src` without
  `'unsafe-eval'`), so it logs the same violation in users' browsers. Setting `jitless` there too would clean that up.
- The renderer bundle is 1.1 MB for a few word tables. Zod-free word modules in `@aom/shared` would shrink it (option
  E).
