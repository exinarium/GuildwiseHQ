# GWP-778: HSTS on a local https origin blocks plain http on localhost

## Question

When Guildwise runs at an https public address on this computer (for example `https://localhost:4443`), the server sends
`Strict-Transport-Security: max-age=31536000; includeSubDomains`. Browsers apply HSTS to the host name on every port, so
after one visit every plain http page on `localhost` (other apps, the runner's local pages such as the passkey approval
page at `http://localhost:...`) is forced to https and breaks. What should the server and the core Caddyfile send instead,
and how is it tested?

## Findings

### Server (apps/server/src/app.ts)

- The only place the server sets HSTS is the `onSend` hook, `apps/server/src/app.ts:655-657`:

  ```ts
  // HSTS only where the public origin is https (a plain-http dev server must not pin browsers to https).
  if (config.secureCookies)
    reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
  ```

- `config.secureCookies` is `publicOrigin.startsWith('https://')` (`apps/server/src/config.ts:812`). `publicOrigin` is
  `AOM_PUBLIC_ORIGIN` with trailing slashes removed (`config.ts:695`); it is a plain `z.string()`, **not validated as a
  URL**, so `new URL(publicOrigin)` can throw and must be guarded.
- `secureCookies` also drives secure cookies (`routes/auth.ts:67`), `upgrade-insecure-requests` in the CSP
  (`app.ts:383`, `public-forms/routes.ts:163/635`) and a scheme in `public-forms/routes.ts:470`. None of those is in scope:
  they only affect requests to the Guildwise origin itself, never other ports. Leave them alone.
- The `onSend` hook runs on every Fastify reply, so the set of responses carrying the header does not change when only the
  value changes.
- Existing test: `apps/server/test/serve-web.test.ts:81-93` (`describe('HSTS (review M8)')`) checks that an https origin
  gets `max-age=31536000` and line 76 that the default http origin gets none. There is no test for local hosts.

### Reusable helper

`isLoopbackHost(host)` in `packages/shared/src/models/private-endpoints.ts:156`, exported through
`packages/shared/src/models/index.ts` and therefore from `@aom/shared` (the package name the server imports, see
`app.ts:6-11`). It:

- lower-cases, strips `[`/`]` and one trailing dot;
- for an IP literal returns `classifyIp(h) === 'loopback'`: 127.0.0.0/8, `::1`, and IPv4-mapped/compatible forms of
  127/8 (`::ffff:7f00:1`); tunnel forms (6to4, NAT64, Teredo) of 127/8 are classified `private`, not loopback;
- otherwise returns `h === 'localhost' || h.endsWith('.localhost')`.

Checked against the card's cases: true for `localhost`, `LOCALHOST`, `localhost.`, `gw.localhost`, `a.b.localhost`,
`127.0.0.1`, `127.1.2.3`, `::1`, `[::1]`; false for `localhost.example.com`, `notlocalhost`, `mylocalhost.com`,
`127.0.0.1.example.com`, `128.0.0.1`, `10.0.0.1`, `guildwise.example.com`. It is pure and exact (no substring match).
It fits as is; nothing in `packages/shared` changes, so its callers (`local-endpoints.ts`, `baseUrlEndpointProblem`,
`orgCredentialEndpointProblem`) are untouched.

Decision on `::ffff:7f00:1` (the planning note asked): accept it. It is the IPv4-mapped form of 127.0.0.1, i.e. this
machine, and an origin spelled that way is still local; sending `max-age=0` there can only clear a rule, never weaken
HSTS for a real site.

Note: `new URL()` already normalises the host (lower case, `[::1]` keeps its brackets, `0x7f.1` and `2130706433` become
`127.0.0.1`), so `isLoopbackHost(new URL(publicOrigin).hostname)` covers every spelling.

### Core Caddyfile (deploy/Caddyfile)

```
@public not host localhost 127.0.0.1 ::1
header @public Strict-Transport-Security "max-age=31536000; includeSubDomains"
```

- The `host` matcher is exact per name (a `*` matches exactly one label, the port is stripped). So for
  `AOM_DOMAIN=localhost`, `127.0.0.1` or `::1` Caddy adds nothing and does not delete anything: the app's `max-age=0`
  passes through. Criterion 5 already holds for those.
- **Gap**: for `AOM_DOMAIN=gw.localhost`, `a.b.localhost` or `127.1.2.3`, `@public` matches. `header` without `defer`
  sets the value on the response before `reverse_proxy` runs; the proxy then adds the upstream's header, so the browser
  gets two `Strict-Transport-Security` headers with Caddy's one-year value first. RFC 6797 section 8.1 says a UA processes
  only the first one, so Caddy's one-year rule wins and the app's `max-age=0` is lost. This must be closed.
- The proxy image is a trimmed Caddy 2.11.9 build (`media/caddy/proxy/main.go`); it registers the whole `caddyhttp`
  package, which contains the `host`, `header_regexp`, `not` and `expression` matchers, so no new module is needed.
- `header_regexp Host <re>` matches against the raw `r.Host`, **including the port** (Caddy `getHeaderFieldVals`
  special-cases `Host`), so the regex must allow an optional `:port`.
- `apps/server/test/deploy-proxy-config.test.ts` reads the Caddyfile as text. Its `block()`/`blockAfter()` helpers count
  `{` and `}`, so a regex in the Caddyfile **must not contain braces** (no `{1,3}` quantifiers). The test at line 269 asserts
  the one-year HSTS string is present; that line stays.

### Docs mentioning the behaviour

- `docs/SELF-HOSTING.md:271`: "The bundled Caddy configuration sends HSTS for every host except `localhost`."
- `docs/ARCHITECTURE.md:2191`: "... `Strict-Transport-Security` when `AOM_PUBLIC_ORIGIN` is https (Caddy adds it for
  real domains too)."

## Options

### Server value

| Option | Pros | Cons |
| --- | --- | --- |
| A. Send no header for a local origin | Smallest change | A browser that already holds the one-year rule keeps it until it expires (a year); acceptance criterion 1 and the manual check fail |
| **B. Send `max-age=0` for a local origin** | RFC 6797 section 6.1.1: max-age=0 makes the UA delete the known-HSTS entry; fixes already-affected browsers with one visit | None found |
| C. Short max-age (e.g. 300) | Some protection on localhost | Still breaks every other port while active; card forbids non-zero |

Chosen: B, without `includeSubDomains` (the card asks for exactly `max-age=0`; a UA deletes the entry for the host
regardless of the directive).

### Where the local test lives

| Option | Pros | Cons |
| --- | --- | --- |
| **Reuse `isLoopbackHost` from `@aom/shared`** | Already exact, tested (`packages/shared/test/private-endpoints-ip.test.ts`), handles brackets, trailing dot, 127/8 | Also accepts `::ffff:7f00:1` (harmless, see above) |
| New helper in apps/server | Self-contained | Duplicates parsing logic that already exists and is tested |

Chosen: reuse, wrapped in a small pure, exported function in `app.ts` that takes the public origin and returns the
header value. That function is the unit-testable seam the card asks for.

### Caddyfile

| Option | Pros | Cons |
| --- | --- | --- |
| Leave as is | No change | Overrides the app for `*.localhost` and other 127/8 addresses (criterion 5 fails for those) |
| `header @public ?Strict-Transport-Security ...` (set only if absent) | App's value always wins | Changes non-local behaviour (drops today's duplicate header); for a localhost-like `AOM_DOMAIN` with an http `AOM_PUBLIC_ORIGIN` Caddy would still add one year |
| `host ... *.localhost *.*.localhost` | Simple | Fixed depth only; 127/8 cannot be expressed with `host` |
| **Keep the `host` line, add a `not header_regexp Host` for `*.localhost` (any depth) and 127/8** | Exact, any depth, non-local line untouched | One regex to keep correct (tested in the text test) |

Chosen: the last one.

## Design

### 1. `apps/server/src/app.ts`

Add `isLoopbackHost` to the existing `@aom/shared` import. Add, next to `contentSecurityPolicy` (exported functions
live at the top of the file, around lines 250-390), a pure exported function:

```ts
/** The HSTS value for a public origin, or undefined for none. A plain-http origin gets none (a dev server must not pin
 * browsers to https). This machine (localhost, *.localhost, 127/8, ::1) gets max-age=0: HSTS covers every port of the
 * host, so a one-year rule would force every other local http page (other apps, the runner's local pages) to https;
 * max-age=0 also clears a rule a browser stored earlier. Every other https origin keeps the one-year rule. Pure. */
export function strictTransportSecurity(publicOrigin: string): string | undefined {
  if (!publicOrigin.startsWith('https://')) return undefined;
  let host: string;
  try {
    host = new URL(publicOrigin).hostname;
  } catch {
    return 'max-age=31536000; includeSubDomains'; // unparsable: keep the strict default, never weaken
  }
  return isLoopbackHost(host) ? 'max-age=0' : 'max-age=31536000; includeSubDomains';
}
```

Notes for the builder:

- Keep the `https://` test identical to `config.ts:812` (`startsWith('https://')`), so "is HSTS sent at all" cannot drift
  from `secureCookies`. Alternatively take `config.secureCookies` as a second parameter; either is fine, but the plain-http
  decision must stay exactly what it is today.
- Compute it **once at boot**, beside `csp`/`cspAnalytics` (around `app.ts:632`):
  `const hsts = strictTransportSecurity(config.publicOrigin);`
  and in the hook replace lines 655-657 with:

  ```ts
  // HSTS only where the public origin is https (a plain-http dev server must not pin browsers to https); max-age=0 on
  // this machine, where a rule would pin every other localhost port too (strictTransportSecurity).
  if (hsts) reply.header('strict-transport-security', hsts);
  ```
- `createApp`'s `config` type at this point already has `publicOrigin` (the full `Config`); check the type `config` has in
  `createApp` before using it.
- Optionally hoist the one-year string to a module constant (`HSTS_ONE_YEAR`) so tests can import the exact value; the
  test must still assert the literal `'max-age=31536000; includeSubDomains'` once (byte-for-byte criterion).

### 2. Tests (apps/server/test)

a. New pure unit test, e.g. `apps/server/test/hsts.test.ts` (no database needed; import from `../src/app.ts` as
   `redact-url.test.ts` and `public-analytics.test.ts` do):

- `strictTransportSecurity` returns `'max-age=0'` for `https://localhost:4443`, `https://localhost`,
  `https://LOCALHOST:4443`, `https://localhost.:4443`, `https://gw.localhost`, `https://a.b.localhost`,
  `https://127.0.0.1:4443`, `https://127.1.2.3`, `https://[::1]:4443`.
- returns exactly `'max-age=31536000; includeSubDomains'` for `https://guildwise.example.com`,
  `https://localhost.example.com`, `https://notlocalhost.com`, `https://mylocalhost.com`,
  `https://127.0.0.1.example.com`, `https://128.0.0.1`, `https://10.0.0.1`.
- returns `undefined` for `http://localhost:8026`, `http://guildwise.example.com`, `http://127.0.0.1:4600`.
- returns the one-year value for an unparsable `https://` string (e.g. `'https://'`) - the "never weaken" fallback.
- The local-host function's own positive/negative cases from the card's test plan (item 1), run against
  `isLoopbackHost` directly: true for `localhost`, `LOCALHOST`, `localhost.`, `gw.localhost`, `a.b.localhost`,
  `127.0.0.1`, `127.1.2.3`, `::1`, `[::1]`; false for `localhost.example.com`, `notlocalhost`, `mylocalhost.com`,
  `127.0.0.1.example.com`, `128.0.0.1`, `10.0.0.1`, `guildwise.example.com`. (Some are already in
  `packages/shared/test/private-endpoints-ip.test.ts`; repeating them here pins the behaviour the HSTS code relies on.)

b. App-level tests: extend `describe('HSTS (review M8)')` in `apps/server/test/serve-web.test.ts` (uses
   `createTestApp({ env: { AOM_PUBLIC_ORIGIN } })`, needs the test database like the rest of that file):

- `https://localhost:4443`: `GET /api/health` and a normal page (`GET /`, as the file's other tests do) both carry
  exactly `strict-transport-security: max-age=0` (`toBe`, not `toMatch`).
- Same for `https://gw.localhost`, `https://127.0.0.1:4443`, `https://[::1]:4443` (a loop; one app per origin, close
  each in `finally`).
- `https://guildwise.example.com` (and `https://localhost.example.com`): header `toBe('max-age=31536000; includeSubDomains')`
  on both responses. Tighten the existing `toMatch(/max-age=31536000/)` to `toBe(...)`.
- `http://localhost:8026` and `http://guildwise.example.com`: header `toBeUndefined()`.

  Check `loadConfig` accepts each origin (some config derives values from the origin, e.g. `copyDomainOf`,
  `AOM_EXTRA_ORIGINS`); `[::1]` is the one most likely to surprise. If one fails to boot for a reason unrelated to HSTS,
  keep that case in the pure test only and say so in the handoff.

c. `apps/server/test/deploy-proxy-config.test.ts`: add a test for the new matcher (see 3): the `@public` block contains
   both `not host localhost 127.0.0.1 ::1` and the `not header_regexp Host ...` line; extract the regex from the text,
   strip the leading `(?i)` and compile it with the `i` flag in JS, then assert it matches `localhost`, `localhost:443`,
   `LOCALHOST`, `gw.localhost`, `gw.localhost:4443`, `a.b.localhost`, `localhost.`, `127.0.0.1`, `127.1.2.3:4443` and does
   not match `localhost.example.com`, `notlocalhost`, `notlocalhost.com`, `127.0.0.1.example.com`, `128.0.0.1`,
   `guildwise.example.com`, `example.com:443`. The existing assertion that the one-year header line is present stays.

### 3. `deploy/Caddyfile`

Replace line 49 with a block matcher (the `header @public ...` line 50 stays byte-for-byte):

```
	# HSTS only for a real domain: on this machine (localhost, *.localhost, 127/8, ::1) a rule would pin browsers to https
	# for every other service on localhost. The app sends max-age=0 there to clear an old rule; Caddy must not cover it.
	# (The app sends HSTS itself when AOM_PUBLIC_ORIGIN is https.) header_regexp Host sees the port too.
	@public {
		not host localhost 127.0.0.1 ::1
		not header_regexp Host (?i)^(localhost|[^:]+[.]localhost|127[.][0-9]+[.][0-9]+[.][0-9]+)[.]?(:[0-9]+)?$
	}
	header @public Strict-Transport-Security "max-age=31536000; includeSubDomains"
```

- Two `not` lines in one named matcher are ANDed: `@public` = neither local form.
- `[.]` and `[0-9]` instead of `\.`/`\d`: no backslash escaping questions in the Caddyfile token, and **no braces**
  (the test's block parser counts braces).
- Look-alikes do not match: `localhost.example.com` (anything after `localhost` other than `.`/`:port` fails),
  `notlocalhost` (needs a `.` before `localhost`), `127.0.0.1.example.com` (`$` after optional dot and port).
- Non-local behaviour is unchanged: for a real domain both `not` lines are true, as the single `not host` was.
- Validate: the proxy image's `caddy validate` (`scripts/check-proxy-image.sh`, which needs Docker) or, where Docker is
  not available in the builder's sandbox, run `caddy adapt --config deploy/Caddyfile --adapter caddyfile` with any Caddy
  2.11 binary if one is available, and otherwise say in the handoff that validation is left for the tester/devbox
  (previous Caddyfile cards GWP-354/GWP-515 had it run on devbox). Do not install Caddy.

### 4. Docs

- `docs/SELF-HOSTING.md:271`: "The bundled Caddy configuration sends HSTS for every host except this machine
  (`localhost`, `*.localhost`, 127.x.x.x, `::1`). The app itself sends HSTS when `AOM_PUBLIC_ORIGIN` is https, with
  `max-age=0` on those local hosts, so one visit clears a rule an older version stored and plain http pages on other
  localhost ports keep working."
- `docs/ARCHITECTURE.md:2191`: change "`Strict-Transport-Security` when `AOM_PUBLIC_ORIGIN` is https" to say one year with
  `includeSubDomains`, and `max-age=0` when its host is local (localhost, `*.localhost`, 127/8, `::1`).
- `CHANGELOG.md` `[Unreleased]` → `### Fixed` (add the heading if missing): a Guildwise at an https address on this
  computer no longer forces plain http pages on other localhost ports to https; it sends `max-age=0` so a browser forgets
  the old rule. Mention the Caddyfile matcher for `*.localhost` and 127.x addresses.

### Out of scope / untouched

- Installer templates (cards 196-200), Guildwise-Cloud's own proxy config, `packages/shared` (reused as is), the other
  `secureCookies` uses, the runner's local pages.

## Risks

- **Weakening HSTS for a real site by a mistaken local match**: mitigated by exact matching (`isLoopbackHost`, regex
  anchored) and negative tests for look-alikes; unparsable origin falls back to the one-year value.
- **`[::1]` origin config**: other config derived from the origin may not like an IPv6 literal; covered by the pure test
  regardless (see 2b).
- **Caddyfile syntax**: one new regex token; braces avoided; validation might need devbox Docker.
- **Duplicate header for non-local domains** (Caddy + app) exists today and is left as is (identical values; criterion
  asks for unchanged behaviour).
- A browser's preloaded/other-port rule set by a different app on localhost is not something this change can clear;
  only the rule for the host Guildwise serves is cleared (that is the host the bug is about).

## Acceptance criteria → design

| # | Criterion | Where |
| --- | --- | --- |
| 1 | `https://localhost:4443` → exactly `max-age=0` | `strictTransportSecurity` + hook; tests 2a, 2b |
| 2 | Same for `https://localhost`, `LOCALHOST:4443`, `gw.localhost`, `127.0.0.1:4443`, `127.1.2.3`, `[::1]:4443` | `isLoopbackHost(new URL().hostname)`; tests 2a (all), 2b (subset) |
| 3 | Non-local https and look-alikes → byte-for-byte one-year value, same responses | unchanged string, same `onSend` hook; tests 2a, 2b with `toBe` |
| 4 | Plain http → no header | `startsWith('https://')` guard; tests 2a, 2b, existing line 76 |
| 5 | Caddyfile passes `max-age=0` for local sites, non-local unchanged | matcher block in 3; test 2c; `caddy validate` |
| 6 | Tests in apps/server cover 1-4 and the local-host function | 2a, 2b, 2c; full apps/server suite green |
| 7 | Manual: one visit clears the old rule | `max-age=0` per RFC 6797 6.1.1; tester/owner UAT step, not the builder's |
