# Composition: brand overlay template rendered in three output sizes

## Question

How do we add a brand overlay composition (generated background, scrim, headline, kicker, Guildwise mark)
that renders to 1200x630, 1080x1080 and 1280x720 PNGs through the existing Chromium path? It must load
nothing remote, escape and length-limit the text, meet WCAG AA, fall back to a plain brand background, and
leave the video thumbnail exactly as it is today. Where does the background come from?

## Findings

### The existing render path

- `packages/video/src/browser.ts` `renderPngs(jobs: PngJob[])` launches Playwright's Chromium (or
  `AOM_CHROMIUM_PATH`), opens one page per job with `viewport = job size`, `deviceScaleFactor: 1`, calls
  `setContent(html, { waitUntil: 'load' })` and takes a screenshot. It has no request blocking, keeps
  JavaScript on and does not run offline. `renderPngs` is not exported from `src/index.ts`.
- `packages/video/src/scenes.ts`:
  - `esc()` escapes `& < > "` but not `'`. It is module-private.
  - `dataUrl(file)` picks the MIME type from the file extension.
  - `logoUrl()` returns the data URL of `assets/logo-mark.svg`.
  - `page(orient, body)` inlines `assets/templates/scene.css`.
  - `brand()` returns the mark and "Guildwise HQ".
  - `thumbnailHtml(title, kicker)` is `page('thumb', …)`.
- `packages/video/src/jobs.ts`: `thumbnailJob(script, out)` returns `{ html: thumbnailHtml(…), out, 1280x720 }`.
  `render.ts:299` renders it on its own with `renderPngs([thumbnailJob(…)])`.
- `scene.css` uses the old cobalt dark palette (`--brand: #4c63f0`). The 2.0 identity is in
  `docs/design/ui/design-system.md` and `docs/design/ui/name.md`: ink `#0D1220`, white `#FFFFFF`, hi-vis lime
  `#D4F24A` (an accent for fills and strong signals, never body text), and secondary text `#B4BDD0`.
  `packages/video/assets/logo-mark.svg` is already the 2.0 mark: an ink tile, a white G and a lime node.
- Fonts: the video worker image installs `fonts-liberation` (Dockerfile, `video-worker` stage). The font stack
  is `Inter, "Liberation Sans", "DejaVu Sans", …`. All of these are local system fonts, so no web font is needed.
- `apps/server/package.json` copies the whole `packages/video/assets` folder to `dist/video-assets`, so a new
  CSS file under `assets/templates/` ships with no build change.
- A hardened Chromium page already exists in the repo: `apps/runner/src/storage/pdf.ts`. It creates
  `newContext({ javaScriptEnabled: false, offline: true, serviceWorkers: 'block' })`, aborts every request with
  `ctx.route('**/*', r => r.abort())` (data: URLs are not routed and still load), and adds a CSP `<meta>`.
  We follow the same pattern.
- CI (`.github/workflows/ci.yml`) does not run the `@aom/video` tests at all, and neither the agent sandboxes
  nor CI have a Playwright Chromium (no `~/.cache/ms-playwright`). By ledger decision we do not ask DevOps to
  install Chromium for agent shells. So every check that can be done without a browser must not need one.
  The browser checks are skipped where Chromium is missing, as in `apps/runner/test/pdf-render.test.ts`, and
  run on the devbox.

### The background source (the open question from planning)

- GWP-136 (I2, image job) is cancelled. Its successor is the `local-image` group:
  - GWP-134 (I1, "optional generated cover asset", in review)
  - GWP-144 (image job queue, results stored as I1 assets)
  - GWP-145 (render worker: local model runtime)

  None of them has merged yet.
- **Decision (architect): this card does not depend on any of them.** The composition takes the background
  as an optional **local file path**, and the caller resolves it. In production the background is the I1
  generated cover asset, made by the GWP-144/145 image job. GWP-148, GWP-149 and GWP-139 resolve that asset
  to a file and pass the path in.
- This card adds no server code, no event and no projection change. Nothing is recorded on a post here.
  Recording the composed image (a new optional field or event) is for GWP-148/149.
- With no path, or with a file that is not a usable image, the composition renders the plain brand
  background (requirement 6). So this card can be built, tested and merged now. No dependency block was
  recorded on purpose.

## Options compared

| Topic | Option A | Option B | Choice |
|---|---|---|---|
| Template CSS | Extend `scene.css` with `body.compose-*` rules | New `assets/templates/composition.css` with its own page wrapper | **B**: `scene.css` is untouched, so the thumbnail cannot change by accident |
| Fit without cropping | Measure in the page with JS and shrink the font | A grapheme limit plus per-size font sizes chosen for the worst case, with CSS `line-clamp` as a safety net | **B**: JS stays off in the render page, and the output is deterministic |
| Network lockdown | CSP `<meta>` only | CSP plus a locked context (`javaScriptEnabled: false`, `offline`, route abort with a counter) | **Both layers**, opt-in per job so the thumbnail path is unchanged |
| Snapshot tests | Golden PNG pixel diffs | HTML snapshots (vitest, run everywhere) plus PNG size and geometry checks in Chromium (devbox) | **B**: pixel goldens break across font builds, and there is no image-diff library (none may be added) |
| Text over background | Gradient over the whole frame | A bottom panel with a scrim of minimum alpha 0.80 behind all text, plus a soft fade above it | **Panel**: the contrast is provable for *any* background |

## Design

### Files

| File | Change |
|---|---|
| `packages/video/src/scenes.ts` | New: `COMPOSITION_SIZES`, `COMPOSITION_PALETTE`, `HEADLINE_MAX`, `KICKER_MAX`, `clampText()`, `readBackground()`, `compositionHtml()`. `thumbnailHtml`, `page`, `brand` and `esc` stay **byte-for-byte unchanged**. |
| `packages/video/assets/templates/composition.css` | New stylesheet for the composition (palette comes from CSS variables that `compositionHtml` writes). |
| `packages/video/src/browser.ts` | `PngJob` gets an optional `locked?: boolean`. `renderPngs` returns `PngResult[]` (`{ out, blockedRequests: string[] }`). Unlocked jobs render exactly as today. |
| `packages/video/src/jobs.ts` | New: `compositionJobs()` and `renderComposition()`. `thumbnailJob` is unchanged. |
| `packages/video/src/index.ts` | Export `renderComposition`, `compositionJobs` and the composition constants and types from scenes.ts (scenes.ts is already `export *`). |
| `packages/video/test/composition.test.ts` | New tests (pure part runs everywhere; browser part runs where Chromium exists). |
| `packages/video/test/video.test.ts` | One new test pins the thumbnail HTML hash (see "Thumbnail unchanged"). |
| `docs/VIDEO-RENDERER.md` | Short section "Composed images": the sizes, the limits, the fallback, and that the template is offline. |

Do not touch `apps/server`. This includes `social.ts`, which belongs to GWP-148/149.

### Data model and API (`scenes.ts`)

```ts
/** The three outputs of one composition. */
export const COMPOSITION_SIZES = {
  hero:   { width: 1200, height: 630 },  // blog hero and og:image
  square: { width: 1080, height: 1080 }, // Instagram
  video:  { width: 1280, height: 720 },  // YouTube
} as const;
export type CompositionSize = keyof typeof COMPOSITION_SIZES;

/** 2.0 brand palette (docs/design/ui/design-system.md). The CSS reads these through variables; the contrast test reads them here. */
export const COMPOSITION_PALETTE = {
  ink: '#0D1220',       // plain background and scrim colour
  headline: '#FFFFFF',
  kicker: '#D4F24A',    // lime
  wordmark: '#B4BDD0',
  scrimMinAlpha: 0.8,   // minimum scrim opacity behind any text
} as const;

/**
 * Length limits, in graphemes. HEADLINE_MAX is 90: the longest headline still fits every size
 * (the hero at 4 lines, the square at 6 lines, the video frame at 4 lines) in Liberation Sans Bold and DejaVu Sans Bold.
 * Longer text is cut at a word boundary and ends with an ellipsis.
 */
export const HEADLINE_MAX = 90;
export const KICKER_MAX = 32;

export function clampText(text: string, max: number): string;

/** A validated background: produced only by readBackground, never from a caller string. */
export interface BackgroundImage { readonly dataUrl: string; readonly mime: 'image/png' | 'image/jpeg' | 'image/webp' }
export function readBackground(file: string | null | undefined): BackgroundImage | null;

export function compositionHtml(
  size: CompositionSize,
  text: { headline: string; kicker: string },
  background: BackgroundImage | null,
): string;
```

`clampText(text, max)`:
1. Replace control characters (`\p{Cc}`) with a space, collapse whitespace to one space, then trim.
2. If the text has at most `max` graphemes (`Intl.Segmenter('en', { granularity: 'grapheme' })`), return it.
3. Otherwise take the first `max - 1` graphemes and cut back to the last space. If there is no space (one very
   long word), keep the `max - 1` graphemes. Strip trailing spaces and `,;:.-–—` and append `…`. The result
   is at most `max` graphemes.
4. **Trap:** clamp *before* `esc()`. Escaping first would let a cut land inside `&amp;`.
5. An empty headline after clamping is allowed (the panel shows the kicker and the mark only). Callers send
   the post title.

`readBackground(file)` returns `null` (and the composition falls back to the plain background) when any of
these is true:
- the path is empty;
- `statSync` fails or the path is not a regular file;
- the file is larger than **15 MB**;
- the magic bytes are not PNG (`89 50 4E 47 0D 0A 1A 0A`), JPEG (`FF D8 FF`) or WebP (`RIFF????WEBP`).

The MIME type comes from the sniffed bytes, never from the extension. **SVG is refused**: an SVG can hold
scripts and external references. Read the file once and reuse the data URL for all three sizes.

`compositionHtml(size, text, bg)` builds its own page and does not use `page()`:

```html
<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">
<style>:root{--ink:#0D1220;--headline:#FFFFFF;--kicker:#D4F24A;--wordmark:#B4BDD0;--scrim:rgba(13,18,32,0.8)}</style>
<style>{composition.css}</style></head>
<body class="compose compose-hero|compose-square|compose-video">
  <img class="bg" src="{bg.dataUrl}" alt="">            <!-- only when bg !== null; plain body otherwise -->
  <div class="panel">                                  <!-- the scrim: everything readable lives inside it -->
    <div class="head"><img class="mark" src="{logoUrl()}" alt=""><span class="wordmark">Guildwise HQ</span>
      <span class="kicker">{esc(clampText(kicker, KICKER_MAX))}</span></div>
    <h1>{esc(clampText(headline, HEADLINE_MAX))}</h1>
  </div>
</body></html>
```

- The `--scrim` variable and the colour variables are generated from `COMPOSITION_PALETTE`. The contrast test
  and the pixels therefore share one source of truth. Do not hard-code these colours in the CSS.
- Text goes only into element content, never into attributes. The only attribute values are `logoUrl()` and
  `bg.dataUrl`: base64 plus a MIME type from a fixed list.
- Plain background: `body { background: var(--ink) }`, with a thin lime bar at the left edge (like the
  `body::before` bar in `scene.css`). This is the frame with `bg === null`.

`composition.css` (starting values; the builder tunes them, see "Fit"):
- `.bg { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; object-position:center }`
- `.panel`:
  - `position:absolute; left:0; right:0; bottom:0`, with padding per size;
  - `background: var(--scrim)`, solid at the minimum alpha or stronger;
  - a `::before` fade (about 120 px) above it, from `var(--scrim)` to transparent, for looks only. No text sits on the fade.
- `h1`: `color: var(--headline)`, weight 800, `overflow-wrap: break-word`, `display:-webkit-box;
  -webkit-box-orient:vertical; -webkit-line-clamp:N; overflow:hidden`. The clamp is a safety net for
  pathological text: Chromium then ends the last line with an ellipsis instead of overflowing.
- `.kicker`: lime, uppercase, letter-spacing .12em. `.wordmark`: `var(--wordmark)`, weight 600.
- Font stack as in `scene.css`: `Inter, "Liberation Sans", "DejaVu Sans", "Helvetica Neue", Arial, sans-serif`.
  Fonts are local only: no `@font-face` with a URL and no `@import`.

| Size | Padding | Mark | Wordmark / kicker | Headline | Max lines (clamp) |
|---|---|---|---|---|---|
| `hero` 1200x630 | 56 px | 44 px | 24 / 22 px | 56 px, line-height 1.1 | 4 |
| `square` 1080x1080 | 72 px | 56 px | 30 / 28 px | 72 px, line-height 1.08 | 6 |
| `video` 1280x720 | 64 px | 48 px | 26 / 26 px | 68 px, line-height 1.1 | 4 |

### Fit (requirement 3, the HEADLINE_MAX choice)

Liberation Sans Bold averages about 0.55 em per character. The text widths are 1088, 936 and 1152 px, which
gives about 34, 22 and 30 characters per line. 90 characters with word-wrap waste therefore need at most 3–4,
5 and 3–4 lines. In every case that is within the clamp, and the panel stays at or below about 70 % of the
frame height.

The browser test proves it with a realistic 90-grapheme title, using real words with long ones included.
If that title clamps on the test machine's font, **lower the font size for that size. Do not raise the clamp
beyond the panel space, and do not lower the limit.** Only if it still cannot fit, lower `HEADLINE_MAX` and
update the comment.

### Rendering (`browser.ts`, `jobs.ts`)

`renderPngs` (the existing function, same browser launch):

```ts
export interface PngJob { html: string; width: number; height: number; out: string; locked?: boolean }
export interface PngResult { out: string; blockedRequests: string[] }

// per job:
if (!job.locked) { /* today's code exactly: browser.newPage({ viewport, deviceScaleFactor: 1 }) */ }
else {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, javaScriptEnabled: false,
                                         offline: true, serviceWorkers: 'block', acceptDownloads: false });
  const blocked: string[] = [];
  await ctx.route('**/*', (r) => { blocked.push(r.request().url()); return r.abort(); });
  const page = await ctx.newPage(); /* setContent + screenshot as today */; await ctx.close();
}
```

The return type changes from `void` to `PngResult[]`. Existing callers ignore the value, so nothing changes
for them.

`jobs.ts`:

```ts
export interface CompositionInput { headline: string; kicker: string; /** local PNG/JPEG/WebP; else plain */ background?: string | null }
export interface ComposedImages {
  files: Record<CompositionSize, string>;   // <outDir>/composed-1200x630.png, composed-1080x1080.png, composed-1280x720.png
  background: 'image' | 'plain';
  blockedRequests: number;                  // must be 0; a non-zero count is logged by the caller
}
export function compositionJobs(input: CompositionInput, outDir: string): { jobs: PngJob[]; files: …; background: … };
export async function renderComposition(input: CompositionInput, outDir: string): Promise<ComposedImages>;
```

`compositionJobs` calls `readBackground` once and builds three `locked: true` jobs. `renderComposition`
renders them in **one** `renderPngs` call, so the browser launches once.

### Thumbnail unchanged (requirement 7)

Measured on the base commit `67aeb8ae` (Node 22.23.5):
`sha256(thumbnailHtml('Hire your first agent', 'Tutorial'))` is
`401d114725687ecc4b4e004927ab9427c18d2ca617cdd5fad67d2154aa291906` (5987 characters). This covers
`scene.css` and the logo, because both are inlined.

Add this assertion to `video.test.ts` **before** editing `scenes.ts`, and keep it green. Also assert that
`thumbnailJob` still returns 1280x720 with that HTML and without `locked`.

## Acceptance criteria → design → test

All tests go in `packages/video/test/composition.test.ts` unless noted.

**"Pure" tests** run anywhere. **"Browser" tests** use
`describe.skipIf(!chromiumReady)`, where the probe is a top-level
`chromium.launch({ executablePath: process.env.AOM_CHROMIUM_PATH || undefined })` in a try/catch, as
`pdf-render.test.ts` does.

**AC1: three sizes × short and long titles, everything visible and nothing cropped.**
- Pure: `toMatchSnapshot()` of `compositionHtml` for 3 sizes × {short "Hire your first agent", long
  90-grapheme title, a 140-grapheme title that gets clamped}. Replace `data:[^"]+` with `data:…` before
  snapshotting, to keep the snapshot small.
- Browser, for each of the 6 cases:
  - the PNG exists, and its IHDR width and height (bytes 16–23) equal the size, with no image library;
  - in a JS-enabled check page with the same HTML and routes aborted, the bounding boxes of `.mark`, `.kicker`,
    `.wordmark` and `h1` lie inside `[0,W]×[0,H]`;
  - `h1.scrollHeight <= h1.clientHeight + 1` (not clamped);
  - the `h1` text equals `clampText(title)`.

  The check page is test-only. The production page keeps JS off.
- When `AOM_VIDEO_COMPOSE_OUT` is set, write the PNGs there. This is for the devbox attachment.

**AC2: XSS.**
- Pure: the headline is `<script>alert(1)</script>` and the kicker is `<img src=x onerror=alert(1)>`. Assert:
  - the HTML contains `&lt;script&gt;` and `&lt;img src=x onerror=alert(1)&gt;`;
  - it contains no `<script` and no `onerror=` outside escaped text;
  - the number of `<img` tags is exactly 2 (background and mark), or 1 without a background.
- Browser: render in a check page **with JS enabled**. Assert:
  - no `dialog` event;
  - `querySelectorAll('script').length === 0`;
  - `querySelectorAll('img').length` is 2;
  - `h1.textContent` and `.kicker` `textContent` equal the original strings;
  - the production `renderComposition` of the same input succeeds.

**AC3: no network.**
- Pure: for every size, with and without a background, the HTML has no `http:`, no `https:` and no `//`
  URL in `src`, `href` or `url()`; no `@import`; no `<link`; no `<script`; and the CSP meta is present.
- Browser: `renderComposition(...).blockedRequests === 0`.
- Negative control: a `locked` raw `PngJob`, *without* CSP, containing `<img src="http://127.0.0.1:9/x.png">`,
  gives `blockedRequests.length === 1`. This proves the counter works.

**AC4: WCAG AA.**
- Pure: implement the WCAG 2.x relative luminance and contrast ratio in the test.
- Take the worst-case background, white `#FFFFFF`. Composite `COMPOSITION_PALETTE.ink` over it at `scrimMinAlpha`
  (sRGB blend, as Chromium does). Assert:
  - headline ≥ 4.5;
  - kicker ≥ 4.5;
  - wordmark ≥ 4.5;
  - the same three on plain ink.
- Also assert that the CSS variables in `compositionHtml` equal the palette, so the template really uses the
  tested colours.
- Expected values at α 0.80: white 10.13, lime 8.01, `#B4BDD0` 5.37. On plain ink: 18.68, 14.76 and 9.90.
- Note: α 0.70 would fail the wordmark (3.71). Keep 0.80.

**AC5: no background means a plain brand background.**
- Pure: `readBackground` returns `null` for each of these:
  - an undefined path;
  - a missing file;
  - a directory;
  - an SVG;
  - a `.png` file that holds text;
  - a file over 15 MB (use a sparse file or `truncate`).

  `compositionJobs` then reports `background: 'plain'` and the HTML has no `.bg` image for all 3 sizes.
- Pure: a valid PNG (a tiny fixture in `test/fixtures`, or one generated in the test from a hard-coded
  base64 1x1 PNG) gives `'image'`.
- Browser: render the plain composition, and check that the pixel at (W-10, 10) is ink. Use the screenshot
  buffer of the check page, or read it with `page.evaluate` on a canvas in the JS check page.

**AC6: the thumbnail is unchanged.**
- The hash test in `video.test.ts`, described above.

**AC7: the security review is clean.**
- The design already covers the security points:
  - escape after clamp;
  - text only in element content;
  - background MIME sniffing with SVG refused and a size cap;
  - CSP plus a locked context (no JS, offline, routes aborted);
  - no remote URLs.

## Risks and traps

- **Fonts differ by machine.** Fit is verified in the browser test on the machine that runs it (the devbox has
  Liberation Sans). `line-clamp` keeps pathological text from overflowing on any machine.
- **Browser tests do not run in agent shells or CI** (no Chromium). Say so in the handoff. They run on the
  devbox; set `AOM_CHROMIUM_PATH` there if Playwright's browser is not in the default path. Do not ask DevOps
  to install Chromium (ledger decision).
- **`page.evaluate` with `javaScriptEnabled: false`.** Geometry and XSS checks use a separate JS-enabled check
  page in the test. Do not turn JS on in the production locked context.
- **The `renderPngs` return type changes.** Check `render.ts` and `apps/server` (the video worker) still
  typecheck: `pnpm -r typecheck`.
- **Big backgrounds.** A 15 MB file becomes 20 MB of base64 in each of three `setContent` calls. That is
  acceptable on the worker. The cap keeps it bounded.
- **No event-sourcing change** in this card. If a later card records the composed image on a post, it must be
  a new optional field or a new event.

## Devbox check (test plan)

On the devbox video worker (it has Chromium and Liberation fonts), run the browser part:

```
AOM_VIDEO_COMPOSE_OUT=<dir> npx vitest run test/composition.test.ts
```

Also run it once with a real background: an image from the local model if GWP-145 is available, otherwise one
of `apps/web/public/blog/cover/*`. Attach the three PNGs (image) and the three plain ones to the card.

## Out of scope

- Wiring to the blog hero, og:image or YouTube (GWP-148) and to Instagram (GWP-149).
- Video thumbnails from the same job (GWP-139).
- Resolving the I1 asset to a file, and any server, event or projection change.
