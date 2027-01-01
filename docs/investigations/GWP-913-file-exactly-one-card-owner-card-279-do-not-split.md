# GWP-913: the desktop setup window looks unstyled. Design

Base: `development` at 4559a31d1 (read-only checkout). Scope: `apps/desktop` (renderer, one main-process line, build
config) plus the end-to-end work for the tester. No wording, step, order or behaviour change.

## Question

Make the setup window (`apps/desktop/src/renderer`) look like the drawn 2.0 screens fr-04 to fr-11. It must use the
shared tokens and Geist, fit 460 x 640, follow the OS light or dark setting with no white flash, and meet WCAG AA. Every
test id, label and accessible name stays as it is.

## Findings (read in the code)

1. **Tokens are already imported.** `app.css` line 1 is `@import "../../../web/src/tokens.css";` and Vite bundles it.
   So the token reuse the planner asked about (alias or copy step) is already solved by the relative import. Keep it.
   Only the safety choice and its dialog use the tokens today. Lines 3-56 are the first plain rules (`system-ui`, `#555`,
   `#b00020`, `#fdecee`, `#1b7f3b`, `#ddd`).
2. **Dark tokens do not follow the OS by themselves.** `tokens.css` switches to dark values only on
   `:root[data-theme="dark"]`, with no `prefers-color-scheme` block. The web app sets `data-theme` with an external,
   synchronous `public/theme-init.js`, which is allowed by its CSP `script-src 'self'`. The desktop needs the same kind
   of script, without the stored-choice part. Copying the dark values into an `@media` block is not allowed, because it
   would duplicate the token values.
3. **`tokens.css` holds colours and shadows only.** Radii and the type scale live in the web app's
   `apps/web/src/index.css` `@theme` block (`--radius-control: .5rem`, `--radius-card: .75rem`, `--radius-dialog: 1rem`,
   `--text-sm: .8125rem/1.125rem`, `--text-base: .875rem/1.25rem`, `--text-xl: 1.125rem/1.625rem`). That file is
   Tailwind and cannot be imported. The desktop declares these few scale values once, as custom properties at the top of
   `app.css`, with a comment naming `index.css` as their source. They are not values from `tokens.css`, so nothing there
   is forked.
4. **The web app's Geist comes from `@fontsource-variable/geist` (^5.3.0).** It is imported in `apps/web/src/main.tsx`
   as `import '@fontsource-variable/geist/wght.css'`, with the family name `"Geist Variable"`. Vite emits the `.woff2`
   files next to the CSS, so the font loads from `'self'`.
5. **CSP** (`src/renderer/index.html`): `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'`.
   Fonts and images fall back to `default-src 'self'`, so local files load and `data:` URLs are blocked. **Trap:** Vite
   inlines assets under 4 KB as `data:` URLs by default (`build.assetsInlineLimit`). The logo SVGs are 1.7 KB, and some
   Geist subsets may be small too, so they would be blocked silently. `build.assetsInlineLimit: 0` is required.
6. **Window creation** (`src/main/index.ts` `createWindow`, about line 454): 460 x 640 with a 460 x 640 minimum, and
   `show: false` until `ready-to-show`. There is no `backgroundColor`, so the window is white until the first paint.
   Build-time values reach the main process through tsup `define` (`src/core/build-config.ts` `buildDefines`,
   `update/trust.ts`), and the new value follows that pattern.
7. **Markup causes of the reported faults:**
   - `.line, .step summary` are `display:flex`, so the icon, title and detail sit in one row: the sentence lands beside
     the title, and the empty waiting icon makes titles start at different places.
   - `<p className="about">` (the update line) is rendered by `App` **outside** `<main>`, so it has no padding.
   - There is no logo anywhere.
   - `GuideModal` (fr-09) renders `.modal` inline with no `.scrim`.
8. **Markup the unit tests pin. These strings must not change:**
   - `fix-open.test.ts:137` `` `<button type="button">${WORDS.open}</button>` ``: the Fix/Open button in `Line` has **no
     class**, so the default `button` rule must be the web "secondary" button.
   - `safety-step.test.ts:154` `<button type="button" class="primary" disabled="">Continue</button>`.
   - `involvement-devops-offer-later.test.ts:120` `<div class="callout" data-testid="devops-offer">`, cut at the first
     `</div>`. Add no class, attribute or inner `<div>` there.
   - `windows-flow.test.ts:679` counts `data-state="waiting"`, and `:718` counts bare `<li>` (4). Add no attributes to
     those `li`s.
   - `safety-step.test.ts:204` requires that the maintenance note has no `<button>` or `<input>`.
9. **What the E2E specs rely on:**
   - `step(t).getByRole('img')`, a strict locator: a step must keep **exactly one** `role="img"`.
   - `li.step .title`, `li.line .title` and `.title` / `[role=img]` inside steps.
   - The heading `Guildwise setup`, the labels `Server address` / `Pairing code`, and the button names.
   - The specs' own renderer HTTP servers (`desktop-app.spec.ts` about line 210, `desktop-safety.spec.ts` about line
     150) map only `.html`, `.js` and `.css`. Anything else goes out as `application/octet-stream`, and Chromium will
     **not draw an SVG `<img>`** served that way (fonts still load). Recorded for the tester as an E2E change: see the
     test plan.
   - `@axe-core/playwright` is already used (`tour.spec.ts`), so an accessibility check is possible.

## Options

| Question | Options | Choice |
|---|---|---|
| Tokens into the build | (a) keep the relative `@import` (works today); (b) Vite alias `@tokens`; (c) a copy step | **(a)**: already bundled, no new config. |
| Dark mode from the OS | (a) external `theme-init.js` sets `data-theme` (the web app's pattern); (b) copy the dark values into `@media (prefers-color-scheme: dark)`; (c) a Vite plugin that rewrites the selector | **(a)**: no duplication, CSP-clean, and it runs before first paint. (b) breaks the "no duplicate values" rule. (c) is too clever. |
| Geist | (a) `@fontsource-variable/geist` as in the web app; (b) commit `.woff2` files by hand | **(a)**: same package and version as the web app, no hand-copied binaries. |
| Window background | (a) tsup `define` from `tokens.css` read at build time; (b) hard-code two hex values in main | **(a)**: one source of truth; the build fails loudly if `--canvas` disappears. |
| Logo | (a) `<img>` of `apps/web/public/brand/logo-light.svg` / `logo-dark.svg`, imported through Vite; (b) inline SVG paths in JSX | **(a)**: existing files, no drawing. `alt=""` keeps the accessibility tree unchanged. |
| Callout tones | (a) add tone classes to every callout; (b) choose the tone by `role` plus a `data-tone` attribute only where needed | **(b)**: tests pin `class="callout"` on the devops-offer callout. |

## Design

### 1. Build and assets

- **`apps/desktop/package.json`**: add `@fontsource-variable/geist` `^5.3.0` (same range as `apps/web`) to
  **devDependencies**. Vite bundles it into `dist/renderer`, so the packaged app needs no `node_modules` copy. Install it
  with `aom devops install pnpm add @fontsource-variable/geist@^5.3.0 --dev` in `apps/desktop`, then commit
  `package.json` and `pnpm-lock.yaml`.
- **`apps/desktop/vite.config.ts`**: `build: { outDir, emptyOutDir: true, assetsInlineLimit: 0 }`, with a comment saying
  the CSP blocks `data:` URLs, so every font and image must be emitted as a file.
- **`src/renderer/main.tsx`**: keep line 1 `import './zod-config.ts';`, because `renderer-csp.test.ts` pins it. Then add
  `import '@fontsource-variable/geist/wght.css';` before `import './app.css';`.
- **`src/renderer/public/theme-init.js`** (new; Vite copies `public/` into `dist/renderer` unchanged). It is a classic,
  synchronous script:

  ```js
  // Sets data-theme before first paint so tokens.css uses its dark values when the computer is in dark mode.
  // External on purpose: the window's CSP is script-src 'self' (no inline scripts).
  (() => {
    var root = document.documentElement;
    var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    function apply() { root.dataset.theme = mq && mq.matches ? 'dark' : 'light'; }
    apply();
    if (mq && mq.addEventListener) mq.addEventListener('change', apply);
  })();
  ```

- **`src/renderer/index.html`**: add `<script src="./theme-init.js"></script>` in `<head>` after the CSP meta, as a
  plain script, not `type=module`, so it runs before the stylesheet paints. Vite warns that it cannot bundle it, which is
  expected (the web app does the same). **Do not touch the CSP meta.**

### 2. Window background (main process)

- **New `src/core/window-colours.ts`**, a pure module tested in unit tests:

  ```ts
  declare const __GUILDWISE_WINDOW_BACKGROUND__: { light: string; dark: string } | undefined;

  /** The page colour (--canvas) of tokens.css, light and dark; throws when either is missing. */
  export function canvasColours(tokensCss: string): { light: string; dark: string } { ... }
  //   light = --canvas inside the first `:root {` block; dark = --canvas inside `:root[data-theme="dark"] {`

  export function windowColourDefines(tokensCss: string): Record<string, string> {
    return { __GUILDWISE_WINDOW_BACKGROUND__: JSON.stringify(canvasColours(tokensCss)) };
  }

  /** The BrowserWindow background for the active scheme; undefined in an unbuilt run (Electron's default). */
  export function windowBackground(dark: boolean, built = compiled): string | undefined
  ```

- **`tsup.config.ts`**: spread `windowColourDefines(readFileSync(new URL('../web/src/tokens.css', import.meta.url),
  'utf8'))` into `define`, next to `buildDefines`.
- **`src/main/index.ts`**: import `nativeTheme` from `electron`. In `createWindow` add
  `backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors)`. Add one listener, `nativeTheme.on('updated',
  () => { const c = windowBackground(nativeTheme.shouldUseDarkColors); if (c) win?.setBackgroundColor(c); })`,
  registered once and not per window. Nothing else in main changes.

### 3. Markup (non-semantic only)

- **`App`**: wrap the three children in `<div className="shell">` and put a brand row first:

  ```tsx
  <div className="shell">
    <div className="brand">
      <img className="brand-light" src={logoLight} alt="" width={147} height={32} />
      <img className="brand-dark" src={logoDark} alt="" width={147} height={32} />
    </div>
    <UpdateBanner … />
    <SetupWindow … />
    {boot.version && <p className="about">…</p>}
  </div>
  ```

  Import the logos with `import logoLight from '../../../web/public/brand/logo-light.svg';` (and `logo-dark.svg`). The
  files are mark plus wordmark "Guildwise" drawn as paths, not font text. `alt=""` is on purpose: the window's name is
  already the `h1` "Guildwise setup", and a named image would add a new accessible element. CSS shows one of the two
  images per theme. This sits in `App`, so the connected screen (fr-08) gets it too.
- **`GuideModal`**: wrap the existing `.modal` in `<div className="scrim">`, like the other two dialogs, so fr-09's guide
  is an overlay and not a box in the page flow. The `data-testid="win-guide"` element is unchanged.
- **Windows callouts only (App.tsx)**: add `data-tone="warning"` to fr-09 and fr-10, and `data-tone="info"` to fr-05 and
  the guide's "sent to phone" callout. Leave every callout in `InvolvementChoice.tsx` alone (pinned by a test).
- **Nothing else.** No class renames. No class added to the Fix/Open button, the devops-offer callout or the bare `li`s.
  No second `role="img"` in a step. Icons keep their glyph text and `aria-label`.

### 4. `app.css` (a full rewrite; the safety rules are kept and folded into the shared ones)

Structure, top to bottom:

1. `@import` tokens (unchanged), plus `--font-sans: "Geist Variable", ui-sans-serif, -apple-system, "Segoe UI",
   Roboto, "Helvetica Neue", Arial, sans-serif;`. **Leave `system-ui` out**, because the acceptance check forbids it.
   Then the scale from `index.css` (`--radius-control/-card/-dialog`, `--text-xs/sm/base/xl` with line heights) and two
   local layout values: `--mark: 24px` and `--indent: calc(var(--mark) + 12px)`.
2. Base:
   - `*, ::before, ::after { box-sizing: border-box }`.
   - `html, body`: background `var(--canvas)`, colour `var(--fg)`, font `var(--font-sans)`, size `--text-base`,
     antialiased.
   - `body { margin: 0; overflow-x: hidden }`. This is a belt for the test; real overflow is prevented by `min-width: 0`
     and wrapping.
   - `overflow-wrap: anywhere` on `p`, `.title`, `.detail`, `.callout` and `.link` (long hosts and URLs).
3. Frame:
   - `.shell { max-width: 36rem; margin: 0 auto; padding: 16px 12px 20px }`.
   - `.brand { display: flex; padding: 4px 8px 12px }`; `.brand-dark { display: none }`;
     `:root[data-theme="dark"] .brand-light { display: none }` and `… .brand-dark { display: block }`.
   - `main` is the card: `background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-card);
     box-shadow: var(--elev-sm); padding: 16px 20px`.
   - `header`: flex, `flex-wrap: wrap`, `gap: 8px`, `justify-content: space-between`, `align-items: center`,
     `margin-bottom: 4px`.
   - `h1`: `font-size: var(--text-xl)`, weight 600, `margin: 0`, `text-wrap: balance`.
   - `.about`: `margin: 12px 0 0; padding: 0 21px;` (card padding plus its border, so it lines up with the card's
     content), `--text-xs`, colour `var(--subtle)`.
   - `.banner` (update banners): the callout look, `margin-bottom: 12px`.
4. Controls, copied from the web app's `Button.tsx` and `inputCls.ts`:
   - `button` (default = secondary): `inline-flex; align-items: center; justify-content: center; gap: 8px; min-height:
     36px; padding: 0 14px; border: 1px solid var(--control); border-radius: var(--radius-control); background:
     var(--surface); color: var(--fg); font: inherit; font-size: var(--text-sm); font-weight: 500; cursor: pointer;
     text-align: center;`.
   - Hover: `background: var(--sunken)`. Active: `translateY(1px)`. Disabled: `color: var(--disabled-fg); cursor:
     not-allowed`.
   - `button.primary`: `background: var(--brand); color: var(--brand-fg); border-color: transparent`. Hover:
     `var(--brand-hover)`. Disabled: `background: var(--sunken); color: var(--disabled-fg)`.
   - `button.link`: no border, no background, `min-height: 0; padding: 0; color: var(--brand-text);
     text-decoration: underline; text-underline-offset: 2px`.
   - Labels wrap: allow `white-space: normal` so a long label such as "Try again with administrator rights" can never
     push the page sideways.
   - `.pair` is a flex column with a 12px gap and `margin-top: 16px`. `.pair label`: flex column, `gap: 4px`,
     `--text-sm`, weight 500.
   - `input`: `width: 100%; min-height: 36px; padding: 6px 12px; border: 1px solid var(--control); border-radius:
     var(--radius-control); background: var(--surface); color: var(--fg); font: inherit`.
   - `input:focus-visible`: `outline: none; border-color: var(--brand); box-shadow: 0 0 0 3px color-mix(in srgb,
     var(--ring) 25%, transparent)`.
   - `.pair button[type=submit]`: `align-self: stretch`.
   - Focus everywhere: `:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px }`. Put the input rule
     after it. `summary:focus-visible` uses the same ring with `border-radius: 6px`.
5. Callouts:
   - `.callout, .banner`: `display: block; margin: 8px 0; padding: 10px 12px; border: 1px solid; border-radius:
     var(--radius-control); font-size: var(--text-sm)`.
   - The tone comes from role and `data-tone`, never from the class:
     - default (info): `border-color: color-mix(in srgb, var(--info-fill) 40%, transparent); background:
       var(--info-soft); color: var(--info-soft-fg)`;
     - `[role="alert"]` (danger): `var(--danger-fill)` / `var(--danger-soft)` / `var(--danger-soft-fg)`;
     - `[data-tone="warning"]`: `var(--warning-fill)` / `var(--warning-soft)` / `var(--warning-soft-fg)`;
     - `[data-tone="info"]`: info again, because it must win over `[role=alert]`;
     - `.banner[role="status"]`: info.
   - `.callout strong { font-weight: 600 }`.
   - Buttons inside a callout: `margin: 8px 8px 0 0`.
   - `.callout .options` (fr-09, fr-10): `list-style: none; padding: 0; margin: 8px 0; display: grid; gap: 8px`. Each
     `li` is a flex column with `align-items: flex-start`. Its `.detail` takes `color: inherit` (the callout's
     `*-soft-fg`), not `--subtle` and not an opacity, so its contrast stays ≥ 4.5:1.
6. Step list:
   - `ul.steps { list-style: none; margin: 8px 0 0; padding: 0 }`.
   - `ul.steps > li.step { padding: 12px 0 }`. `ul.steps > li.step + li.step { border-top: 1px solid var(--line) }` is
     the thin divider.
   - `.step > details > summary` is a grid: `grid-template-columns: var(--mark) minmax(0, 1fr) auto; column-gap: 12px;
     row-gap: 2px; align-items: start; list-style: none; cursor: pointer`. Add
     `summary::-webkit-details-marker { display: none }`.
   - Placement: `summary > .icon { grid-row: 1 / span 2 }`, `summary > .title { grid-column: 2 }`,
     `summary > .detail { grid-column: 2 }`.
   - Chevron only when there is something to open: `.step:has(> details > ul > li) > details > summary::after` (a
     rotated 6px border square, colour `var(--subtle)`, grid-column 3), rotated a further 180° on `details[open]`.
   - WinLine (fr-04/05/09/10): `ul.steps > li.step[data-state]` is a grid with `grid-template-columns: var(--mark)
     minmax(0, 1fr); column-gap: 12px`, so its `.text > .title` starts in the same column as the summary titles.
   - `.title`: weight 500, colour `var(--fg)`. `.detail`: `--text-sm` with its line height, colour `var(--subtle)`.
     Title and detail are block-level in the grid, so the sentence sits under the title.
   - Muted waiting steps: `.step.line-waiting, .step.line-not_checked` give `.title` `color: var(--muted)`. Use no
     opacity, so contrast stays ≥ 4.5:1.
   - Everything a step shows under its summary is indented to the title column with `margin-left: var(--indent)`: the
     `details > ul`, `.callout`, `.safety-choice`, `.maintenance-note`, the passkey `button.primary` and the involvement
     choice. **Replace** the old `.safety-choice` `margin: 8px 0 4px 30px` with `margin: 8px 0 4px var(--indent)` and
     remove its `max-width: 560px` (the shell limits width now).
   - Opened details (`details[open] > ul`): `list-style: none; margin: 8px 0 0 var(--indent); padding: 4px 12px;
     background: var(--sunken); border-radius: var(--radius-control)`.
   - Check rows `li.line`: a grid with `grid-template-columns: 20px minmax(0, 1fr); column-gap: 10px; padding: 8px 0`,
     and `li.line + li.line { border-top: 1px solid var(--line) }`.
   - The Fix/Open/Try again button goes **under** the text: `li.line > button { grid-column: 2; justify-self: start;
     margin-top: 6px }`. A failed line therefore reads title, message (`.detail`), callout, then the Fix button, and
     never overflows at 460.
   - The "More checks" `<details>` (direct child of `main`): `margin-top: 12px`; its summary is a link-like row with the
     same chevron; its `ul` gets the opened-details style without the indent.
7. State marks (the `span.icon[role=img]`, the same rules for steps and lines):
   - Base: `width: var(--mark); height: var(--mark); border-radius: 50%; display: inline-grid; place-items: center;
     position: relative; font-size: 13px; font-weight: 600; line-height: 1`. In `li.line` use 20px.
   - The glyph stays in the DOM, but for ok, failed and running it is hidden with `color: transparent` and the mark is
     drawn with `::before`/`::after`. That gives the same size on every OS: Geist's latin subset may lack ✓ and ✗.
   - The colours per state:

     | state (class on the `li`) | mark |
     |---|---|
     | `line-waiting`, `line-not_checked` | `border: 1.5px solid var(--control)`, transparent fill (empty grey ring) |
     | `line-running` | `border: 2px solid var(--brand-soft); border-top-color: var(--brand); animation: gw-spin .9s linear infinite` |
     | `line-ok` | `background: var(--success-soft)`; `::after` is a tick: 5x9px, `border: solid var(--success); border-width: 0 2px 2px 0; rotate(45deg)` |
     | `line-failed` | `background: var(--danger-fill)`; `::before`/`::after` are two 10x2px bars of `var(--brand-fg)` (white), rotated ±45° |
     | `line-warning` | `background: var(--warning-soft); color: var(--warning)` (the `!` glyph shows) |
     | `line-needs_you` | `background: var(--brand-soft); color: var(--brand-text)` (the `→` glyph shows) |
     | `line-optional` | `background: var(--neutral-soft); color: var(--neutral-soft-fg)` (the `–` glyph shows) |

   - The selector must hit only that row's own mark: `.line-ok > .icon`, `.line-ok > details > summary > .icon` and
     `li.step[data-state] > .icon`. A failed step must not repaint the marks of its nested lines.
   - `@keyframes gw-spin { to { transform: rotate(360deg) } }`.
   - `@media (prefers-reduced-motion: reduce) { .icon { animation: none } }`. A still ring with the brand top arc
     still reads as "running".
8. Other parts:
   - `.link-confirm`: `padding: 12px; border: 1px solid var(--line); border-radius: var(--radius-control); background:
     var(--sunken)`, buttons in a wrapped row with an 8px gap.
   - `p.link`: `--text-sm`, `var(--muted)`.
   - `.note`: `--text-sm`, `var(--muted)`.
   - `.toast`: `--text-sm`; `padding: 8px 12px; border-radius: var(--radius-control); background:
     var(--neutral-soft); color: var(--neutral-soft-fg)`.
   - `.maintenance-note`: `margin: 8px 0 0 var(--indent)`. Its `.detail` paragraphs get `margin: 4px 0`.
   - `.safety-choice h3`: `--text-base`, weight 600, `margin: 0`. The safety and involvement option cards keep the
     existing rules, with the radius set to `var(--radius-card)`. Delete the now-duplicate `.safety-choice >
     button.primary` and `button.link` blocks, keeping only `align-self: flex-start`.
   - `.modal` and `.scrim`: keep. Set the radius to `var(--radius-dialog)`, and use `max-width: min(640px, 100%)`.
     `.modal ol` gets `padding-left: 20px` and `margin: 0`.
   - `footer.runner`: `display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 16px; padding-top:
     12px; border-top: 1px solid var(--line)`. The first `span` takes `flex: 1 1 100%` at narrow widths
     (`min-width: 0`). `.runner-failed .detail` uses `var(--danger)`.
   - The connected screen: `main > h1 + p` gets `--text-base` in `var(--muted)`. `.online` is a pill: `display:
     inline-flex; gap: 6px; padding: 2px 10px; border-radius: 99px; background: var(--success-soft); color:
     var(--success-soft-fg); --text-sm; weight 500`, with a 6px dot `::before` in `var(--success)`.
   - **No hex, `rgb()` or named colour literal anywhere in `app.css`**. Every colour is a `var(--…)`. A unit test
     checks this.

### 5. Data model and API

None. No IPC, bridge, controller or words change.

## Contrast check (token pairs used for text)

These are approximate values, worked out from the token hex values in this design.

| Text on background | Light | Dark |
|---|---|---|
| `--fg` on `--surface` | ~18:1 | ~15:1 |
| `--muted` on `--surface` (waiting titles, notes) | ~7.7:1 | ~8:1 |
| `--subtle` on `--surface` / `--sunken` (sentences, about, opened details) | ~5.6 / ~4.9:1 | ~5.5 / ~5.0:1 |
| `--brand-fg` on `--brand` (primary) | ~6.6:1 | ~4.8:1 |
| `--brand-text` on `--surface` (link) | ~8:1 | ~8:1 |
| `*-soft-fg` on `*-soft` (callouts, pill) | ≥ 7:1 | ≥ 7:1 |

**Never use `--disabled-fg` for normal text** (about 2.6:1). It is fine only on disabled controls, which WCAG exempts.
The tester's axe run in both schemes confirms these values.

## How each acceptance criterion maps

| # | Acceptance criterion | Design | Proof |
|---|---|---|---|
| 1 | Tokens everywhere; no `system-ui`, `#555`, `#ddd`, `#b00020` | §4: all colours `var(--…)`, rewrite of lines 3-56 | unit test: no colour literal or `system-ui` in `app.css`; E2E screenshots |
| 2 | Geist bundled; no network for fonts or styles; CSP not looser | §1: fontsource, `assetsInlineLimit: 0`, CSP untouched | unit test: CSP string equals today's; E2E: requests only to the renderer origin, `document.fonts.check('14px "Geist Variable"')` |
| 3 | Mark and name at the top; white card on the page colour | §3 `.brand`; §4 `main` card | screenshots |
| 4 | 24 px marks per state; waiting muted | §4.7 | E2E: mark box 24x24; screenshots |
| 5 | Title above sentence; same left x | §4.6 grid | E2E alignment test |
| 6 | Dividers, failed message + Fix, opened details | §4.6 | screenshots; existing Fix specs |
| 7 | No overflow at 460; about-line margin; centred when larger | §4.2-4.3 `.shell`, wrapping | E2E `scrollWidth <= clientWidth` light and dark; screenshot at 1000 x 800 |
| 8 | OS light/dark; no white flash | §1 `theme-init.js`; §2 `backgroundColor` | unit tests (`window-colours`, `theme-init`); E2E `emulateMedia({colorScheme})`; manual on the deb |
| 9 | Focus, contrast, reduced motion, spoken labels | §4.4 focus, §4.7 reduced motion; labels unchanged | E2E axe light and dark, `animationName === 'none'`; existing `aria-label` asserts |
| 10 | No text or behaviour change; ids and names kept; specs and unit tests pass | §3 "nothing else"; finding 8 | full desktop unit suite; the three desktop specs |
| 11 | Screenshots in the handoff | test plan | builder and tester handoffs |

## Test plan

**Builder (unit, `apps/desktop/test`)**:

- **`window-colours.test.ts`**:
  - `canvasColours(real tokens.css)` returns two different `#rrggbb` values, equal to the `--canvas` lines it reads;
  - it throws when the dark block or `--canvas` is missing;
  - `windowBackground(true/false, built)` picks the right value, and returns `undefined` with no build value.
- **`renderer-look.test.ts`**:
  - `app.css` contains no `system-ui`, no `#hex`, no `rgb(`/`hsl(` and no `#555|#ddd|#b00020`;
  - the CSP meta equals exactly today's string (this guards "not loosened");
  - `index.html` has `<script src="./theme-init.js">` with no inline script body;
  - `vite.config.ts` sets `assetsInlineLimit: 0`;
  - `main.tsx` imports `@fontsource-variable/geist/wght.css`;
  - running `public/theme-init.js` in `node:vm` with a fake `document` and `matchMedia` sets `data-theme` to `dark` or
    `light` and follows a change event.
- **Keep passing unchanged**: `fix-open`, `safety-step`, `involvement-step`, `involvement-devops-offer-later`,
  `windows-flow`, `update-banner`, `renderer-csp`. They catch any markup drift from finding 8.
- Run `pnpm -C apps/desktop typecheck`, `test` and `build`. Check that `dist/renderer` contains the `*.woff2` files,
  two SVGs and `theme-init.js`, and that `grep -r "data:" dist/renderer/assets/*.css` finds nothing.
- **Screenshots for the builder's handoff**: a throwaway Playwright script under the builder's scratch folder, **not
  committed**. It serves `dist/renderer` with SVG and woff2 MIME types, injects a fake `window.guildwise` whose
  `getState` returns a fixed state per screen, and shoots at 460 x 640 with `colorScheme` light and dark. Compare each
  shot with the card's description before handing off.

**Tester (E2E, `e2e/tests`)**:

1. **Existing specs.** These are changes recorded with `aom e2e-change`. In `desktop-app.spec.ts` and
   `desktop-safety.spec.ts`, the renderer server's MIME map gains `'.svg': 'image/svg+xml'` and `'.woff2': 'font/woff2'`.
   Without them the logo shows as a broken image in the specs' screenshots. Assertions are unchanged.
2. **New `desktop-look.spec.ts`.** It serves the built renderer like the two specs above, uses a fake bridge with fixed
   `ControllerState`s (the Windows views come from `apps/desktop/src/core/windows-flow.ts`, as in `windows-flow.test.ts`),
   and runs at 460 x 640 in light and dark. It checks:
   - (a) the step list has waiting, running, ok, warning and failed rows, and the x of every
     `ul.steps > li.step > details > summary > .title` and `ul.steps > li.step > .text > .title` is equal (±0.5px);
   - (b) `scrollWidth <= clientWidth` in every state;
   - (c) the running mark has `animationName === 'none'` under `reducedMotion: 'reduce'`, and a running animation
     otherwise;
   - (d) every request goes to the renderer's own origin, with none to `fonts.googleapis`/`gstatic` or any other host,
     and `document.fonts.check('14px "Geist Variable"')` is true;
   - (e) the mark is 24x24 and `border-radius` is 50%;
   - (f) AxeBuilder with `wcag2a`, `wcag2aa` and `wcag22aa` finds no serious or critical violations in light and dark;
   - (g) Tab reaches every button and input, and each has a non-`none` outline or box-shadow when focused.
   - It writes screenshots of every state listed on the card, plus one at 1000 x 800.

**Manual (owner)**: the deb at 460 x 640 in light and dark: no white flash; Tab through all controls; make the window
larger.

## Assumptions about unlanded dependencies (GWP-907)

1. GWP-907 changes only `electron-builder.yml`, `build/` icon files, `scripts/`, CI, a new `src/core/icons.ts` and two
   lines in `src/main/index.ts` (the `icon` option in `createWindow`, and the tray image path). It does not touch the
   renderer, `vite.config.ts`, `tsup.config.ts` or `index.html`. If it does touch those files, the builder merges both
   intents. This design's renderer files do not depend on GWP-907.
2. GWP-907's `icon:` option sits in the same `new BrowserWindow({...})` object where this card adds `backgroundColor`.
   That is an adjacent-line merge only. If GWP-907 moved window creation into a helper, `backgroundColor` goes into that
   helper instead.
3. This card takes the header logo from `apps/web/public/brand/logo-light.svg` / `logo-dark.svg` through Vite, **not**
   from GWP-907's `build/` icons. Those are app icons (the mark only, padded) and are not packed into `dist/renderer`.
   If GWP-907 removed or renamed the web brand SVGs (it should not; it reads them), the import paths change.

## Risks

- **Markup drift breaks pinned unit tests** (finding 8). Mitigation: no class or attribute changes on the elements
  listed there. Run the full desktop suite.
- **Assets inlined as `data:` and blocked by the CSP**, which fails silently and shows a fallback font and no logo.
  Mitigation: `assetsInlineLimit: 0` and the unit test.
- **A theme flash before `theme-init.js` runs.** It is a classic script in `<head>`, so it runs before the body parses.
  The `backgroundColor` covers the time before first paint.
- **`:has()`**: Electron 45 (Chromium ≥ 140) supports it. Only the chevron depends on it, and nothing breaks without it.
- **Size**: a full `app.css` rewrite (about 350 lines) plus TSX, main, build and two tests. Recorded as large.

## Recommendation

Build as designed above: one card, renderer-first. The order is build config and font, then `theme-init`, then the
`app.css` rewrite, then the small `App.tsx` changes, then window colours, then the unit tests, then screenshots. The
tester adds `desktop-look.spec.ts` and the MIME-map change to the two existing specs.
