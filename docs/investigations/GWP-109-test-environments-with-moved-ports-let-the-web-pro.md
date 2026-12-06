# GWP-109: moved-port test environments, Origin rewrite from a non-reserved variable

## Question

A test environment started from the "Your app" run plan on moved ports (server on `AOM_PORT`, web on `AOM_WEB_PORT`) gets `403 bad_origin` on every logged-in POST through the web dev/preview proxy. The browser sends `Origin: http://localhost:<web port>`, and the server accepts only `AOM_PUBLIC_ORIGIN` (default `http://localhost:5173`) and `AOM_EXTRA_ORIGINS`. Neither those nor the legacy `AOM_API_TARGET` can be set from plan env, because the runner reserves every `AOM_*` name. How do we make the moved environment work without an `AOM_*` variable and without widening the production CSRF rule?

## Findings

1. **Proxy today** (`apps/web/src/proxy-target.ts`). `resolveProxyTarget(env)` returns `{ target }` for `API_PROXY_TARGET` (no Origin rewrite, by the GWP-71 design) and `{ target, headers: { Origin: target } }` only for the legacy `AOM_API_TARGET`. The default target is `DEFAULT_API_PROXY_TARGET = 'http://127.0.0.1:4600'`.
2. **Vite config** (`apps/web/vite.config.ts`). The config calls `resolveProxyTarget({ ...loadEnv(mode, webRoot, ['API_PROXY_TARGET']), AOM_API_TARGET: process.env.AOM_API_TARGET })`. `loadEnv` with an explicit prefix list returns only keys that start with one of the prefixes, from the `.env*` files and from `process.env` (the shell wins). `API_PROXY_REWRITE_ORIGIN` does not start with `API_PROXY_TARGET`, so **it is dropped unless it is added to the list.** `headers` is spread into `/api` and `/ws` only (both `ws: true`). `/blog`, `/sitemap.xml`, `/robots.txt` and `/videos` are GET routes with no headers, which is fine.
3. **Headers also cover the WebSocket upgrade and preview.** In the installed Vite 8.3.7, the bundled proxy's `setupOutgoing` (`vite/dist/node/chunks/node.js:18876-18897`) merges `options.headers` over the request headers for both HTTP and WS. `resolvePreviewOptions` still sets `proxy: preview?.proxy ?? server.proxy` (line 35673), so `vite preview` uses the same proxy. The harness's `AOM_API_TARGET` path has used exactly this `{ Origin }` header for a long time, so the mechanism is proven.
4. **Server check** (`apps/server/src/auth/origin-check.ts`). `originAllowed(config, origin)` is an exact match on `config.publicOrigin` or `config.extraOrigins`. `checkOrigin` calls it after the exempt prefixes and the GWP-132 public-forms branch. `checkWsOrigin` is `originAllowed`, called from `BrowserGateway.authenticate` (`apps/server/src/browser-gateway/gateway.ts:130`). One change in `originAllowed` covers HTTP and WS. The public-forms branch runs before `originAllowed` and is not touched.
5. **Dev switch and port** (`apps/server/src/config.ts`). `config.production = NODE_ENV === 'production'` is the existing switch. `loadConfig` also requires `AOM_SECRET_KEY` and caps the step-up and idle windows when `NODE_ENV === 'production'`, so it is the same switch that guards the other production rules. `config.port = AOM_PORT` (default 4600, min 0). The test helper builds config from `{ ...process.env, ...opts.env }` (vitest sets `NODE_ENV=test`, so `production` is false), and `createTestApp({ listen: true })` always binds port 0 whatever `config.port` says (`apps/server/test/helpers/app.ts:100`).
6. **No existing own-origin path.** Nothing in the server accepts its own address today, so there is nothing to reuse.
7. **The server step runs in dev mode.** `pnpm --filter @aom/server dev` is `tsx watch src/main.ts` with no `NODE_ENV`, so `config.production` is false in a test environment started that way. A plan that runs the built server with `NODE_ENV=production` will not get the new rule, by design. The docs say so.
8. **Names allowed by the runner.** `API_PROXY_TARGET` and `API_PROXY_REWRITE_ORIGIN` match neither `RESERVED` nor `SECRETISH` in `apps/runner/src/toolchain/registry.ts`. The value `http://127.0.0.1:${server.port}` does not match `SECRET_VALUE`, because that needs `user:pass@`. Plan templates support `${<service>.port}` (`apps/runner/src/runs/text.ts:55`).
9. **Cookies are not port-scoped.** The session cookie `aom_sid` (`apps/server/src/routes/auth.ts:63`) is set per host name, and browsers share cookies across ports. In one browser profile, the default environment on `localhost:5173` and a moved one on `localhost:21151` overwrite each other's `aom_sid`. A server that sees an unknown token clears it (`apps/server/src/app.ts:806-808`). This is not caused by this card, but it would make AC 7 ("the default environment keeps working") look broken if both copies are tested in the same browser window. Because the proxy now rewrites Origin, the browser's host name no longer matters to the server. The docs should tell users to open the second copy in a private window or another browser profile.
10. **Other Origin readers.** Passkey verification uses `passkeyRp(ctx)`, which is derived from the public origin, so passkeys in a moved environment already fail with or without this card (known limitation; password login works). Public-form file uploads use `pageOriginOf(req)` for the storage provider's CORS answer. With the rewrite that becomes the API origin, which only matters for an external storage provider in a moved test environment. Both are out of scope; they are noted under Risks.
11. **Prior design (GWP-71).** GWP-71 deliberately made `API_PROXY_TARGET` leave Origin alone and told run plans to set the server's `AOM_PUBLIC_ORIGIN` to the web URL. A plan can no longer do that (`AOM_*` reserved; ledger b8195dbb shows a plan's `AOM_EXTRA_ORIGINS` being dropped). Its trap still holds: **a rewrite alone gives 403**, because the rewritten Origin (`http://127.0.0.1:<server port>`) is not the public origin. Both halves are needed.

## Options

| | A. Opt-in rewrite on the web + dev-only own origin on the server (recommended) | B. Non-AOM server variable for extra origins (e.g. `EXTRA_ORIGINS=http://localhost:${web.port}`) | C. Server accepts any `http://localhost:*` in dev |
|---|---|---|---|
| Works from plan env | yes | yes | yes |
| Production CSRF unchanged | yes: gated on `config.production` | needs its own production guard; a second, non-namespaced name for a security list | yes, but dev gets much wider |
| Breadth of what dev accepts | 2 exact origins (the server's own address, which only the server's own pages or the proxy can send) | whatever the plan lists | every local web page on any port, including unrelated local dev servers |
| Matches card requirements | yes, as written | no | no |
| Size | ~10 lines web, ~6 lines server | similar, plus config parsing | small |

**Recommendation: A.** Only the server's own pages (or a proxy that rewrites Origin) can make a browser send `Origin: http://127.0.0.1:<server port>`. In production the server serves the web app from its public origin anyway, so dev mode accepts nothing that production does not already trust.

## Design

### 1. `apps/web/src/proxy-target.ts`

Add the flag. The `AOM_API_TARGET` branch stays byte-for-byte the same, and `API_PROXY_TARGET` still wins over it.

```ts
/**
 * API_PROXY_TARGET sets the proxy target. API_PROXY_REWRITE_ORIGIN=true (case-insensitive; anything else is off) also sends
 * Origin: <target>, for a test environment whose server accepts its own address in dev (moved ports, no AOM_* in plan env).
 * The legacy AOM_API_TARGET (screenshot harness) always rewrites Origin. None of these reach client code.
 */
export const resolveProxyTarget = (env: Record<string, string | undefined>): ProxyTarget => {
  const rewrite = env.API_PROXY_REWRITE_ORIGIN?.trim().toLowerCase() === 'true';
  const withOrigin = (target: string): ProxyTarget => ({ target, headers: { Origin: target } });
  const primary = env.API_PROXY_TARGET?.trim();
  if (primary) {
    const target = toOrigin('API_PROXY_TARGET', primary);
    return rewrite ? withOrigin(target) : { target };
  }
  const legacy = env.AOM_API_TARGET?.trim();
  if (legacy) return withOrigin(toOrigin('AOM_API_TARGET', legacy));
  return rewrite ? withOrigin(DEFAULT_API_PROXY_TARGET) : { target: DEFAULT_API_PROXY_TARGET };
};
```

- `toOrigin` already normalises the value (`http://127.0.0.1:21150/` becomes `http://127.0.0.1:21150`), so the header is exactly the origin the server compares against.
- An unknown value (`yes`, `1`, `false`) means off, with no error, as the requirements say. Do not throw; a typo must not stop the dev server.
- Keep `ProxyTarget = { target: string; headers?: { Origin: string } }` as it is.

### 2. `apps/web/vite.config.ts`

```ts
const { target, headers } = resolveProxyTarget({
  ...loadEnv(mode, webRoot, ['API_PROXY_TARGET', 'API_PROXY_REWRITE_ORIGIN']),
  AOM_API_TARGET: process.env.AOM_API_TARGET,
});
```

- Adding the name to the prefix list is enough: `loadEnv` copies matching `process.env` keys over the file values, so a plan's env reaches it. Do not use a broad prefix like `API_` (it would pull unrelated keys), do not add `define`, and do not change `envPrefix` (it stays `VITE_`).
- Update the comment above the call to name the new variable. The proxy entries stay as they are; `/api` and `/ws` already spread `headers`.
- `src/proxy-target.ts` is imported by `vite.config.ts` only. Check that no client module imports it (`grep -rn proxy-target apps/web/src` should list only the test).

### 3. `apps/server/src/auth/origin-check.ts`

```ts
/**
 * Development only: the server's own address. The web dev/preview proxy sends it as Origin when API_PROXY_REWRITE_ORIGIN=true
 * (a test environment on moved ports, whose AOM_PUBLIC_ORIGIN still names the default web port). Never in production.
 */
const devOwnOrigins = (config: Config): string[] =>
  config.production || !config.port ? [] : [`http://127.0.0.1:${config.port}`, `http://localhost:${config.port}`];

/** The origins the web app may call from: the public origin, the optional `AOM_EXTRA_ORIGINS`, and in development the server's own address; compared exactly. */
export function originAllowed(config: Config, origin: string | undefined): boolean {
  if (origin === undefined || origin === '*' || origin === 'null') return false;
  return (
    origin === config.publicOrigin ||
    (config.extraOrigins ?? []).includes(origin) ||
    devOwnOrigins(config).includes(origin)
  );
}
```

- **Gate:** `config.production` is the only switch. There is no env variable that turns the rule on, so a production start (`NODE_ENV=production`) can never accept it. That covers a production build too: the server is one artefact, and its mode comes from `NODE_ENV`.
- **Port:** use `config.port`, which is the value of `AOM_PORT`. With `AOM_PORT=0` (an ephemeral port) the rule is off. Nobody can point `API_PROXY_TARGET` at a port that is unknown before start, the plan always passes a real port, and reading the bound address would mean threading the Fastify server into every `originAllowed` caller (`app.ts`, `gateway.ts`) for a case that never occurs. This **replaces the "if 0, the port actually bound" line of the earlier brief**; the brief is updated.
- `checkOrigin` and `checkWsOrigin` need no change. The exempt prefixes and the GWP-132 public-forms branch stay before the call, exactly as now.
- The `Config` type needs no new field.

### 4. Tests (unit only)

**Web, `apps/web/src/test/proxy-target.test.ts`** (extend; do not change the existing cases):

| Case | Expect |
|---|---|
| `API_PROXY_TARGET=http://127.0.0.1:21150`, `API_PROXY_REWRITE_ORIGIN=true` (also `TRUE`, ` True `) | `{ target: 'http://127.0.0.1:21150', headers: { Origin: 'http://127.0.0.1:21150' } }` |
| same target, flag unset / `false` / `1` / `yes` / `''` | `{ target: 'http://127.0.0.1:21150' }` with no `headers` key |
| flag `true`, no `API_PROXY_TARGET` | `{ target: DEFAULT_API_PROXY_TARGET, headers: { Origin: DEFAULT_API_PROXY_TARGET } }` |
| flag `true`, target with trailing slash | header without the slash |
| flag `true` with `API_PROXY_TARGET` and `AOM_API_TARGET` both set | target and Origin from `API_PROXY_TARGET` |
| flag `false` with `AOM_API_TARGET` | legacy rewrite unchanged |

**Server, new `apps/server/test/dev-own-origin.test.ts`** (sibling of `extra-origins.test.ts`, same style):

- Dev config: `loadConfig({ ...process.env, AOM_PORT: '21150', AOM_PUBLIC_ORIGIN: 'http://localhost:5173', AOM_EXTRA_ORIGINS: undefined, NODE_ENV: 'development' })`.
  - `checkOrigin` on a POST `/api/auth/login` passes for `http://127.0.0.1:21150` and `http://localhost:21150`.
  - It throws `/Origin/` for `http://127.0.0.1:21151`, `http://localhost:21151`, `http://evil.example:21150`, `http://[::1]:21150`, `https://127.0.0.1:21150`, `http://127.0.0.1:21150/` and `http://127.0.0.1` (no port).
  - `checkWsOrigin`: true for both own origins, false for the other port and host.
  - With `AOM_PORT: '0'`, neither `http://127.0.0.1:0` nor `http://localhost:0` passes.
- Production config: the same env with `NODE_ENV: 'production'` and `AOM_SECRET_KEY: 'x'.repeat(48)` (loadConfig requires it), plus `AOM_STEP_UP_WINDOW_SEC: undefined, AOM_SUPER_ADMIN_IDLE_SEC: undefined, AOM_TWO_FACTOR_KEY: undefined` so the test env's larger values do not trip the production caps. `checkOrigin` throws for both own origins, and `checkWsOrigin` is false for both. The public origin and an `AOM_EXTRA_ORIGINS` entry still pass, so production behaves exactly as before. If `loadConfig` in production mode needs more than the secret key in the test env, fall back to `{ ...devCfg, production: true }`, but prefer the real loader.
- Through the app: `createTestApp({ env: { AOM_PORT: '21150' } })`, then inject a login POST with `origin: 'http://127.0.0.1:21150'` (200) and with `origin: 'http://127.0.0.1:21151'` (403). The `inject` call does not bind the port, so a fixed number is safe. Vitest runs with `NODE_ENV=test`, which is dev mode.
- `extra-origins.test.ts` and `public-forms-origin.test.ts` must pass unchanged. Their configs use `AOM_PUBLIC_ORIGIN=https://aom.example.com` and the default port 4600, and none of their refused origins is `http://{127.0.0.1,localhost}:4600`, so nothing in them flips.
- Other suites: in tests the server now also accepts `http://localhost:4600` and `http://127.0.0.1:4600`. A grep found no test that expects those to be refused (`relay-config.test.ts:51` uses `localhost:4600` as a public origin, which was already accepted).

**Build check (AC 2):** `pnpm --filter @aom/web build`, then `grep -rn API_PROXY_REWRITE_ORIGIN apps/web/dist` must print nothing. Report the result in the handoff.

### 5. Docs

**`apps/web/src/components/environments/YourAppCard.tsx`**: add a second `Disclosure` under the run-steps card, before "Notes for DevOps". Give it its own test id so existing E2E selectors (`your-app`, `your-app-chip`, `run-technical`) are unaffected:

```tsx
<Disclosure summary="Running two copies side by side" className="border-t border-line pt-3" data-testid="your-app-side-by-side">
  <p className="text-sm text-muted">
    To run a test copy next to the one already on ports 4600 and 5173, give the server part the port variable{' '}
    <code>AOM_PORT</code> and the website part the port variable <code>AOM_WEB_PORT</code>. On the website part, set{' '}
    <code>API_PROXY_TARGET=http://127.0.0.1:${'{'}server.port{'}'}</code> and <code>API_PROXY_REWRITE_ORIGIN=true</code>. ...
  </p>
</Disclosure>
```

Use the class names of the surrounding help text. The literal `${server.port}` needs escaping in JSX, for example as the string `'${server.port}'` inside `{}`. The text says, in plain words:

- Why: names starting with `AOM_` are kept for the workstation and cannot be set in a step's settings, and an env file cannot hold the port of each copy.
- That it only works while the server runs in development mode (the usual "start the server" step), never on a production server.
- The cookie tip: open the second copy in a private window or another browser profile, because the copies share sign-in cookies on `localhost`.

**`docs/USER-GUIDE.md`**: add a paragraph in the run-a-branch / Your app section (after the **Notes for DevOps (technical details)** paragraph near line 1438, which already explains ports as `name:default:ENV_VAR`). Add a one-line pointer to it after **Testing without an environment** (line 1004). Suggested text:

> **Two copies side by side (moved ports).** A test copy can run next to the copy already on ports 4600 and 5173. In the services, give the server the port `server:4600:AOM_PORT` and the website the port `web:5173:AOM_WEB_PORT`; the workstation picks free ports for the second copy. On the website's settings add `API_PROXY_TARGET=http://127.0.0.1:${server.port}` (the website sends the app's requests to that copy's server) and `API_PROXY_REWRITE_ORIGIN=true` (it presents them as coming from the server's own address, which a server in development mode accepts). You cannot set `AOM_PUBLIC_ORIGIN` or `AOM_EXTRA_ORIGINS` instead, because names starting with `AOM_` are reserved for the workstation, and an env file cannot hold each copy's port. This works only while the server runs in development mode; a production server accepts only its public address. Sign-in cookies are shared by every port of `localhost`, so open the second copy in a private window or another browser profile.

**Also update (one line each, so the env tables stay true):**
- `docs/ARCHITECTURE.md` section 22: a row `API_PROXY_REWRITE_ORIGIN | unset (off) | true (case-insensitive) also sets Origin to the target; for test environments on moved ports; not in the bundle`.
- `docs/ARCHITECTURE.md` section 18, CSRF bullet: "in development (not `NODE_ENV=production`) the server's own `http://127.0.0.1:<AOM_PORT>` / `http://localhost:<AOM_PORT>` is accepted too, for the dev proxy's Origin rewrite".
- `apps/web/.env.example`: a commented `# API_PROXY_REWRITE_ORIGIN=true` line under `API_PROXY_TARGET`.
- `CONTRIBUTING.md:39`: one sentence on the flag.

Tick Docs needed on the card.

### Files

| File | Change |
|---|---|
| `apps/web/src/proxy-target.ts` | flag, `withOrigin`, doc comment |
| `apps/web/vite.config.ts` | add the name to the `loadEnv` list; comment |
| `apps/server/src/auth/origin-check.ts` | `devOwnOrigins`, `originAllowed` |
| `apps/web/src/test/proxy-target.test.ts` | new cases |
| `apps/server/test/dev-own-origin.test.ts` | new |
| `apps/web/src/components/environments/YourAppCard.tsx` | help disclosure |
| `docs/USER-GUIDE.md`, `docs/ARCHITECTURE.md`, `CONTRIBUTING.md`, `apps/web/.env.example` | docs |

Not touched: `apps/runner/**` (the reservation stays), `apps/server/src/config.ts` (no new field), `app.ts`, `gateway.ts`, e2e specs, Guildwise-Cloud.

## Risks

- **Rewrite without the server rule, or the reverse:** either half alone still gives 403. The server test through `createTestApp` plus the manual check cover the pair.
- **Accidentally widening production:** the only gate is `config.production`. The production test case (loaded through `loadConfig` with `NODE_ENV=production`) guards it. Do not add an env override.
- **Plan runs the server with `NODE_ENV=production`:** the rule does not apply and the copy still gets 403. This is documented and intended.
- **Cookie sharing on localhost (finding 9):** testers must use a separate profile or private window for the second copy, or the default copy appears signed out. This is not a regression.
- **Passkeys and external-storage form uploads** in a moved copy (finding 10) remain limited. Not in scope; mention it only if a tester hits it.
- **`AOM_PORT=0`:** the rule is off by design (see 3).

## Acceptance criteria mapping

| AC | Design |
|---|---|
| proxy-target tests: on rewrites to `http://127.0.0.1:21150`; unset/false/other off; default target origin when no `API_PROXY_TARGET`; `AOM_API_TARGET` unchanged | §1 and the web test table |
| Bundle contains no `API_PROXY_REWRITE_ORIGIN` | read only in the Node-side config via `loadEnv` (no `VITE_`, no `define`); build plus grep in the handoff |
| Dev: own origin on port P accepted for a logged-in POST, other port or host 403 | §3 `devOwnOrigins`; `dev-own-origin.test.ts` unit and through-app cases |
| Production: own origin 403; public and extra origins unchanged; existing tests pass | `config.production` gate; production cases; existing suites unchanged |
| `checkWsOrigin` follows the same rule, tests both ways | it calls `originAllowed`; ws cases in dev and production |
| USER-GUIDE and Your app page describe the recipe | §5 |
| Prod workstation: moved copy saves with 200 while the default runs | tester's manual check: plan with `server:4600:AOM_PORT`, `web:5173:AOM_WEB_PORT`, web env `API_PROXY_TARGET=http://127.0.0.1:${server.port}`, `API_PROXY_REWRITE_ORIGIN=true`; log in on the moved web port in a private window; save gives 200; a live view connects (WS); the default copy (normal window) still saves |
