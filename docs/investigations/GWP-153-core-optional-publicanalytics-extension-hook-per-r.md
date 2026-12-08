# Optional analytics tag on public pages: extension hook and per-response CSP

Design for the core side of "Public pages: an extension point for an analytics tag on the landing, blog and release
pages only". The hosted extension that fills in the Measurement ID is a separate change in the hosting repository and
depends on this one.

## 1. The question

The core is open source and must ship no analytics. A hosting extension must be able to switch on a Google Analytics 4
tag on the public pages only (blog, releases and the landing pages it names) without:

- inline scripts, `'unsafe-inline'` or `'unsafe-eval'`;
- widening the CSP of any other response (app, `/api`, `/platform`, Desk, public forms, attachments);
- changing plain core's output by even a byte;
- needing a restart when the ID changes.

## 2. Findings (current code)

| Area | Where | What it does today |
| --- | --- | --- |
| Extension interface | `apps/server/src/extension.ts:60` | `ServerExtension` has static fields (`cspFormActions`, `publicPages`, ...) and async hooks that take `ctx` (`screenAddress(ctx, ...)`, `decorateActiveOrg(ctx, ...)`). `createExtensionHost` refuses duplicates (e.g. only one `planLimits`). |
| Base CSP | `apps/server/src/app.ts:291` `contentSecurityPolicy(config, formActions)` | Built once at boot (`app.ts:536`). `script-src 'self'`, `img-src 'self' data:`, `connect-src 'self' <ws>`. |
| Per-response widening | `app.ts:540-552` onSend | Reads `x-aom-frame-src`, removes it, and if no route set its own CSP, sends `${csp}; frame-src <value>`. Routes that set their own CSP (attachments, cover/media images, public forms' `publicPageCsp`) keep it. |
| Blog and releases | `apps/server/src/routes/blog-public.ts` | Every HTML page that matters (`/blog`, `/blog/tag/:tag`, `/blog/:slug`, `/releases`, `/releases/:version`) goes through one `serve()` function (line 66). It renders through an in-memory cache, sets `x-aom-frame-src` when the body has a YouTube embed (line 82), computes an ETag over the body and answers 304 on a match. `serve()` is also used for `rss.xml` and `sitemap.xml`. 404/410 pages and the unsubscribe pages call `messagePage()` directly, not through `serve()`. |
| Render | `apps/server/src/blog/render.ts` | `layout()` (line 111) has no config parameter. The only `<script>` today is the JSON-LD data block in `<head>` (its `<` is escaped, so it can never hold a `</head>`). |
| Landing and static pages | `app.ts:783-825` (only when `AOM_SERVE_WEB`) | `/` sends `landingFor(...)` (landing.html for a visitor without a valid session, else the app shell index.html), `no-cache`, `vary: Cookie`. `/privacy`, `/terms`, `/trust`, `/popia` and the extension's `publicPages` (`/pricing`, `/license/:id` in the hosted build) are prerendered files sent with `sendFile`, falling back to index.html. |
| `/assets` | `@fastify/static` over the web dist with `wildcard: false` | Registers one route per file found at boot. Vite writes hashed files to `dist/assets`. There is no `apps/web/public/assets`. |
| Server build | `apps/server/package.json` `build: tsup` | Bundled. A loose `.js` file next to the source is not shipped unless the build script copies it. |
| E2E stack | `e2e/global-setup.ts` | Starts plain core (no extension) on port 4601 with `AOM_SERVE_WEB=true`. The e2e package does not import server code. The ledger shows tester shifts often have no Playwright browser, and the browser E2E is then waived. So a unit-level test of the script logic matters. |
| Hosted extension | hosting repo `server/src/index.ts:118-123` | Sets `cspFormActions` and `publicPages: [/pricing, /license/:id]`. Its landing build (`web/vite.landing.config.ts`) writes landing.html, privacy/terms/trust/popia.html and pricing.html, which are copied over the core dist. |

## 3. Options and decisions

### 3.1 How the tag gets into the page

- **A. Thread an `analytics` option through `layout()` and every page function** (the brief's first idea). This changes
  six function signatures in `render.ts`, which GWP-148 is also changing in the same group. It also puts a request-time
  value into a body that `serve()` caches by content version, so the cache key would need the ID too. It does not help
  the landing pages, which are static files.
- **B. Inject after rendering: one helper puts the tag before the first `</head>`** (recommended). `render.ts` does not
  change at all, so plain core output is identical by construction and GWP-148 has no conflict. The blog cache stays
  analytics-free and the tag is added per request. The same helper serves the blog, the releases and the static landing
  files. The first `</head>` is always the real one: titles and descriptions are escaped, and JSON-LD escapes `<`.

**Decision: B.** This replaces the brief's "pass the option into layout()".

### 3.2 Which landing pages, and how the extension names them

- **Predicate on the hook result**: dynamic, but harder to test and to reason about in review.
- **Static list on the extension** (recommended): `publicAnalyticsPages?: string[]`, route strings exactly as the core
  registers them (`'/'`, `'/pricing'`, `'/privacy'`, ...). Default none.

**Eligibility by construction.** Only these core handlers ever look at the list:

1. `GET /`, and only when `landingFor()` picks `landing.html`. The app shell `index.html` for a signed-in visitor never
   gets the tag.
2. The four legal routes, and only when their prerendered file exists (not the index.html fallback).
3. The extension's `publicPages` routes, and only when the file exists (not the index.html fallback).

An entry that names anything else (`/api/x`, `/platform`, `/f/...`) has no effect, because no other handler reads the
list. That makes validation at boot unnecessary. Still, add a light boot check in `createExtensionHost`: every entry is a
string that starts with `/`, or it throws, the same way `mergeSecurityLocks` treats a programming error.

Docs must warn: do not mark a page whose path carries a secret or an id (`/license/:id`). The script also strips query
strings (see 3.5).

### 3.3 Per-response CSP

- **Copy the `x-aom-frame-src` pattern but take the sources from the header value**: rejected. A header value that
  becomes CSP sources is one bug away from letting anything widen the policy.
- **A flag header, with the sources as a core constant** (recommended). The route sets `x-aom-analytics: 1`. onSend always
  removes it. If no route set its own CSP and the status is 200 or 304, onSend uses a second policy string built at boot
  with the Google sources. It composes with `frame-src`: a blog article with a YouTube embed and analytics gets both.

The 304 case matters. A browser updates the stored headers from a 304, so a revalidated page whose cached body has the
tag must get the same widened CSP. `serve()` already sets `x-aom-frame-src` before the ETag check, and the analytics flag
must be set before the ETag check too.

### 3.4 Where `analytics.js` lives

- **`apps/web/public/assets/analytics.js`** (copied into the dist by Vite): only served with `AOM_SERVE_WEB`. It mixes
  an unhashed file into the hashed `/assets`, it cannot be unit-tested from the server suite, and the hosting image's
  landing build copy must not drop it.
- **A server route `GET /assets/analytics.js` serving a TypeScript string constant** (recommended). It works with or
  without the web build (dev, vitest, the e2e stack). It survives the tsup bundle. The same constant can be run in
  `node:vm` with a fake `window` to unit-test the GPC/DNT/consent logic, which matters because the browser E2E is often
  waived in tester shifts. Register it unconditionally: on plain core nothing references it, and it does nothing unless a
  page carries the tag with a valid ID. Do **not** also add a file at `dist/assets/analytics.js`, because
  `@fastify/static` would register the same route and boot fails (loudly, which is acceptable).

**Decision: server route.**

### 3.5 Privacy details beyond the card

- **Unsubscribe pages** (`/blog/unsubscribe/:token`) are under `/blog/*` but carry a token in the URL. With design B
  they never get the tag, because they do not go through `serve()`. Keep it that way and test it.
- **404/410 message pages and `rss.xml`/`sitemap.xml`**: no tag. Only the five HTML routes pass `analytics: true` to
  `serve()`.
- **`page_location`**: GA sends the full URL by default. The script sets `page_location` to origin + path + only the
  `utm_source|utm_medium|utm_campaign|utm_term|utm_content` parameters, so no token-like query parameter can leave the
  site. (`/blog?page=2` is then reported as `/blog`, which is acceptable.)
- `referrer-policy: no-referrer` stays. It governs referrers our pages send, not GA.

## 4. Design

### 4.1 `apps/server/src/extension.ts`

```ts
/** What `publicAnalytics` returns: a GA4 Measurement ID (public, not a secret). */
export interface PublicAnalyticsSettings { measurementId: string }

// on ServerExtension, next to cspFormActions:
/**
 * The analytics tag of the public pages (blog, releases and `publicAnalyticsPages`). Called on every request to such a
 * page (never cached), so a settings change applies at once. Null, a throw, a timeout or an invalid ID: no tag and the
 * normal CSP. The core ships none.
 */
publicAnalytics?(ctx: Ctx): Promise<PublicAnalyticsSettings | null>;
/** Static pages that may carry the analytics tag: `/` (the landing page), the legal pages, `publicPages` routes. Default none. */
publicAnalyticsPages?: string[];
```

In `createExtensionHost`, refuse more than one extension with `publicAnalytics` (same as `planLimits`). Also throw if a
`publicAnalyticsPages` entry is not a string starting with `/`. Add `analyticsPages: ReadonlySet<string>` to
`ExtensionHost`, merged from all extensions.

### 4.2 New module `apps/server/src/analytics/public-analytics.ts`

```ts
export const MEASUREMENT_ID = /^G-[A-Z0-9]{4,16}$/;
export const ANALYTICS_HEADER = 'x-aom-analytics';
export const ANALYTICS_SCRIPT_PATH = '/assets/analytics.js';
export const ANALYTICS_HOOK_TIMEOUT_MS = 1000;
export const GA_SCRIPT_SRC = ['https://www.googletagmanager.com'];
export const GA_CONNECT_IMG_SRC = [
  'https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://*.googletagmanager.com',
];

/** The valid Measurement ID for this request, or null (no hook, null, invalid, throw or timeout: fail closed). */
export async function publicAnalyticsId(ctx: Ctx): Promise<string | null> {
  const ext = ctx.ext.list.find((e) => e.publicAnalytics);
  if (!ext?.publicAnalytics) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    const r = await Promise.race([
      ext.publicAnalytics(ctx),
      new Promise<null>((res) => { timer = setTimeout(() => res(null), ANALYTICS_HOOK_TIMEOUT_MS); }),
    ]);
    const id = r?.measurementId;
    return typeof id === 'string' && MEASUREMENT_ID.test(id) ? id : null;
  } catch (err) {
    ctx.log.warn({ err }, 'publicAnalytics failed: page served without analytics');
    return null;
  } finally { clearTimeout(timer); }
}

/** Puts the one tag before the first `</head>`; null when there is none (the caller then serves the page unchanged). */
export function withAnalyticsTag(html: string, id: string): string | null {
  const i = html.search(/<\/head>/i);
  if (i < 0) return null;
  const tag = `<script src="${ANALYTICS_SCRIPT_PATH}" data-measurement-id="${escapeHtml(id)}" defer></script>`;
  return html.slice(0, i) + tag + html.slice(i);
}
```

Notes:

- JS `$` does not match before a trailing newline, so `'G-ABC123\n'` is refused. Do not trim: a value with spaces counts
  as off. The hosting extension should trim when it saves the value.
- `escapeHtml` comes from `@aom/shared` (already used in render.ts). The ID is validated first and escaped anyway, as
  requirement 6 asks.
- A hanging hook's promise is left to settle on its own. Only the timer is cleared. Do not log on timeout every time
  (it would log on every page view). A `debug` line is enough.

### 4.3 CSP: `app.ts`

Extend `contentSecurityPolicy(config, formActions, opts?: { analytics?: boolean })`. With `analytics`, `script-src`
becomes `'self' https://www.googletagmanager.com`, and `img-src` / `connect-src` get the three Google sources appended
after their current values. Without `opts` the output must be **identical** to today (assert it with a string
equality test against the current literal).

Build `cspAnalytics` at boot next to `csp`. Rewrite the start of the onSend hook:

```ts
const analytics = reply.getHeader(ANALYTICS_HEADER) !== undefined;
if (analytics) reply.removeHeader(ANALYTICS_HEADER);          // always stripped, whatever happens next
const frame = reply.getHeader('x-aom-frame-src');
if (frame !== undefined) reply.removeHeader('x-aom-frame-src');
if (!reply.hasHeader('content-security-policy')) {
  const base = analytics && (reply.statusCode === 200 || reply.statusCode === 304) ? cspAnalytics : csp;
  reply.header('content-security-policy', frame !== undefined ? `${base}; frame-src ${String(frame)}` : base);
}
```

Keep the order of the other headers exactly as today, so the header snapshot does not move. An error thrown after the
flag was set still goes through onSend, so the flag is stripped. The status check keeps a 500 JSON error from getting the
wide policy.

### 4.4 Blog and releases: `routes/blog-public.ts`

- `serve(req, reply, key, type, render, status = 200, opts: { analytics?: boolean } = {})`, or an options object if
  that reads better.
- After the cache lookup: `const id = opts.analytics && status === 200 ? await publicAnalyticsId(ctx) : null;`, then
  `const tagged = id ? withAnalyticsTag(hit.body, id) : null; const body = tagged ?? hit.body;`.
- If `tagged`, set `x-aom-analytics: 1` **before** the ETag/304 branch, next to `x-aom-frame-src`.
- Compute the ETag over `body` (the final bytes), so switching the ID on or off changes the ETag and a cached page
  revalidates. Plain core: `body === hit.body`, so the ETag is unchanged.
- Pass `{ analytics: true }` only from `/blog`, `/blog/tag/:tag`, `/blog/:slug`, `/releases`, `/releases/:version`. Do not
  pass it from rss, sitemap, 404/410 message pages or anything under `/blog/unsubscribe`.
- `render.ts` is **not changed**.
- `cache-control: public, max-age=300` stays. A setting change applies on the next request that reaches the server. A
  browser or CDN may keep the old page up to 5 minutes, and the docs say so.

### 4.5 Landing and static pages: `app.ts` serveWeb block

Add one local helper used by `/`, the legal routes and the `publicPages` routes:

```ts
async function sendPage(req, reply, route: string, file: string) {
  if (file !== 'index.html' && ctx.ext.analyticsPages.has(route)) {
    const id = await publicAnalyticsId(ctx);
    if (id) {
      const html = await readFile(join(root, file), 'utf8').catch(() => null);
      const tagged = html ? withAnalyticsTag(html, id) : null;
      if (tagged) return reply.header(ANALYTICS_HEADER, '1').type('text/html; charset=utf-8').send(tagged);
    }
  }
  return reply.sendFile(file);   // today's path, unchanged
}
```

- `/` → `sendPage(req, reply, '/', landingFor(...))`. The existing `no-cache` and `vary: Cookie` stay.
- Legal: `sendPage(req, reply, `/${doc}`, exists ? `${doc}.html` : 'index.html')`.
- publicPages: `sendPage(req, reply, page.route, exists ? page.file : 'index.html')`. Match on the route **pattern**
  (`page.route`), not on `req.url`.
- `reply.sendFile` sets an ETag and Last-Modified. The tagged path does not, which is fine because these pages are
  `no-cache` anyway. Check that the content-type matches what `sendFile` sends for `.html`
  (`text/html; charset=utf-8`).
- No read cache is needed (landing.html is small and `no-cache`). If the builder wants one, key it by path and mtime.

### 4.6 The script: new `apps/server/src/analytics/script.ts` and route

`export const ANALYTICS_JS = ...` (an ES5-style IIFE, no backticks inside). Register the route unconditionally, outside
the serveWeb block, e.g. in a small `analyticsRoutes(ctx)` plugin registered right after `blogPublicRoutes`:
`GET /assets/analytics.js` → `content-type: text/javascript; charset=utf-8`, `cache-control: public, max-age=3600`,
an ETag over the constant. The default CSP from onSend is fine.

```js
(function () {
  'use strict';
  if (window.__gwAnalytics) return;                       // one page_view per page, even if included twice
  var el = document.currentScript || document.querySelector('script[data-measurement-id]');
  var id = el && el.getAttribute('data-measurement-id');
  if (!id || !/^G-[A-Z0-9]{4,16}$/.test(id)) return;
  var nav = window.navigator || {};
  if (nav.globalPrivacyControl === true) return;          // Global Privacy Control
  var dnt = nav.doNotTrack || window.doNotTrack || nav.msDoNotTrack;
  if (dnt === '1' || dnt === 'yes') return;               // Do Not Track
  window.__gwAnalytics = true;
  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }   // must push `arguments`, not an array
  gtag('consent', 'default', {
    analytics_storage: 'granted', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied',
  });
  gtag('js', new Date());
  var q = new URLSearchParams(location.search), keep = new URLSearchParams();
  ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'].forEach(function (k) {
    var v = q.get(k); if (v) keep.set(k, v);
  });
  var qs = keep.toString();
  gtag('config', id, {
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
    page_location: location.origin + location.pathname + (qs ? '?' + qs : ''),
  });                                                      // config sends the one page_view (send_page_view default)
  var s = document.createElement('script');
  s.async = true;
  s.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id);
  document.head.appendChild(s);
})();
```

Traps:

- `gtag()` must push the `arguments` object. gtag.js ignores plain arrays, and an arrow function with rest parameters
  silently breaks tracking.
- The consent default must come before `config`.
- Do not send a second `gtag('event', 'page_view')`, because `config` already sends one.
- `defer` on the tag keeps `document.currentScript` set (classic script). The `querySelector` fallback covers browsers
  where it is not.
- GA4 "enhanced measurement" (scroll, outbound clicks) is a property setting in the GA admin, not code. Its events are not
  `page_view`, so "exactly one page_view" holds on these static pages.

### 4.7 Data model and events

None. No event, no projection, no migration. The ID lives in the extension (the hosting repository stores it in its own
settings).

## 5. Risks

| Risk | Mitigation |
| --- | --- |
| Plain core output changes (header order, CSP string, ETag) | `render.ts` untouched; `contentSecurityPolicy` without opts asserted equal to today's literal; snapshot recorded on the base commit **before** the change (see 6). |
| Wide CSP leaks to another response | Flag header, not values; widen only when no route CSP is set and status is 200/304; flag only set by `serve({analytics})` and `sendPage` for marked routes; tests on every excluded surface. |
| App shell gets the tag via `/` | `sendPage` refuses `index.html` explicitly; test with a valid session cookie. |
| Slow or broken extension blocks pages | 1 s timeout, catch, fail closed, 200. |
| Tokens in URLs sent to Google | Unsubscribe pages excluded; query stripped to utm_* in the script; docs warn against marking id-bearing routes. |
| Group conflict with GWP-148 in `render.ts` | Avoided: this card does not touch `render.ts`. It touches `blog-public.ts` `serve()` only. |
| Duplicate `/assets/analytics.js` route if a file is later added to the web dist | Boot fails loudly; mentioned in a code comment. |

## 6. Tests (builder: vitest in `apps/server/test`; tester: one Playwright spec)

New `apps/server/test/public-analytics.test.ts` (plus small additions to existing files where natural):

1. **Byte-identical (snapshot)**: write this test **first** and run it on the unchanged code to record the snapshot,
   then implement. For `/blog/<fixed slug>` and `/releases/<a fixed old version from CHANGELOG>` on plain core, snapshot
   the body with volatile values normalised (ISO timestamps and formatted dates) and the response headers minus `date`
   and `etag`. Also assert `content-security-policy` equals the plain `contentSecurityPolicy(config)` exactly.
2. **Hook returning null**: a second app (`createTestApp({ reset: false, extensions: [stub] })` on the same data, or the
   same setup run twice) produces the same body, CSP and ETag as plain core for `/blog`, a post, `/releases`, a release.
3. **Valid ID** (stub `publicAnalytics: async () => ({ measurementId: current })`): blog index, tag page, article,
   releases index, release page each contain exactly one `/assets/analytics.js` tag with `data-measurement-id="G-..."`.
   Their CSP `script-src` is `'self' https://www.googletagmanager.com` with no `unsafe-inline`/`unsafe-eval`, and
   `connect-src`/`img-src` contain the three hosts. An article with a YouTube embed has both `frame-src` and the Google
   sources. A 304 revalidation carries the widened CSP.
4. **Landing** (`env: { AOM_SERVE_WEB: 'true', AOM_WEB_DIST: <tmp dir with index.html, landing.html, privacy.html, pricing.html> }`,
   stub with `publicAnalyticsPages: ['/', '/pricing']` and `publicPages: [{route:'/pricing', file:'pricing.html'}, {route:'/other', file:'other.html'}]`):
   `/` without a session is tagged and widened; `/` with a valid session (index.html) is not; `/pricing` is tagged;
   `/privacy` (not marked) and `/other` are not.
5. **Never**: with a valid ID, a signed-in app page (SPA fallback), `/api/health` and one authenticated `/api/...`, a
   `/platform` page, a public form page (`/f/<id>`, its own CSP unchanged), an attachment or `/blog/media/...` image,
   `/blog/rss.xml`, `/sitemap.xml`, a 404 blog page and `/blog/unsubscribe/<token>` carry neither the tag nor any Google
   host in their CSP.
6. **Header stripped**: no response in tests 3 to 5 has `x-aom-analytics` (and still no `x-aom-frame-src`).
7. **Invalid IDs (table)**: `''`, `'UA-123'`, `'G-abc'`, `'G-ABC'` (too short), `'G-' + 'A'.repeat(17)`,
   `'G-ABC123\n'`, `'G-abc"><script>'`, `' G-ABC123'`, a non-string, `{}` (missing field): no tag, CSP equals plain.
8. **Per request**: change the stub's variable between two requests (off → `G-AAAA1111` → `G-BBBB2222` → null). Each
   response follows at once with no restart, and the ETag changes with it.
9. **Fail closed**: a hook that throws → 200 without the tag; a hook that never resolves → 200 without the tag
   (use a short timeout, or `vi.useFakeTimers` around the call).
10. **`createExtensionHost`**: two extensions with `publicAnalytics` throw; a bad `publicAnalyticsPages` entry throws.
11. **The script** (`ANALYTICS_JS` in `node:vm` with a fake `window`/`document`/`navigator`/`location`): valid ID →
    dataLayer gets consent default (granted/denied/denied/denied) **before** config, config has both `allow_*: false`
    and the stripped `page_location`, one script element with the gtag URL is appended; GPC true → nothing pushed, no
    element; `doNotTrack '1'` (navigator and window) → nothing; invalid `data-measurement-id` → nothing; run twice →
    one config call. `GET /assets/analytics.js` answers 200 `text/javascript` with the constant.

**Browser test (tester, `e2e/tests/public-analytics.spec.ts`, new project depending on nothing):** the e2e stack is
plain core, so it has no extension. Use `page.route` on a public URL (e.g. `/blog`): `route.fetch()` the real page, insert
`<script src="/assets/analytics.js" data-measurement-id="G-TEST1234" defer></script>` before `</head>`, and serve it
with the widened CSP (the real header with the Google sources added the same way as in 4.3). The real
`/assets/analytics.js` comes from the server. Intercept `https://www.googletagmanager.com/**` with a small stub gtag.js
that sends one `.../g/collect?en=page_view` request when it sees `config`. Intercept and record
`https://*.google-analytics.com/**` and `https://*.analytics.google.com/**`. No real call to Google. Assert: one gtag.js
request, exactly one page_view collect, no CSP violation in the console. With
`addInitScript` defining `navigator.globalPrivacyControl = true`, and separately `navigator.doNotTrack = '1'`: zero
requests to any Google host. Server markup and headers are proven by the vitest suite. The real extension is checked on
UAT once the hosting card is deployed. If the tester shift has no Playwright browser, the ledger precedent applies, and
test 11 is the fallback evidence for the script.

## 7. Docs

- `docs/SELF-HOSTING.md` section 10 (Optional features): a new "Analytics on public pages" subsection. The core sends
  no analytics and has no setting for it. An extension can turn on a GA4 tag through `publicAnalytics` /
  `publicAnalyticsPages`. Only the blog, the releases and the landing pages it names are affected, never the app, `/api`,
  the platform, forms or files. GPC/DNT are honoured. Consent Mode is analytics-only. A change can take up to 5 minutes to
  reach cached blog pages.
- `docs/ARCHITECTURE.md` section 40: add `publicAnalytics` and `publicAnalyticsPages` to the hook list. Section 18
  "Headers" (line ~2065): one sentence on the per-response CSP. Routes may set the internal `x-aom-frame-src` (value
  becomes `frame-src`) or `x-aom-analytics` (flag; the fixed Google sources are added to `script-src`, `connect-src`,
  `img-src` on a 200/304 without a route CSP). onSend always strips both.
- `docs/BLOG-API.md` "Public and in-app places" (line ~187): one line that the server-rendered blog and release pages may
  carry the analytics tag when a hosting extension turns it on. RSS, sitemap, error and unsubscribe pages never do.
- CHANGELOG: one line under the next release (core: "an extension point for an analytics tag on public pages").

## 8. Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Plain core byte-identical (snapshot) | 3.1 B (render untouched), 4.3 (unchanged default CSP), test 1 |
| Hook null → same | 4.2 returns null → no flag, no tag; test 2 |
| Valid ID: tag + widened CSP on blog index, article, release page, marked landing; no unsafe-* | 4.4, 4.5, 4.3; tests 3, 4 |
| Never on app page, /api, /platform, form, attachment, unmarked landing | 3.2 eligibility by construction, 4.3 status/route-CSP rule; tests 4, 5 |
| Internal header never sent | 4.3 unconditional removal; test 6 |
| Invalid ID → off | 4.2 regex + escape; test 7 |
| Change applies next request | 4.2 called per request, ETag over final body; test 8 |
| Throwing hook → 200 without analytics | 4.2 catch + timeout; test 9 |
| Browser: one page_view; nothing with GPC / DNT | 4.6 script; e2e spec; test 11 as fallback |
| Three docs updated | 7 |

## 9. Out of scope / follow-ups

- The hosting extension card (dashboard field, `publicAnalytics` implementation, `publicAnalyticsPages: ['/', '/pricing',
  ...]`) depends on this card.
- The privacy policy update (owner decision 2026-12-08) is the hosting repository's legal page, not core.
