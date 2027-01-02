# GWP-514: redactUrl redacts an invitation link percent-encoded in `next=` and the desk undo token

## 1. Question

`redactUrl` (`apps/server/src/app.ts:278`, used by `requestLogSerializer` at `app.ts:305`) keeps secrets out of the
request log. Two secrets get through today:

1. An invitation token inside a percent-encoded `next=` value, for example
   `/login?next=%2Finvite%2F<token>` (built by `apps/web/src/pages/AcceptInvite.tsx:242`) or the same value encoded
   twice.
2. The token of `POST /api/m/desk/undo/:token` (`apps/server/src/routes/desk.ts:162`).

What is the smallest change that redacts both, keeps the rest of the URL readable and keeps every existing case?

## 2. Findings

### 2.1 Today's behaviour (checked by running the current rules)

| Input | Logged today | Problem |
| --- | --- | --- |
| `/api/m/desk/undo/<U>` | `/api/m/desk/[redacted]/<U>` | `DESK_LINK_TOKEN` takes the word `undo` as the token. The undo token leaks. |
| `/api/m/desk/not-now` | `/api/m/desk/[redacted]` | Nothing secret, but the route name is hidden. |
| `/login?next=%2Finvite%2F<T>` | unchanged | The invitation rule only matches literal `/`. The token leaks. |
| `/login?next=%252Finvite%252F<T>` | unchanged | Same, double-encoded. |
| `/signup?next=%2Fapi%2Finvitations%2F<T>%2Faccept` | unchanged | Same, API form. |

The `?token=`, `?code=`, `?invite=` and `?pairing_code=` rules only match a literal `?`/`&` key, so they do not catch
these either.

### 2.2 Token shapes

- Undo token: `signValue()` (`apps/server/src/auth/secrets.ts:72`) gives `<pendingId>.<base64url HMAC>`, that is
  `[A-Za-z0-9_.-]`. The `DESK_LINK_TOKEN` token class already covers it. Route params are 20 to 300 characters
  (`desk.ts:130`), so the literal words `undo` and `not-now` are never tokens.
- Invitation token: placed in `next=` with `encodeURIComponent` (`AcceptInvite.tsx:242`). Treat it as opaque: any
  character, possibly percent-encoded.

### 2.3 Other loggers of the same URLs

- `apps/runner/src/vaults/sync.ts` `redactUrl` and `packages/shared` `redactUrlPassword` remove credentials from git
  remote URLs. They never see request URLs. Out of scope, as the card says.
- No other server code logs a full request URL. The other `req.url` uses only route on the path
  (`origin-check.ts`, `guards.ts`, `app.ts:549/558/562/883`). The copy-address listener is a separate proxy and is not
  part of this card.
- `deploy/Caddyfile` has its own RE2 rule (GWP-515). Its desk alternative has the same `undo` gap, and it has no
  encoded-invitation alternative. See section 6.

### 2.4 GWP-474 (red server CI)

GWP-474's branch changes `ceo-authority`, `codex-runtime` and `org-provider-keys` server tests. None of the redaction
test files (`log-secrets`, `serve-web`, `desktop-link`, `deploy-proxy-config`) fail there.

## 3. Options

**A. Extend `DESK_LINK_TOKEN` and add one encoded-invitation rule (recommended).**
- Desk: an optional `undo/` inside the captured prefix, plus an exception so the bare words `undo` and `not-now` stay
  readable.
- Invitation: a second rule for the encoded form only, next to the literal rule. The literal rule stays as it is.

The change is small, follows the existing style (`$1[redacted]`, a captured prefix, a negative lookahead like the
`password-reset` rule) and can be expressed in RE2 for the Caddyfile (section 6).

**B. Decode the `next=` value, redact it with the path rules, re-encode it.** This handles any depth in a general way,
but it needs a URL parser, has to cope with malformed `%` sequences that throw (`decodeURIComponent`), and re-encoding
can change the bytes of parts that are not secret. Caddy cannot do it, so the two filters would drift apart. Rejected.

**C. Redact the whole `next=` value.** Simple, but it hides useful parts of the log (where the user was going), which
breaks the "stays readable" requirement. It also changes the existing desk-in-`next=` output. Rejected.

## 4. Design (option A)

Only `apps/server/src/app.ts` changes, plus the tests. Routes stay the same and the marker stays `[redacted]`.

### 4.1 Encoded separator, any depth

Write the encoded slash as `%(?:25)*2F`. That covers `%2F`, `%252F`, `%25252F` and so on (case-insensitive by `i`).
This meets "whatever encoding depth" and is a strict superset of today's `%2F|%252F`. RE2 accepts it too.

### 4.2 `DESK_LINK_TOKEN` (replaces `app.ts:268-270`)

```ts
/**
 * `/m/desk/<token>` and `/m/desk/undo/<token>` as they appear in a path, or percent-encoded (at any depth) inside a
 * `next=` parameter. The fixed routes `undo` and `not-now` without a token stay readable.
 */
const DESK_LINK_TOKEN =
  /((?:\/|%(?:25)*2F)m(?:\/|%(?:25)*2F)desk(?:\/|%(?:25)*2F)(?:undo(?:\/|%(?:25)*2F))?)(?!(?:undo|not-now)(?:[/?#&\s]|%(?:25)*2F|$))(?:[A-Za-z0-9_\-.~]|%(?!(?:25)*2F)[0-9A-Fa-f]{2})+/gi;
```

- The optional `undo/` belongs to group 1, so it stays readable: `/api/m/desk/undo/[redacted]`. Greedy `?` tries it
  first. When no token follows `undo/`, the regex backtracks and the lookahead keeps the URL unchanged.
- The lookahead skips exactly the segments `undo` and `not-now`. A token that only starts with `undo` (for example
  `undoAbc…`) is still redacted.
- The token class only changes `%(?!25?2F)` to `%(?!(?:25)*2F)`.

### 4.3 Encoded invitation rule (new, right after the literal invitation rule at `app.ts:287`)

```ts
/** An invitation link percent-encoded (at any depth) inside a `next=` value: the token, up to the next encoded `/ ? # &`. */
const ENCODED_INVITATION_TOKEN =
  /(%(?:25)*2F(?:api%(?:25)*2Finvitations|invite)%(?:25)*2F)(?:[^%/?#&\s]|%(?!(?:25)*(?:2F|3F|23|26))[0-9A-Fa-f]{2})+/gi;
// in redactUrl:
      .replace(/(\/(?:api\/invitations|invite)\/)[^/?#\s]+/gi, '$1[redacted]')
      .replace(ENCODED_INVITATION_TOKEN, '$1[redacted]')
```

- The token is opaque, so the class is broad: any literal character except `% / ? # &` and whitespace, or any
  `%XX` that is not an encoded `/ ? # &` at any depth. The match ends at the end of the token, so `%2Faccept`,
  `%3Fx%3D1`, `%23frag` and the following `&a=b` stay readable.
- `/invitations/` outside `/api/` (for example `/api/platform/invitations/:id`) is not matched, the same as the
  literal rule.
- The literal rule is not touched. Its `[^/?#\s]+` also swallows a literal `&…` after a literal `next=/invite/<t>`.
  That over-redaction already exists, matches the Caddyfile and is left alone.

### 4.4 Doc comment

Update the `redactUrl` JSDoc list. Add the undo link (`/api/m/desk/undo/<t>`) and invitation links "also
percent-encoded inside a `next=`".

### 4.5 Verified results (a prototype of exactly these two regexes inside the current `redactUrl`)

| Input | Output |
| --- | --- |
| `/login?next=%2Finvite%2F<T>&a=b` | `/login?next=%2Finvite%2F[redacted]&a=b` |
| `/login?next=%252Finvite%252F<T>&a=b` | `/login?next=%252Finvite%252F[redacted]&a=b` |
| `/login?next=%25252Finvite%25252F<T>&a=b` | `/login?next=%25252Finvite%25252F[redacted]&a=b` |
| `/signup?next=%2Fapi%2Finvitations%2F<T>%2Faccept&a=b` | `/signup?next=%2Fapi%2Finvitations%2F[redacted]%2Faccept&a=b` |
| `/login?next=%2Finvite%2F<T>%3Fx%3D1&a=b` | `/login?next=%2Finvite%2F[redacted]%3Fx%3D1&a=b` |
| `/login?next=https%3A%2F%2Fh%2Finvite%2F<T>` | `/login?next=https%3A%2F%2Fh%2Finvite%2F[redacted]` |
| `/login?next=%2finvite%2f<T>` (lower case) | `/login?next=%2finvite%2f[redacted]` |
| `/login?next=%2Finvite%2Fab%2Bc%3D%3D&a=b` | `/login?next=%2Finvite%2F[redacted]&a=b` |
| `/login?next=%2Fprojects%2Fabc&a=b`, `/login?next=%2Finvite`, `/login?next=%2Finvite%2F` | unchanged |
| `/api/m/desk/undo/<U>`, `…?x=1` | `/api/m/desk/undo/[redacted]`, `…?x=1` |
| `/API/M/DESK/UNDO/<U>` | `/API/M/DESK/UNDO/[redacted]` |
| `/api/m/desk/undo`, `/api/m/desk/undo/`, `/api/m/desk/undo?x=1`, `/api/m/desk/not-now` | unchanged |
| `/login?next=%2Fapi%2Fm%2Fdesk%2Fundo%2F<U>&a=b` | `/login?next=%2Fapi%2Fm%2Fdesk%2Fundo%2F[redacted]&a=b` |
| `/login?next=%25252Fm%25252Fdesk%25252Ftok&a=b` | `/login?next=%25252Fm%25252Fdesk%25252F[redacted]&a=b` |
| Every existing case in `serve-web`, `log-secrets`, `desktop-link` and `deploy-proxy-config` | same as before |

The only change to an existing output: `/api/m/desk/not-now` was `/api/m/desk/[redacted]` and is now logged unchanged.
No existing test asserts the old form.

## 5. Tests (builder)

1. **New pure file `apps/server/test/redact-url.test.ts`.** It imports `redactUrl` and `requestLogSerializer` from
   `../src/app.ts` and boots no app.
   - Table-driven `[input, expected]` cases from 4.5.
   - For every secret case, assert that the raw token, `encodeURIComponent(token)` and
     `encodeURIComponent(encodeURIComponent(token))` are absent from the output. Build the inputs with
     `encodeURIComponent` once and twice from a token that has `-_.~`. Add one token that has a character
     `encodeURIComponent` changes, such as `+` or `=`, so the encoded forms really differ.
   - Also cover `/api/m/desk/undo` (no token) and `/api/m/desk/not-now`, both unchanged.
   - Add a regression set: the existing desk, invite, pairing, reset, install, hook, sig/exp and relay cases.
   - Add one `requestLogSerializer({ method: 'POST', url: '/api/m/desk/undo/<U>' }).url` case.
2. **`apps/server/test/log-secrets.test.ts`, `requests` block.** Through the real logger (`t.req`), send
   `POST /api/m/desk/undo/<U>` (a 401 without a session is fine, it is still logged) and
   `GET /login?next=<encoded invite>`. Assert that `logged()` contains `/api/m/desk/undo/[redacted]` and
   `%2Finvite%2F[redacted]`, and none of the token forms. This shows the log line itself (AC1, AC2).
3. Leave `deploy-proxy-config.test.ts` as it is. Its parity cases still pass, and the new Caddy cases belong to
   GWP-515.
4. Run `pnpm --filter @aom/server typecheck` and the server unit suite: the two files above plus `serve-web`,
   `desktop-link`, `deploy-proxy-config` and `render-jobs`.

### Acceptance criteria → design

| AC | Covered by |
| --- | --- |
| Encoded invitation in `next=` redacted, no plain, single- or double-encoded token in the log line | 4.1 + 4.3, tests 1 and 2 |
| `/api/m/desk/undo/<token>` redacted, prefix readable | 4.2, tests 1 and 2 |
| URLs without secrets unchanged, existing cases pass | 4.5 regression rows, test 1 regression set, existing suites |
| Unit tests in apps/server with encoded variants | test 1 |

## 6. Rule list for GWP-515 (Caddyfile)

These are the final `redactUrl` rules after this card. The Caddy `request>uri` rule should follow them. RE2 has no
lookahead, so the parts marked "over" redact more, and those go into `OVER_REDACTED` in `deploy-proxy-config.test.ts`.

1. `/relay/in/…`, `/hooks/in/…`: everything after.
2. `/f/<id>`, `/api/public/forms/<id>`, `/api/invitations/<t>`, `/invite/<t>`, `/reset-password/<t>`,
   `/verify-email/<t>`: one segment.
3. `/api/auth/password-reset/<t>` except `request`/`confirm` (Caddy: over, already documented).
4. **Desk link, changed:** prefix `(?:/|%(?:25)*2F)m(?:/|%(?:25)*2F)desk(?:/|%(?:25)*2F)(?:undo(?:/|%(?:25)*2F))?`,
   then the token. In RE2 the optional `undo/` inside group 3 works the same, because the match is leftmost-first and
   `?` is greedy:
   `((?:/|%(?:25)*2F)m(?:/|%(?:25)*2F)desk(?:/|%(?:25)*2F)(?:undo(?:/|%(?:25)*2F))?)(?:[A-Za-z0-9_.~-]|%[0-9A-Fa-f][0-9A-Fa-f])+`.
   Over in Caddy: `/api/m/desk/undo`, `/api/m/desk/undo/` and `/api/m/desk/not-now` become
   `/api/m/desk/[redacted]…`. The Caddy token class also consumes an encoded `%2F…`, as it does today.
5. **Encoded invitation, new alternative (one more capture group, so the replacement gains `${7}`):**
   `(%(?:25)*2F(?:api%(?:25)*2Finvitations|invite)%(?:25)*2F)(?:[^%/?#&]|%[0-9A-Fa-f][0-9A-Fa-f])+`.
   Over in Caddy: without lookahead the match runs on to the next literal `&`/`#`. For example
   `%2Finvite%2F<T>%2Faccept&a=b` becomes `%2Finvite%2F[redacted]&a=b`.
6. `/install/<t>` except `/install/app/` (already in the Caddyfile).
7. `?|&` keys `token`, `code`, `invite`, `pairing_code`/`pairing-code`/`pairingcode`, `sig`, `exp`: the value.
8. `/api/hooks/<id>/<secret>`: the secret segment.

Both new pieces contain no `\` and no `{digit`, so they pass the existing "keeps braces and backslashes out" test.
The literal `/` must stay literal inside RE2 classes, as it is today.

## 7. Risks

- **Regex cost:** the alternatives in each `+` loop are disjoint (a literal class compared with `%` plus a
  lookahead), so there is no catastrophic backtracking. The lookaheads are bounded by the URL length.
- **Behaviour change:** only the readability of `/api/m/desk/not-now` and of a bare `undo`. Nothing that was redacted
  becomes visible.
- **Size:** about 10 changed lines in `app.ts`, plus about 80 lines of tests. Small.
