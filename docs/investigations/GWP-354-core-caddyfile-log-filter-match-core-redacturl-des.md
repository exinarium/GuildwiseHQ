# GWP-354: core Caddyfile log filter matches redactUrl

## 1. Question

The global `log default` filter in `deploy/Caddyfile` rewrites `request>uri` with a single RE2 regexp. It must remove
the same secrets as the server's `redactUrl` (`apps/server/src/app.ts:273-297`, used by `requestLogSerializer`), keep
`/install/app/...` readable, and leave secret-free URLs unchanged. Where RE2 cannot express a `redactUrl` rule exactly,
the filter must redact more, and the Caddyfile must say where.

`redactUrl` is the reference and is not changed.

## 2. Findings

### 2.1 Today's rule compared with redactUrl

| redactUrl rule (app.ts) | Caddy today | Status |
| --- | --- | --- |
| `/relay/in/…`, `/hooks/in/…`: everything after (`[^\s]*`) | `(/(?:relay\|hooks)/in/)[^#]*` | Matches, but keeps anything after a literal `#`. Caddy logs the raw request target, and Go keeps a literal `#` in it, so `/relay/in/x#y` logs `#y`. Use `.*` to match exactly. |
| `/f/<id>`, `/api/public/forms/<id>` | in group 2 | Matches |
| desk link `/m/desk/<t>` (also `%2F`, `%252F`) | group 3 | Matches. The `%(?!25?2F)` lookahead in `DESK_LINK_TOKEN` only excludes `%22F…`/`%252F`, so for `%2F` redactUrl also consumes the rest (`/m/desk/T%2Fapply` → `/m/desk/[redacted]`). Caddy does the same. No difference. |
| `/invite/<t>`, `/api/invitations/<t>` | group 2 | Matches |
| `/api/auth/password-reset/<t>` except `request`/`confirm` | group 2, no exception | Over-redacts the two fixed endpoints (RE2 has no lookahead). Already documented in the Caddyfile and allowed by requirement 7. |
| `/reset-password/<t>`, `/verify-email/<t>` | group 2 | **Already matches.** The planning note listed this as gap 3, but `reset-password\|verify-email` has been in the rule since R13. Nothing to do apart from tests. |
| `/install/<t>` except `/install/app/` | `install` in group 2 | **Gap:** `/install/app/linux.sh` is logged as `/install/[redacted]/linux.sh`. |
| `?token= code= invite= pairing_code= pairing-code=` values | group 4 | Matches |
| `?sig=`, `?exp=` values (render job signed links, R16) | missing | **Gap:** signatures and expiries are logged in clear. |
| `/api/hooks/<id>/<secret>` | group 5 | Matches |

So two real gaps: `/install/app/` is over-redacted (requirement 5) and `sig`/`exp` are not redacted (requirement 4).
Desk links, invite links, pairing codes and hook secrets are already covered. redactUrl does not miss any of the
listed secrets, so there is nothing to report against it.

### 2.2 Constraints on the pattern

- Caddy's `regexp` filter calls Go `regexp.ReplaceAllString(uri, replacement)`: one pass, leftmost-first, with no
  overlapping matches. A group that did not take part expands to `""`. RE2 has no lookahead.
- One replacement template for the whole rule, so every match ends in `[redacted]`. An alternative cannot be "matched
  but left as it is". The `/install/app/` exception therefore has to be in the pattern itself.
- The existing test `keeps braces and backslashes out of the pattern` forbids `\` and `{digit` in the pattern, so `?`
  must be written as `[?]` or inside a class such as `[?#]`. No `\?`.
- The existing test `lists every capture group of the pattern in the replacement` requires the replacement to reference
  `${1}…${n}` in order, with single digits (at most 9 groups).
- Install tokens are `[A-Za-z0-9_-]{16,64}` (`apps/server/src/routes/installer.ts:63`). Segments shorter than 16
  characters are never tokens, so the over-redaction below never affects a real installer URL.

### 2.3 Expressing `(?!app/)` without lookahead

redactUrl: `(\/install\/)(?!app\/)[^/?#\s]+`, case-insensitive. The segment `S` is redacted unless `S` is `app`
(any case) **and** the next character is `/`.

Without lookahead, the pattern spells out "a segment that is not exactly `app` followed by `/`" by prefix:

```
(/install/)(?:[^aA/?#][^/?#]*|a[^pP/?#][^/?#]*|ap[^pP/?#][^/?#]*|app[^/?#]+|ap?(?:[/?#].*)?$|app(?:[?#].*)?$)
```

- `[^aA/?#][^/?#]*`: does not start with `a`.
- `a[^pP/?#][^/?#]*`, `ap[^pP/?#][^/?#]*`: starts `a`/`ap` and then differs from `app`.
- `app[^/?#]+`: starts `app` and is longer (`apple`, `appXYZ…`).
- `ap?(?:[/?#].*)?$`: the whole segment is `a` or `ap`. It must reach the end of the URI, because the terminator cannot
  be put back in front of `[redacted]`. So it redacts the rest of the URI: **more than redactUrl**.
- `app(?:[?#].*)?$`: `/install/app` at the end, or followed by a query: redacted with the rest of the URI. This is
  **more than redactUrl**, which keeps the query.
- `app` followed by `/` matches none of these, so `/install/app/…` stays unchanged.

The negated classes list both cases (`[^aA…]`, `[^pP…]`) on purpose, so the result does not depend on how RE2 or
JavaScript case-fold a negated class under `(?i)`. The `a`/`p` literals are folded by `(?i)` in both engines.

Why not a terminator capture group such as `([/?#]|$)` re-emitted after `[redacted]`? A consumed `?` or `/` would hide
it from the next alternative. For example `/install/T?token=X` would leak `X`, because `[?&]token=` no longer sees its
`?`. The prefix form above only consumes the segment, except in the short-segment branches, which take everything to
the end.

`multi_regexp` (sequential rules, like redactUrl) was considered. It would still need the same trick for the
lookahead, it changes the shape that the existing tests parse, and it is not needed. One rule is kept.

## 3. Design

### 3.1 `deploy/Caddyfile`: the `request>uri` line (line 27)

Replace the pattern and the replacement with:

```caddyfile
request>uri regexp "(?i)(/(?:relay|hooks)/in/).*|(/(?:f|api/public/forms|api/invitations|invite|api/auth/password-reset|reset-password|verify-email)/)[^/?#]+|((?:/|%2F|%252F)m(?:/|%2F|%252F)desk(?:/|%2F|%252F))(?:[A-Za-z0-9_.~-]|%[0-9A-Fa-f][0-9A-Fa-f])+|([?&](?:token|code|invite|pairing[_-]?code|sig|exp)=)[^&#]*|(/api/hooks/[^/?#]+/)[^/?#]+|(/install/)(?:[^aA/?#][^/?#]*|a[^pP/?#][^/?#]*|ap[^pP/?#][^/?#]*|app[^/?#]+|ap?(?:[/?#].*)?$|app(?:[?#].*)?$)" "${1}${2}${3}${4}${5}${6}[redacted]"
```

Changes against today:
1. `[^#]*` → `.*` after `/relay/in/` and `/hooks/in/` (exact parity, `#` included).
2. `install` removed from group 2. A new last alternative, group 6 `(/install/)`, with the exception from 2.3.
3. `sig|exp` added to the query-name list of group 4.
4. Replacement gets `${6}`.

Nothing else in the file changes: the header deletes, the body limits, the site block and the other directives stay as
they are.

### 3.2 `deploy/Caddyfile`: header comment (lines 5-8)

Rewrite it so it lists what is redacted, names `redactUrl` as the reference and names the differences. Suggested text
(tabs as in the file):

```caddyfile
	# Caddy logs handler errors (a 502 while the app restarts, a 413, a client abort) with the request URI and headers,
	# even without an access log. Secrets travel in some of them: delete or redact them in every log line.
	# The URI rule mirrors redactUrl in apps/server/src/app.ts (the reference; keep the two in step). It replaces with
	# [redacted]: everything after /relay/in/ and /hooks/in/; the id after /f/ and /api/public/forms/; the token after
	# /invite/, /api/invitations/, /api/auth/password-reset/, /reset-password/, /verify-email/ and /install/ (not the
	# desktop app files under /install/app/); the desk link token in /m/desk/<t> (also %2F/%252F-encoded in a next=);
	# the secret in /api/hooks/<id>/<secret>; and the values of token, code, invite, pairing_code, sig and exp in a query.
	# RE2 has no lookahead, so this rule redacts more than redactUrl in two places: the fixed
	# /api/auth/password-reset/request and /confirm endpoints, and an /install/ segment of "a", "ap" or "app" not
	# followed by "/" (never an installer token), which takes the rest of the URI with it.
```

### 3.3 `docs/SELF-HOSTING.md`, "Proxy logs and body limits"

- Line 290 (the "replaces with `[redacted]`" bullet): add the reset and verification tokens
  (`/api/auth/password-reset/`, `/reset-password/`, `/verify-email/`), the installer token in `/install/<token>/`
  (the desktop app files under `/install/app/` stay readable), and `sig` and `exp` in the query list. Say that the rule
  mirrors the server's own request-log redaction.
- Line 318 (the access-log example): replace the short `request>uri` line with the full line from 3.1, so that a copied
  example is never weaker than the global filter. Keep the sentence on line 324 ("Copy every line of the global
  filter…").

DEPLOY-OPERATOR.md is not in this repository. Its claim belongs to the sibling cloud card GWP-355.

### 3.4 Tests: `apps/server/test/deploy-proxy-config.test.ts`, `describe('deploy/Caddyfile log filter')`

`uriRule()` already parses the pattern and replacement from the Caddyfile and emulates RE2 in JavaScript. The emulation
is valid for this pattern: no lookahead, `$` without the `m` flag, and leftmost-first alternation in both engines. No
helper change is needed.

Add one shared case table and one exact-parity test. Placeholder values only (`FAKE…`):

```ts
// [input, expected]: redactUrl and the Caddy rule must both give exactly `expected`
const PARITY_CASES: Array<[string, string]> = [
  ['/m/desk/FAKE', '/m/desk/[redacted]'],
  ['/api/m/desk/FAKE/apply', '/api/m/desk/[redacted]/apply'],
  ['/login?next=%2Fm%2Fdesk%2FFAKE&a=b', '/login?next=%2Fm%2Fdesk%2F[redacted]&a=b'],
  ['/invite/FAKE', '/invite/[redacted]'],
  ['/api/invitations/FAKE/accept', '/api/invitations/[redacted]/accept'],
  ['/pair?pairing_code=FAKE&x=1', '/pair?pairing_code=[redacted]&x=1'],
  ['/pair?code=FAKE', '/pair?code=[redacted]'],
  ['/api/hooks/abc123/FAKESECRET?x=1', '/api/hooks/abc123/[redacted]?x=1'],
  ['/hooks/in/FAKE?x=1', '/hooks/in/[redacted]'],
  ['/relay/in/FAKE#FAKEFRAG', '/relay/in/[redacted]'],
  ['/api/render/out.mp4?attempt=2&exp=FAKEEXP&sig=FAKESIG', '/api/render/out.mp4?attempt=2&exp=[redacted]&sig=[redacted]'],
  ['/x?EXP=FAKEEXP&Sig=FAKESIG', '/x?EXP=[redacted]&Sig=[redacted]'],
  ['/reset-password/FAKE?x=1', '/reset-password/[redacted]?x=1'],
  ['/verify-email/FAKE', '/verify-email/[redacted]'],
  ['/install/FAKEINSTALLTOKEN1/install.sh', '/install/[redacted]/install.sh'],
  ['/INSTALL/FAKEINSTALLTOKEN1/progress', '/INSTALL/[redacted]/progress'],
  ['/install/appFAKEINSTALLTOK/x', '/install/[redacted]/x'],
  ['/install/apFAKEINSTALLTOKN/x', '/install/[redacted]/x'],
  ['/install/aFAKEINSTALLTOKEN/x', '/install/[redacted]/x'],
  ['/install/FAKEINSTALLTOKEN1?token=FAKE2', '/install/[redacted]?token=[redacted]'],
  ['/install/app', '/install/[redacted]'],
  // unchanged in both
  ['/install/app/linux.sh', '/install/app/linux.sh'],
  ['/install/app/x?y=1', '/install/app/x?y=1'],
  ['/install/APP/x', '/install/APP/x'],
  ['/assets/x.js?v=1&lang=en', '/assets/x.js?v=1&lang=en'],
  ['/projects?page=2&sort=name', '/projects?page=2&sort=name'],
  ['/x?expires=1&signal=2', '/x?expires=1&signal=2'],
];
```

Tests to add:
1. **Exact parity:** for every case, `redactUrl(input) === expected` and `f(input) === expected`. This covers the ACs
   "every secret is redacted", "/install/app/ unchanged", "plain URL unchanged" and "a test fails if the two disagree".
   Also assert that `expected` contains no `FAKE`.
2. **Documented over-redaction:** pin the known differences so that a future change shows up. Caddy gives
   `/install/[redacted]` and redactUrl gives `/install/[redacted]?x=1` for `/install/app?x=1`. Caddy gives
   `/install/[redacted]` and redactUrl gives `/install/[redacted]/x` for `/install/ap/x`. Caddy gives
   `/api/auth/password-reset/[redacted]` and redactUrl leaves `/api/auth/password-reset/request` unchanged. In every
   pinned case, Caddy's output must also contain no value that redactUrl hides.
3. Extend the existing `removes every value the app redactUrl removes` sample list with the `sig`/`exp`, `/install/`
   token and `pairing_code` samples.
4. Optional but cheap: a test that the `request>uri` line in the `docs/SELF-HOSTING.md` example equals the one in
   `deploy/Caddyfile`, so the doc cannot drift again.
5. The existing `lists every capture group…` and `keeps braces and backslashes…` tests must pass unchanged. They do
   with the rule in 3.1: 6 groups, no `\` and no `{digit`.

I ran the rule in 3.1 through this emulation against a verbatim copy of redactUrl's regexes for all the cases above and
about 20 more. Every case was identical except the three documented over-redactions (and the existing
password-reset ones).

Run: `pnpm --filter @aom/server exec vitest run test/deploy-proxy-config.test.ts`, then the server unit suite. These
are unit tests only, with no network and no services.

### 3.5 caddy validate / adapt

No `caddy` or `go` binary is on this workstation's toolchain, so validation could not run during design. The core image
uses Caddy v2.11.9 built from `media/Dockerfile --target proxy` (`docker-compose.prod.yml` service `caddy`). The builder
should ask DevOps (`aom devops`) to run, in the worktree, against that image or a v2.11.9 binary:

```
caddy validate --adapter caddyfile --config deploy/Caddyfile
caddy adapt --adapter caddyfile --config deploy/Caddyfile
```

`AOM_DOMAIN` can stay unset: it defaults to `localhost`. In the adapt JSON, check that the `request>uri` filter value
is the pattern above, unchanged (no `{…}` placeholder expansion: the pattern has no braces). If DevOps cannot run it,
say so in the handoff. Do not count it as passed.

## 4. Risks

- **RE2 vs JavaScript drift:** the test emulates RE2 in JavaScript. The pattern uses only constructs whose semantics are
  the same in both (classes, `(?:)`, `?`, `*`, `+`, `$`, `.`, alternation). Explicit `aA`/`pP` avoid any case-folding
  difference in negated classes. The real check is `caddy adapt`/`validate` plus the manual log check below.
- **Short `/install/` segments** take the rest of the URI. Tokens are at least 16 characters, so a real installer URL is
  never affected. Only junk paths lose detail in the proxy log.
- **Caddyfile quoting:** `$` and `.` are literal inside a quoted Caddyfile token. Only `{$VAR}` is substituted. The
  existing `${1}` replacement already shows this.

## 5. Acceptance criteria → design

| AC | Covered by |
| --- | --- |
| Shared case list: no secret in either output, all secrets redacted | 3.1 rule, 3.4 tests 1 and 3 (`PARITY_CASES`) |
| `/install/app/...` unchanged in both | 3.1 group 6 exception, 3.4 cases `/install/app/linux.sh`, `/install/app/x?y=1`, `/install/APP/x` |
| Secret-free URLs unchanged | 3.4 plain cases (`/assets/x.js?v=1&lang=en`, `/projects?page=2&sort=name`, `/x?expires=1&signal=2`) plus the existing ones |
| caddy validate/adapt with v2.11.9 succeed | 3.5 (DevOps run, or reported as not run) |
| A test fails if the two disagree | 3.4 test 1 (exact equality to one expected value for both) and test 2 (pinned differences) |
| Header comment lists what is redacted and points to redactUrl | 3.2 |

Manual check (test plan step 3, tester or DevOps, if a stack is available): start the core compose with Caddy, then
request `/install/app/linux.sh`, `/install/FAKEINSTALLTOKEN1/install.sh`, `/x?sig=FAKE&exp=FAKE` and
`/api/hooks/abc/FAKE` while the app is stopped (502), and check the `caddy` container's stderr log lines.

## 6. Notes for others

- The planning note's gap 3 (reset-password / verify-email) is already covered. Only tests are added for it.
- `DESK_LINK_TOKEN`'s lookahead `%(?!25?2F)` reads as if it meant to stop at `%2F`, but it only stops at `%22F`/`%252F`.
  It redacts more, not less, so this is not a leak and not in scope (redactUrl must not change here). The test cases
  above do not depend on it.
