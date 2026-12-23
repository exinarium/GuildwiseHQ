# GWP-515: Caddyfile log filter: sig= and exp= (also percent-encoded), /install/app/ stays readable

## 1. Question

The `request>uri` rule in the global `log default` filter of `deploy/Caddyfile` must:

1. redact the values of `sig=` and `exp=` (the signed render links, `apps/server/src/video/render-io.ts`), also when
   the key or the value is percent-encoded;
2. leave the file name of `/install/app/<file>` readable, while secret query values on the same request are still
   redacted;
3. keep every existing case the same.

Logging only, no routing change. The Guildwise-Cloud Caddyfile is out of scope.

## 2. Findings

### 2.1 What already works (GWP-354)

The rule today (`deploy/Caddyfile:27`), group 4:

```
([?&](?:token|code|invite|pairing[_-]?code|sig|exp)=)[^&#]*
```

- Plain `?sig=…` and `&exp=…` are redacted, in any case (`(?i)`). Covered by `PARITY_CASES`
  (`/api/render/out.mp4?attempt=2&exp=FAKEEXP&sig=FAKESIG`, `/x?EXP=…&Sig=…`) and the sample list.
- A percent-encoded **value** is already redacted: `[^&#]*` takes `%2B`, `%3D` and so on up to the next `&` or `#`.
- `/install/app/<file>` is already left as it is (group 6 has no branch for `app` followed by `/`). Covered by
  `/install/app/linux.sh`, `/install/app/x?y=1`, `/install/APP/x`.

So requirement 2 and the plain part of requirement 1 are met today. The planning note's premise check is right.

### 2.2 The gap: encoded keys and encoded separators

The separator (`[?&]`), the key and the `=` are literal. Not matched today:

| Form | Example | Why it matters |
| --- | --- | --- |
| Percent-encoded key letters | `?%73ig=X`, `?s%69g=X`, `?%65xp=X`, `?%53%49%47=X` | Fastify's query parser decodes keys, so the server reads these as `sig`/`exp` (`verifySignedLink` takes `query.sig`). The value is a live signature in the log. |
| A link nested in another parameter (encoded once) | `/login?next=%2Fapi%2Frender%2Fo.mp4%3Fattempt%3D1%26exp%3DX%26sig%3DY` | `?`, `&` and `=` arrive as `%3F`, `%26`, `%3D`. |
| Nested and encoded twice | `next=%252Fr%253Fsig%253DX` | Same, with `%25` in front, like the desk link rule already handles `%252F`. |

The same gap is in the server's `redactUrl` (`apps/server/src/app.ts:296` and `:298`): its query rules are also
`[?&]…=`. pino logs `req.url` raw, so the server log has the same leak.

### 2.3 Constraints (unchanged from GWP-354)

- RE2: no lookahead. The test `keeps braces and backslashes out of the pattern` forbids `\` and `{digit`.
- The test `lists every capture group of the pattern in the replacement` requires `${1}…${n}` in order, at most 9.
- One `ReplaceAllString` pass, leftmost-first. A group that did not take part expands to `""`.
- Under `(?i)` hex letters fold, so `%3F` also matches `%3f`. The hex codes used for the key letters are all digits.

## 3. Options

| Option | For | Against |
| --- | --- | --- |
| A. Widen group 4 in place: encoded separator, encoded key letters for `sig`/`exp`, encoded `=` | One alternative, same group count, same shape the tests parse; mirrors the `%2F|%252F` style of the desk rule | Longer pattern |
| B. A new alternative (group 7) only for the encoded forms | Leaves the old alternative untouched | One more group (7 of 9), duplicated key list, no benefit |
| C. `multi_regexp` with a decode step | Closer to "decode then match" | Caddy cannot decode in a log filter; changes the rule shape the tests parse; already rejected in GWP-354 |
| D. Stop the value at an encoded `%26` as well | Keeps the rest of a nested link readable | Needs lookahead-free "not `%26`" spelling, easy to get wrong and leak; not needed |

**Recommendation: A.** The value stays `[^&#]*`: in a nested link it redacts to the next real `&` (more than
strictly needed, never less).

Encoded key letters are added for `sig` and `exp` only (the card's scope). The encoded separator and `=` apply to the
whole key list, so `next=%2Fpair%3Fcode%3DX` is now redacted too. Encoded key letters for `token`, `code`, `invite` and
`pairing_code` are a follow-up (suggested on the backlog), not this card.

### 3.1 The rule for each part

"What one or two rounds of percent-decoding turn into `<sep><key>=`":

- separator: `(?:[?&]|%(?:25)?(?:3F|26))`
- `=`: `(?:=|%(?:25)?3D)`
- each key letter: the letter or `%`, optional `25`, and its hex code in either case
  (`s` 73/53, `i` 69/49, `g` 67/47, `e` 65/45, `x` 78/58, `p` 70/50):
  - `sig`: `(?:s|%(?:25)?[57]3)(?:i|%(?:25)?[46]9)(?:g|%(?:25)?[46]7)`
  - `exp`: `(?:e|%(?:25)?[46]5)(?:x|%(?:25)?[57]8)(?:p|%(?:25)?[57]0)`

## 4. Design

### 4.1 `deploy/Caddyfile`, the `request>uri` line

Replace only group 4. Old:

```
([?&](?:token|code|invite|pairing[_-]?code|sig|exp)=)[^&#]*
```

New:

```
((?:[?&]|%(?:25)?(?:3F|26))(?:token|code|invite|pairing[_-]?code|(?:s|%(?:25)?[57]3)(?:i|%(?:25)?[46]9)(?:g|%(?:25)?[46]7)|(?:e|%(?:25)?[46]5)(?:x|%(?:25)?[57]8)(?:p|%(?:25)?[57]0))(?:=|%(?:25)?3D))[^&#]*
```

The full line as it is on the base commit, with that change (if GWP-514 has changed other groups first, apply only the
group 4 change to its line):

```caddyfile
				request>uri regexp "(?i)(/(?:relay|hooks)/in/).*|(/(?:f|api/public/forms|api/invitations|invite|api/auth/password-reset|reset-password|verify-email)/)[^/?#]+|((?:/|%2F|%252F)m(?:/|%2F|%252F)desk(?:/|%2F|%252F))(?:[A-Za-z0-9_.~-]|%[0-9A-Fa-f][0-9A-Fa-f])+|((?:[?&]|%(?:25)?(?:3F|26))(?:token|code|invite|pairing[_-]?code|(?:s|%(?:25)?[57]3)(?:i|%(?:25)?[46]9)(?:g|%(?:25)?[46]7)|(?:e|%(?:25)?[46]5)(?:x|%(?:25)?[57]8)(?:p|%(?:25)?[57]0))(?:=|%(?:25)?3D))[^&#]*|(/api/hooks/[^/?#]+/)[^/?#]+|(/install/)(?:[^aA/?#][^/?#]*|a[^pP/?#][^/?#]*|ap[^pP/?#][^/?#]*|app[^/?#]+|ap?(?:[/?#].*)?$|app(?:[?#].*)?$)" "${1}${2}${3}${4}${5}${6}[redacted]"
```

Still 6 groups, no `\`, no `{digit`. The replacement does not change. Group 6 (`/install/`) does not change.

Header comment (lines 6-14): change the end of the list to "…and the values of token, code, invite, pairing_code, sig
and exp in a query, also with the key or the ?, & and = percent-encoded (once or twice, as in a next=)". Add one
sentence on the extra over-redaction: "In a link nested in a parameter, a redacted value runs to the next real &."

### 4.2 `apps/server/src/app.ts`, `redactUrl` (the reference, kept in step)

The Caddyfile says redactUrl is the reference and the two stay in step, and the shared-case test asserts exact
equality, so change the two query rules the same way (JavaScript may use `\s` as today):

```ts
// line 296: the separator `?`/`&` and the `=` as they are, or percent-encoded once or twice (a link in a `next=`)
.replace(
  /((?:[?&]|%(?:25)?(?:3F|26))(?:token|code|invite|pairing[_-]?code)(?:=|%(?:25)?3D))[^&#\s]*/gi,
  '$1[redacted]',
)
// line 298: the signed links of the render job API (R16), also with the key letters percent-encoded
.replace(
  /((?:[?&]|%(?:25)?(?:3F|26))(?:(?:s|%(?:25)?[57]3)(?:i|%(?:25)?[46]9)(?:g|%(?:25)?[46]7)|(?:e|%(?:25)?[46]5)(?:x|%(?:25)?[57]8)(?:p|%(?:25)?[57]0))(?:=|%(?:25)?3D))[^&#\s]*/gi,
  '$1[redacted]',
)
```

Keep the order of the `.replace` calls. Update the JSDoc above `redactUrl` with one line on the encoded forms.

### 4.3 `docs/SELF-HOSTING.md`, "Proxy logs and body limits"

- Line ~291 (the bullet listing what is redacted): add "also when the key or the `?`, `&`, `=` are percent-encoded".
- Line ~319 (the access-log example): paste the new `request>uri` line. The test
  `documents the same uri rule in the self-hosting access log example` fails otherwise.

### 4.4 Tests: `apps/server/test/deploy-proxy-config.test.ts`, `describe('deploy/Caddyfile log filter')`

No helper change (`uriRule()` emulates RE2 correctly for this pattern). Add to `PARITY_CASES` (both redactUrl and
Caddy must give exactly the expected value):

```ts
// sig= and exp= with percent-encoded keys, values and separators
['/x?%73ig=FAKESIG&%65xp=FAKEEXP', '/x?%73ig=[redacted]&%65xp=[redacted]'],
['/x?s%69g=FAKESIG&e%78p=FAKEEXP', '/x?s%69g=[redacted]&e%78p=[redacted]'],
['/x?si%67=FAKESIG&ex%70=FAKEEXP', '/x?si%67=[redacted]&ex%70=[redacted]'],
['/x?%53%49%47=FAKESIG&%45%58%50=FAKEEXP', '/x?%53%49%47=[redacted]&%45%58%50=[redacted]'],
['/x?sig=FAKE%2BSIG%3D%3D&exp=FAKE%31', '/x?sig=[redacted]&exp=[redacted]'],
['/x?sig%3DFAKESIG', '/x?sig%3D[redacted]'],
['/login?next=%2Fr%3Fsig%3DFAKESIG', '/login?next=%2Fr%3Fsig%3D[redacted]'],
[
  '/login?next=%2Fapi%2Frender%2Fo.mp4%3Fattempt%3D1%26exp%3DFAKEEXP%26sig%3DFAKESIG&a=b',
  '/login?next=%2Fapi%2Frender%2Fo.mp4%3Fattempt%3D1%26exp%3D[redacted]&a=b',
],
['/login?next=%252Fr%253Fsig%253DFAKESIG%2526x%253D1&a=b', '/login?next=%252Fr%253Fsig%253D[redacted]&a=b'],
['/x?next=%2Fr%3F%2573ig%3DFAKESIG', '/x?next=%2Fr%3F%2573ig%3D[redacted]'],
['/login?next=%2Fpair%3Fcode%3DFAKE', '/login?next=%2Fpair%3Fcode%3D[redacted]'],
['/x?sig=A%26token%3DFAKE', '/x?sig=[redacted]'],
['/x?token=FAKE%26sig%3DFAKE', '/x?token=[redacted]'],
['/api/hooks/abc/FAKE%26sig%3DFAKE2', '/api/hooks/abc/[redacted]'],
// /install/app/<file>: the file name stays, secret query values go
['/install/app/linux.sh?sig=FAKESIG&exp=FAKEEXP', '/install/app/linux.sh?sig=[redacted]&exp=[redacted]'],
['/install/app/Guildwise-Setup-2.0.0.exe?token=FAKE&v=2', '/install/app/Guildwise-Setup-2.0.0.exe?token=[redacted]&v=2'],
['/install/app/x.dmg?%73ig=FAKESIG', '/install/app/x.dmg?%73ig=[redacted]'],
```

and under `// unchanged in both`:

```ts
['/install/app/Guildwise-2.0.0.AppImage', '/install/app/Guildwise-2.0.0.AppImage'],
['/install/app/x%20y.deb', '/install/app/x%20y.deb'],
['/x?%65xpires=1&%73ignal=2', '/x?%65xpires=1&%73ignal=2'],
['/x?a=%26design%3D1', '/x?a=%26design%3D1'],
['/x?q=%3Fexpo%3D1', '/x?q=%3Fexpo%3D1'],
['/x?q=100%25', '/x?q=100%25'],
['/x?q=%2', '/x?q=%2'],
```

Also add `'/x?%73ig=FAKE'` and `'/x?next=%2Fy%3Fexp%3DFAKE'` to the `removes every value the app redactUrl removes`
sample list. Every other test in the describe stays as it is and must pass unchanged.

Run: `pnpm --filter @aom/server exec vitest run test/deploy-proxy-config.test.ts`, then the other redactUrl users:
`test/log-secrets.test.ts`, `test/render-jobs.test.ts`, `test/serve-web.test.ts`, `test/desktop-link.test.ts`. Unit
tests only.

### 4.5 What I checked during design

In a throwaway copy (not committed) I ran the new group 4 through the same RE2 emulation as `uriRule()`, and the new
redactUrl rules, on every case in 4.4: all gave exactly the expected value in both, and no expected value contains
`FAKE`. I also ran the old and new rules (Caddy and redactUrl) on all 144 `'/…'` URL literals in the current test
file: identical output for every one, so no existing case changes.

### 4.6 caddy validate / adapt (AC 4)

No `caddy` binary in the sandbox. DevOps or the tester runs, in the card worktree, with the proxy image:

```
docker build -f media/Dockerfile --target proxy -t aom-proxy:check media
docker run --rm -v "$PWD/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" aom-proxy:check caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile
docker run --rm -v "$PWD/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" aom-proxy:check caddy adapt --adapter caddyfile --config /etc/caddy/Caddyfile
```

Both must exit 0. In the adapt JSON, the `request>uri` filter's `regexp` value must equal the pattern in 4.1 (no
placeholder expansion: it has no braces). Post the output on the card. Not run means not passed.

## 5. Risks

- **Over-redaction:** an encoded `%26sig%3D` or `%3Fcode%3D` anywhere in a URI (even in a non-link value) now redacts
  to the next `&`. Log-only, and never less than before. Tested non-secret look-alikes (`expires`, `signal`,
  `design`, `expo`) are unchanged.
- **RE2 vs JavaScript:** the new parts use only classes, `(?:)`, `?` and alternation. The key hex codes are digits,
  so case folding does not matter. `caddy validate`/`adapt` is the real check.
- **GWP-514 order:** it edits the same line (invitation link in `next=`, `/api/m/desk/undo/`) and the same
  `PARITY_CASES`. Build 514 first, then apply only the group 4 change here. If 514 adds a capture group, keep the
  replacement `${1}…${n}` in order (the test enforces it).

## 6. Acceptance criteria → design

| AC | Covered by |
| --- | --- |
| sig/exp values redacted, also with encoded keys or values | 4.1 group 4; 4.4 encoded `PARITY_CASES` and samples |
| `/install/app/<file>` unchanged, secret query values still redacted | group 6 unchanged; 4.4 `/install/app/...` cases with and without `sig`/`exp`/`token` |
| Every existing case redacted the same way | 4.5 (144 literals identical); all existing tests unchanged and green |
| caddy validate and adapt exit 0, output on the card | 4.6 (DevOps or tester) |
