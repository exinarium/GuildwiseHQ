# GWP-499: zod jitless in the web app, and the assistant's help-article references

## Question

1. The web app's browser bundle builds zod schemas. On the first `z.object`, zod 4 probes for eval with `new Function("")`.
   The server CSP (`script-src 'self'`, no `'unsafe-eval'`) refuses it, and the browser logs a CSP violation on every
   fresh page load. Set zod to jitless before the first schema is built, on the client only.
2. The assistant's always-on security bullet sent visitors to a help article, "Security and safety settings", that
   does not exist. Make every help article the assistant names resolve to a real in-app article, and have a test enforce it.

## Findings

### 1. zod and the CSP

- zod in use: `zod@4.6.7` (`^4.6.6` in `apps/web` and `packages/shared`). No upgrade is needed.
- In 4.6.7, `$ZodObjectJIT`'s init reads `util.allowsEval.value` when the schema is **constructed**
  (`v4/core/schemas.js:1194-1196`). `allowsEval` is a cached probe (`v4/core/util.js:218`) that returns `false` without
  probing when `globalConfig.jitless` is set. The comment there says this exists because strict CSPs report the caught
  `new Function` as a `securitypolicyviolation`. So `z.config({ jitless: true })` before the first `z.object` removes
  the probe completely.
- `globalConfig` lives on `globalThis.__zod_globalConfig`, so every copy of zod in the bundle shares it.
- Behaviour: under the production CSP the probe already fails, so the browser already runs zod's non-JIT path. Jitless
  only skips the probe, and parse results stay exactly the same. (In jsdom tests eval is allowed, and the JIT path gives
  the same results.)
- `apps/server/src/app.ts` `contentSecurityPolicy` builds `script-src 'self'` (plus the GA hosts on the analytics page
  only). Existing tests already assert there is no `'unsafe-eval'`: `apps/server/test/public-analytics.test.ts:103`,
  `apps/server/test/public-forms-publish.test.ts:140`, and the E2E `e2e/tests/public-analytics.spec.ts:55`. Nothing in
  the server changes.
- The desktop renderer already does this: `apps/desktop/src/renderer/zod-config.ts` is imported on line 1 of
  `apps/desktop/src/renderer/main.tsx` and tested in `apps/desktop/test/renderer-csp.test.ts`.

### 2. Does import order survive the production bundle? (checked)

The web build has **two** entries (`vite.config.ts` → `index.html` → `src/main.tsx`, and `form.html` →
`src/public-form/main.tsx`). With two entries, rolldown puts shared modules in a shared chunk, and the entry chunk
imports that chunk statically. A shared chunk runs **before** the entry chunk's own body. If a shared chunk built a
schema at load time, a `z.config()` placed in the main chunk would run too late, even as the first import.

I built the base commit into a scratch directory (`vite build`, no source change). Then I loaded each chunk in Node with
`globalThis.Function` wrapped to count constructions (DOM stubbed):

| Chunk | Contents | `Function` constructions during module evaluation |
|---|---|---|
| `FormRenderer-*.js` (shared; the only static import of `main-*.js`, no imports itself) | zod itself (the probe code), FormRenderer, `@aom/shared/forms` helpers | **0** |
| `form-*.js` (public form entry) | public form page | **0** |
| `main-*.js` (app entry) | the app, all API/query schemas | **many** (zod JIT `compile` of object parsers, from the probe passing in Node) |

So every schema built at load time is in the main chunk. There, the jitless module (first import of `main.tsx`) is
evaluated first, because rolldown orders modules within a chunk by ESM execution order. The public form page builds no
zod schema at load or at runtime: it imports only `PUBLIC_FORM_ID_RE`, types and `validate.ts`, which does not use zod.
So it needs no change. Biome's `organizeImports` treats side-effect imports as separators and leaves a first-line
`import './zod-config.ts';` where it is (`biome check` passes on the desktop entry with the same pattern).

### 3. The assistant reference is already fixed at the base commit

GWP-410's design was built and merged before this card (commit `3d6b188da`, "Point the assistant's security facts at
existing help articles and mark assistant-only topics"):

- `docs/assistant/product-facts.md:79` now names "Account security", "Two-factor login" and "Workstations and the
  installer". All three are front-matter titles in `apps/web/src/help/articles/`, and all three are listed and open in
  the in-app help (`apps/web/src/help/articles.ts` globs `./articles/*.md`).
- `pack-builder.ts` marks assistant-only topics (`ASSISTANT_ONLY_MARK`, `PackTopic.inApp`). The `<help_topics>` header
  says marked lines are not in-app articles. "Security and safety settings" and "Pricing" are marked in
  `pack/index.md`.
- `apps/server/test/assistant-pack.test.ts:48` ("sends visitors only to help articles that exist…") asserts that every
  `"<title>" help article|topic` quoted in the always-on facts is an in-app article title, and that no assistant-only
  title is quoted. On the old line 79 it fails: "Security and safety settings" is not in the in-app set.
- `node --experimental-strip-types --no-warnings apps/server/scripts/build-assistant-pack.ts --check` prints
  `assistant-pack: up to date` at the base commit.
- Every quoted name in `product-facts.md` is either one of the three article titles or a UI label or slogan ("What it
  may do", "Try Guildwise Cloud", …), never a help article. No file in `docs/assistant/topics/` names a help article.
  Across the whole generated pack, the only `"…" help article` references are the three valid ones.

The only gap against this card's test plan: the existing test scans the always-on facts, not the topic chunks ("and in
assistant topics, if they name help articles"). Today none do, so widening the scan passes now and protects future edits.

## Options

| | A: own module in `apps/web` (chosen) | B: share one module (e.g. `@aom/shared/zod-config`) |
|---|---|---|
| Change | 1 new 4-line file, 1 line in `main.tsx`, 1 test | New package export, desktop import changed, desktop test touched |
| Risk | None | Touches the desktop renderer and the shared package's export map for 2 lines of code |
| Card fit | "Follow the same pattern" | Allowed but bigger |

For part 2, no option has to be chosen again: option (a) (reword) is already built. This card only adds the small test
hardening below.

## Design

### Part 1: zod jitless (apps/web)

**New file `apps/web/src/zod-config.ts`** (same as the desktop one, comment adapted):

```ts
import { z } from 'zod';

// zod 4 probes for eval with Function("") on the first z.object; the server CSP (no 'unsafe-eval') refuses it and logs a violation.
z.config({ jitless: true });
```

**`apps/web/src/main.tsx`**: insert `import './zod-config.ts';` as **line 1**, above `@tanstack/react-query`. Nothing
else in the file changes. Do not call `z.config` from a component or from `boot()`.

**New test `apps/web/src/test/zod-config.test.ts`** (modelled on `apps/desktop/test/renderer-csp.test.ts`, using
`__dirname` like the other web tests that read source files):

```ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import '../zod-config.ts';

describe('zod under the server content security policy', () => {
  it('runs zod without code generation', () => {
    expect(z.config().jitless).toBe(true);
  });

  it('loads the zod config before anything else in main.tsx', () => {
    const first = readFileSync(join(__dirname, '..', 'main.tsx'), 'utf8').split(/\r?\n/)[0];
    expect(first).toBe("import './zod-config.ts';");
  });
});
```

It fails if the setting is removed (first case) or if the import moves down (second case). Do not change the public form
entry (`src/public-form/main.tsx`), `apps/desktop`, `packages/shared` or the server CSP.

### Part 2: assistant references (apps/server test only)

No changes to the facts, the topics, the pack builder or the pack, because the fix is already in place. Widen the scan in the
existing test `apps/server/test/assistant-pack.test.ts` ("sends visitors only to help articles that exist…") so a
`"<title>" help article|topic` written in any topic chunk must also name an in-app article:

```ts
const quotedIn = (text: string) => [...text.matchAll(/"([^"]+)" help (?:article|topic)/g)].map((m) => m[1]);
const quoted = quotedIn(facts);
expect(quoted.length).toBeGreaterThan(0);
for (const title of [...quoted, ...quotedIn(Object.values(buildTopicFiles()).join('\n'))])
  expect(inApp).toContain(title);
```

(`buildTopicFiles` is already imported in that file, line 36. If it is not, import it from the pack builder.) Keep the
remaining assertions of the test as they are. Then run `node --experimental-strip-types --no-warnings
apps/server/scripts/build-assistant-pack.ts --check`. It must print `up to date`, with no files under
`apps/server/src/assistant/pack/` changed.

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| No CSP violation or refused-eval error on a fresh load (login page, a signed-in page) | Part 1. Finding 2 shows all load-time schemas are in the main chunk, after the jitless module. **Manual check for the tester** with the production build served by `apps/server`: it needs a browser and cannot run in a build shift. |
| Jitless set before the first schema; first import; a test fails if order is broken or the setting removed | `zod-config.ts` + line 1 of `main.tsx`; `apps/web/src/test/zod-config.test.ts` (2 cases) |
| Server CSP unchanged, no `'unsafe-eval'` | No server change; existing `public-analytics.test.ts:103`, `public-forms-publish.test.ts:140` |
| zod validation unchanged; web suite passes | Jitless only skips the probe; the browser already ran the non-JIT path under the CSP. Run the full web unit suite. |
| Security bullet names an existing article that opens in-app | Already at base (`product-facts.md:79`, three in-app titles); the builder confirms only |
| Every named help article resolves; a test fails CI otherwise | Existing test at `assistant-pack.test.ts:48` plus the widened scan of the topic chunks |
| Pack regenerated, matches `docs/assistant/`, within size limits | No source change, so the pack stays as it is; `--check` prints up to date; the existing size tests (`< 6500` always-on tokens, 45 topics) are unaffected |

## Risks

- **A future shared chunk builds a schema at load time.** Then the main-entry import alone would be too late. Today it
  does not (measured). If it ever does, add the same first-line import to `src/public-form/main.tsx` too, so the module
  moves into the shared chunk. Not needed now; noted for the future.
- **vitest global state.** `z.config` writes `globalThis.__zod_globalConfig`. Each test file is isolated, and jitless
  does not change results anyway, so no other web test is affected.
- **Server tests need Postgres.** `apps/server` vitest uses a global setup that needs the test database on
  `127.0.0.1:5433`. If it is unavailable in the sandbox, report that `assistant-pack.test.ts` could not run, and run
  the `--check` script (plain Node) instead.
- **No E2E spec change.** The manual console check (test plan 4-6) is the tester's.
