# GWP-539: sign-in tokens in benchmark output, and the last log gaps

Target branch: `development`. Areas: `apps/runner` (benchmark secret scan), `apps/server` (`redactUrl`),
`deploy/Caddyfile` (proxy log filter) and `docs/SELF-HOSTING.md` (copy of the filter line).

## 1. Questions

1. With the default Claude sign-in, can a Claude access or refresh token in the maintenance benchmark output be kept and
   copied to the request folder? How do we add the on-disk sign-in tokens to the values the scan already matches?
2. Which URL forms still get past `redactUrl` and the Caddy `request>uri` filter: query keys with percent-encoded letters,
   and an invitation link in a partly encoded `next=`? What rule closes them in both places so they stay the same?

## 2. Findings

### 2.1 Benchmark scan (Part 1)

- `runner.ts:2936` builds `secretValues()` from `resolveClaudeCredential(...)`: only a configured OAuth token or API
  key. With the default sign-in (the machine login in `~/.claude/.credentials.json`) the list is empty.
- `scanOutput(dir, secrets)` (`maintenance/secret-scan.ts`) withholds a file when a needle matches. A needle is a known
  value of 8 or more characters, plus its base64 and base64url forms. It also withholds when a registered secret matches
  (`redact`). If only a secret shape matches (`redactSecretShapes`), the file is **flagged and kept**. That has been the
  rule since GWP-532.
- Real Claude tokens look like `sk-ant-oat01-…` and `sk-ant-ort01-…`, so they only match the `sk-` shape. **Today a
  leaked real token is flagged, kept and copied to the request folder.** That is the bug.
- The harness runs with `HOME` set to the real home (`benchEnv`), so the Claude Code it starts uses the main machine
  login. It can also read the other accounts' config folders (`~/.claude-gw-<key>`).
- Where the sign-ins live (`adapters/claude-accounts.ts`):
  - `ClaudeAccount.canonicalFile()`: main is `<home>/.claude/.credentials.json`; a `config_dir` account is
    `<configDir>/.credentials.json`; a `token` account has no file.
  - `ClaudeAccount.credential()`: main is `mainCredential()` (the same `resolveClaudeCredential`, read from the fresh
    config); a `token` account is its token or key from `secrets/claude-accounts/<key>.json`.
  - File shape: `{ claudeAiOauth: { accessToken, refreshToken, expiresAt, … }, mcpOAuth?: {…} }`.
    `readCredentials(path)` in `adapters/claude-auth.ts:109` already returns `null` when the file is missing,
    unreadable, not JSON or not an object, and never throws.
- `BenchmarkService.finish` (`maintenance/benchmark.ts:472`) calls `this.d.secretValues()` inside the scan's `try`. A
  throw there sets `withheld = 0` and skips the copy (fail closed). That is safe, but it changes behaviour, so the new
  reader must never throw.
- **A second leak path:** `status()` returns the last 50 console lines (`tail`, `benchmark.ts:593`), filtered only by
  `redactSecrets` (the registry plus shapes). A shapeless token would go through to the shift unchanged, and a real
  `sk-ant-…` token is only masked by the shape rule. Criterion 4 covers "benchmark output", so the tail must hide the
  known values too.
- **Token rotation:** an OAuth refresh rotates both tokens and rewrites the file. If Claude Code refreshes during a run,
  the old values are gone from the file by the time `finish` runs. Reading only at scan time misses them.

### 2.2 URL redaction (Part 2)

I checked the current code against the new forms in scratch. I used the same JS emulation of the Caddy rule that
`deploy-proxy-config.test.ts` uses (`uriRule()`).

| Input | `redactUrl` today | Caddy today |
|---|---|---|
| `/x?%74oken=FAKE`, `t%6Fken=`, `%63ode=`, `invit%65=`, `pairing%5Fcode=`, `pairing%5fcode=` | kept (leak) | kept (leak) |
| `/login?next=%2Finvite/FAKE` | kept (leak) | kept (leak) |
| `/login?next=/invite%2FFAKE` | kept (leak) | kept (leak) |
| `/login?next=%2Finvite%2FFAKE` (fully encoded, GWP-514) | redacted | **kept (leak)** |
| `/api/m/desk/undo/<t>` (GWP-514) | redacted | **`/api/m/desk/[redacted]/<t>` (leak)** |
| `/login?next=%25252Fm%25252Fdesk%25252F<t>` (GWP-514, deep encoding) | redacted | **kept (leak)** |
| `/x?postcode=1&barcode=2` | readable | readable |

The bold rows are an existing gap. GWP-514 section 6 gave the Caddy rule list (encoded invitation alternative, desk
`undo/` and `%(?:25)*2F` at any depth), but the Caddyfile never got those two items. The card's "both places behave the
same" and "shared list" requirements cannot hold unless this card adds them too. They use the same mechanism as the
mixed `next=` fix, so they cost almost nothing extra.

Today only `sig` and `exp` accept encoded key letters (GWP-515). `token|code|invite|pairing[_-]?code` accept only the
literal letters, and the separator is only a literal `_` or `-`.

## 3. Options

### 3.1 Where the sign-in values are built

| Option | Verdict |
|---|---|
| A. New `ClaudeAccountRegistry.signInValues()`: for every account, `credential()` token or key, plus the access and refresh token of its `canonicalFile()`. `runner.ts` passes `() => this.claudeAccounts.signInValues()`. | **Chosen.** It covers main, config-dir and token accounts, with one owner of "where a sign-in lives", and it can be unit tested with a fixture home. |
| B. Read only `~/.claude/.credentials.json` in `runner.ts` | Misses the additional accounts the card names, and the read cannot be tested without starting the runner. |
| C. Pass a credentials path into `BenchmarkService` and read it there | Moves sign-in knowledge into the maintenance module. Rejected. |

Rotation: **snapshot at start + read again at finish** (the union of both). It is in memory only, never saved. It
catches a refresh during the run at almost no cost. Reading only at finish leaves that window open.

### 3.2 Regex shape

| Option | Verdict |
|---|---|
| A. Per letter `(?:t\|%(?:25)?[57]4)`, the same form as the existing `sig`/`exp` rule. Separator `(?:[_-]\|%(?:25)?(?:5F\|2D))?`. `code` is shared: `(?:pairing SEP)?code`. One combined key rule. | **Chosen.** It is plain RE2 (no backslash, no `{digit`), it matches the GWP-515 style, and it has been checked against every existing case. |
| B. Decode the URL, then match | Changes bytes of parts that are not secret, and Caddy cannot do it (GWP-514 rejected this). |
| C. Match any `%XX` in the key position | Redacts any key that has an encoded byte. Too broad, and `/install/app/x%20y.deb`-style URLs drift. |

Mixed `next=`: widen the encoded-invitation rule so that each separator around `invite` / `api/invitations` is
`(?:/|%(?:25)*2F)`, literal or encoded in any mix. The existing all-literal `/invite/<t>` path rule stays first and
unchanged. When the widened rule later meets `/invite/[redacted]`, it only rewrites `[redacted]` to itself.

## 4. Design

### 4.1 Part 1: runner

**`apps/runner/src/adapters/claude-auth.ts`**: add a reader next to `readCredentials`:

```ts
/** The model login's access and refresh token (non-empty strings only); none when the doc or entry is missing. Never logged. */
export function loginTokens(doc: CredentialsDoc | null): string[] {
  const o = doc?.claudeAiOauth;
  if (!isObj(o)) return [];
  return [o.accessToken, o.refreshToken].filter((v): v is string => typeof v === 'string' && v.length > 0);
}
```

**`apps/runner/src/adapters/claude-accounts.ts`**: add a method to `ClaudeAccountRegistry`:

```ts
/**
 * Every sign-in value of this workstation's Claude accounts right now, for the benchmark output scan only: each
 * account's token or key, and the access and refresh token in its credentials file (main: ~/.claude/.credentials.json;
 * a config-dir account: its own). Read fresh at each call; a missing, unreadable or malformed file adds nothing. Never
 * throws, never logs.
 */
signInValues(): string[] {
  const out = new Set<string>();
  let accounts: ClaudeAccount[] = [];
  try { accounts = this.list(); } catch { accounts = [this.main]; }
  for (const a of accounts) {
    try {
      const c = a.credential();
      if (c.oauthToken) out.add(c.oauthToken);
      if (c.apiKey) out.add(c.apiKey);
    } catch { /* no configured credential readable: nothing */ }
    const f = a.canonicalFile();
    if (f) for (const v of loginTokens(readCredentials(f))) out.add(v);
  }
  return [...out];
}
```

Also extend the module comment ("Nothing here logs, returns or sends a token value") with an exception for
`signInValues`. It returns values, but only to the in-process scan.

**`apps/runner/src/runner.ts:2936`**: replace the body:

```ts
secretValues: () => this.claudeAccounts.signInValues(),
```

Main's `credential()` already holds what `resolveClaudeCredential` gave before, now read from `freshConfig()`, so
nothing is lost. `resolveClaudeCredential` stays imported, because line 1178 uses it.

**`apps/runner/src/maintenance/benchmark.ts`**:

- `Live` gains `startValues: string[]`. In `start()`, just before the spawn:
  `let startValues: string[] = []; try { startValues = this.d.secretValues(); } catch { /* none */ }`.
  It is never put on `job`, never saved, never logged.
- In `finish()`: `scanOutput(job.out, [...live.startValues, ...this.d.secretValues()])` (inside the existing `try`).
- In `status()`: mask the known values in the tail before `redactSecrets`. Use a new export from `secret-scan.ts`:

```ts
/** `text` with every known value (and its base64 forms) replaced by `***`; for the live console tail. */
export function maskKnown(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const n of needles(secrets).sort((a, b) => b.length - a.length)) out = out.split(n).join('***');
  return out;
}
```

  and `tail: tail.map((l) => redactSecrets(maskKnown(l, values)))`, where `values` is
  `[...(live?.startValues ?? []), ...safeValues()]`. `safeValues` is the `secretValues()` call in a try. Read the values
  once per `status()` call, not once per line.
- Update the `secretValues` doc comment in `BenchmarkDeps`: "every Claude sign-in value (configured token or key, and the
  access and refresh token on disk), read in the runner's process for the scan only (never written)".

What the change does not do: it does not read the macOS keychain (on macOS the machine login has no file, so the list
stays as it is today), and it does not read `mcpOAuth` plugin tokens (outside the card; see section 7). It does not
change `redact.ts` or the shape rules.

### 4.2 Part 2: `redactUrl` (`apps/server/src/app.ts`)

1. Replace `ENCODED_INVITATION_TOKEN` with a mixed-separator rule. The token class is unchanged (it stops at an encoded
   or literal `/ ? # &`):

```ts
/** An invitation link inside a `next=` value, its `/` literal or percent-encoded (at any depth) in any mix. */
const INVITATION_IN_NEXT =
  /((?:\/|%(?:25)*2F)(?:api(?:\/|%(?:25)*2F)invitations|invite)(?:\/|%(?:25)*2F))(?:[^%/?#&\s]|%(?!(?:25)*(?:2F|3F|23|26))[0-9A-Fa-f]{2})+/gi;
```

   It keeps the same place in the chain (right after the literal `/invite/` rule).

2. Merge the two query rules (`token|code|invite|pairing…` and `sig|exp`) into one `QUERY_SECRET`, with every key letter
   optionally encoded. Build it from a small helper, so the 1.5 kB literal is not typed by hand:

```ts
/** A key letter as it is or percent-encoded once or twice, either case: `t` -> `(?:t|%(?:25)?[57]4)`. */
const keyLetter = (c: string): string => {
  const hex = c.charCodeAt(0).toString(16).toUpperCase(); // lower-case letter: 6x or 7x
  return `(?:${c}|%(?:25)?[${Number(hex[0]) - 2}${hex[0]}]${hex[1]})`;
};
const keyWord = (w: string): string => [...w].map(keyLetter).join('');
const KEY_SEP = '(?:[_-]|%(?:25)?(?:5F|2D))?';
/** The query keys whose value is a secret, also with letters, the separator, `?`, `&` or `=` percent-encoded. */
const QUERY_SECRET = new RegExp(
  `((?:[?&]|%(?:25)?(?:3F|26))(?:${keyWord('token')}|${keyWord('invite')}|(?:${keyWord('pairing')}${KEY_SEP})?${keyWord('code')}|${keyWord('sig')}|${keyWord('exp')})(?:=|%(?:25)?3D))[^&#\\s]*`,
  'gi',
);
```

   (The builder may write the helper differently. The output must be exactly the key text in 4.3, and a unit test
   compares the two: see 4.4, test S3.) Then `.replace(QUERY_SECRET, '$1[redacted]')` takes the place of the two old
   replaces. Update the `redactUrl` doc comment: "Query secrets are also found with letters of the key, its `_`/`-`, or
   the `?`, `&`, `=` percent-encoded; an invitation link in a `next=` with its `/` encoded in any mix."

### 4.3 Part 2: `deploy/Caddyfile` and `docs/SELF-HOSTING.md`

Replace the `request>uri` line with this one, checked in scratch against every existing and new case. It has seven
groups: desk widened (group 3), new invitation-in-next (group 4), query (5), hooks (6), install (7).

```
request>uri regexp "(?i)(/(?:relay|hooks)/in/).*|(/(?:f|api/public/forms|api/invitations|invite|api/auth/password-reset|reset-password|verify-email)/)[^/?#]+|((?:/|%(?:25)*2F)m(?:/|%(?:25)*2F)desk(?:/|%(?:25)*2F)(?:undo(?:/|%(?:25)*2F))?)(?:[A-Za-z0-9_.~-]|%[0-9A-Fa-f][0-9A-Fa-f])+|((?:/|%(?:25)*2F)(?:api(?:/|%(?:25)*2F)invitations|invite)(?:/|%(?:25)*2F))(?:[^%/?#&]|%[0-9A-Fa-f][0-9A-Fa-f])+|((?:[?&]|%(?:25)?(?:3F|26))(?:(?:t|%(?:25)?[57]4)(?:o|%(?:25)?[46]F)(?:k|%(?:25)?[46]B)(?:e|%(?:25)?[46]5)(?:n|%(?:25)?[46]E)|(?:i|%(?:25)?[46]9)(?:n|%(?:25)?[46]E)(?:v|%(?:25)?[57]6)(?:i|%(?:25)?[46]9)(?:t|%(?:25)?[57]4)(?:e|%(?:25)?[46]5)|(?:(?:p|%(?:25)?[57]0)(?:a|%(?:25)?[46]1)(?:i|%(?:25)?[46]9)(?:r|%(?:25)?[57]2)(?:i|%(?:25)?[46]9)(?:n|%(?:25)?[46]E)(?:g|%(?:25)?[46]7)(?:[_-]|%(?:25)?(?:5F|2D))?)?(?:c|%(?:25)?[46]3)(?:o|%(?:25)?[46]F)(?:d|%(?:25)?[46]4)(?:e|%(?:25)?[46]5)|(?:s|%(?:25)?[57]3)(?:i|%(?:25)?[46]9)(?:g|%(?:25)?[46]7)|(?:e|%(?:25)?[46]5)(?:x|%(?:25)?[57]8)(?:p|%(?:25)?[57]0))(?:=|%(?:25)?3D))[^&#]*|(/api/hooks/[^/?#]+/)[^/?#]+|(/install/)(?:[^aA/?#][^/?#]*|a[^pP/?#][^/?#]*|ap[^pP/?#][^/?#]*|app[^/?#]+|ap?(?:[/?#].*)?$|app(?:[?#].*)?$)" "${1}${2}${3}${4}${5}${6}${7}[redacted]"
```

- Paste the same line into `docs/SELF-HOSTING.md:319`. The test "documents the same uri rule in the self-hosting
  access log example" requires the two to be identical.
- Update the header comment (Caddyfile lines 5-16): the desk link `undo/` and any `%25…2F` depth; an invitation link in
  a `next=` with its `/` literal or encoded in any mix; query keys "also with letters of the key, its `_` or `-`, or the
  ?, & and = percent-encoded". Add to the RE2 paragraph two more places where the proxy redacts more: an encoded
  invitation token runs on to the next literal `&`/`#`; the desk rule redacts `/api/m/desk/undo` and `/not-now`.
- Plain RE2: no `\`, no `{digit`, no lookahead. Group order is 1..7, and the replacement lists them all, as the existing
  test requires.

### 4.4 Tests

**Shared URL table**: new file `apps/server/test/fixtures/redact-url-cases.ts`. It is not a `*.test.ts` file, so vitest
does not run it on its own. It exports:

- `URL_PARITY_CASES: Array<[string, string]>`: the existing `PARITY_CASES` (moved out of `deploy-proxy-config.test.ts`)
  plus the new rows below. Both filters must give exactly `expected`.
- `URL_PROXY_OVER_CASES: Array<[string, string, string]>`: `[input, proxy, app]`. The existing `OVER_REDACTED` plus
  the new rows.
- `URL_READABLE: string[]`: unchanged in both. Existing "unchanged in both" rows plus the new ones.
- `URL_APP_CASES`: the GWP-514 `CASES` and `T`/`P`/`U`, moved out of `redact-url.test.ts`. These are exact for
  `redactUrl`; Caddy must remove every fake token (`T`, `P`, `U`, `FAKE`), but some rows over-redact in Caddy.

`redact-url.test.ts` runs `URL_PARITY_CASES` (exact), `URL_PROXY_OVER_CASES` (app column), `URL_READABLE` and
`URL_APP_CASES`. `deploy-proxy-config.test.ts` runs `URL_PARITY_CASES` (exact), `URL_PROXY_OVER_CASES` (proxy column),
`URL_READABLE`, and checks that no fake token is left for `URL_APP_CASES`. One table drives both files, as the card asks.

New parity rows (all checked in scratch, both filters):

```
/x?%74oken=FAKE                          -> /x?%74oken=[redacted]
/x?t%6Fken=FAKE                          -> /x?t%6Fken=[redacted]
/x?t%6fken=FAKE                          -> /x?t%6fken=[redacted]
/x?a=1&to%6B%65n=FAKE&b=2                -> /x?a=1&to%6B%65n=[redacted]&b=2
/x?%54%4F%4B%45%4E=FAKE                  -> /x?%54%4F%4B%45%4E=[redacted]
/x?%74%6f%6b%65%6e=FAKE                  -> /x?%74%6f%6b%65%6e=[redacted]
/x?%63ode=FAKE                           -> /x?%63ode=[redacted]
/x?c%4Fd%45=FAKE                         -> /x?c%4Fd%45=[redacted]
/x?%43%4f%44%45=FAKE                     -> /x?%43%4f%44%45=[redacted]
/x?invit%65=FAKE                         -> /x?invit%65=[redacted]
/x?%69nv%49te=FAKE                       -> /x?%69nv%49te=[redacted]
/x?%69%6e%76%69%74%65=FAKE               -> /x?%69%6e%76%69%74%65=[redacted]
/pair?pairing%5Fcode=FAKE&x=1            -> /pair?pairing%5Fcode=[redacted]&x=1
/pair?pairing%5fcode=FAKE                -> /pair?pairing%5fcode=[redacted]
/pair?pairing%2Dcode=FAKE                -> /pair?pairing%2Dcode=[redacted]
/pair?%70airing_code=FAKE                -> /pair?%70airing_code=[redacted]
/pair?pa%49ring%5Fc%6Fde=FAKE            -> /pair?pa%49ring%5Fc%6Fde=[redacted]
/pair?%50%41%49%52%49%4E%47%5F%43%4F%44%45=FAKE -> /pair?%50%41%49%52%49%4E%47%5F%43%4F%44%45=[redacted]
/x?t%6Fken%3DFAKE                        -> /x?t%6Fken%3D[redacted]
/login?next=%2Fpair%3Fpairing%255Fcode%3DFAKE -> /login?next=%2Fpair%3Fpairing%255Fcode%3D[redacted]
/login?next=%2Fx%3F%2574oken%3DFAKE&a=b  -> /login?next=%2Fx%3F%2574oken%3D[redacted]&a=b
/login?next=%2Fx%26%2563ode%3DFAKE       -> /login?next=%2Fx%26%2563ode%3D[redacted]
/install/app/x.dmg?t%6Fken=FAKE          -> /install/app/x.dmg?t%6Fken=[redacted]
/login?next=%2Finvite/FAKE&a=b           -> /login?next=%2Finvite/[redacted]&a=b
/login?next=%2finvite/FAKE               -> /login?next=%2finvite/[redacted]
/login?next=/invite%2FFAKE&a=b           -> /login?next=/invite%2F[redacted]&a=b
/login?next=/invite%2fFAKE               -> /login?next=/invite%2f[redacted]
/login?next=%252Finvite/FAKE&a=b         -> /login?next=%252Finvite/[redacted]&a=b
/login?next=/invite%252FFAKE&a=b         -> /login?next=/invite%252F[redacted]&a=b
/login?next=%2Finvite%2FFAKE&a=b         -> /login?next=%2Finvite%2F[redacted]&a=b
/login?next=%252Finvite%252FFAKE&a=b     -> /login?next=%252Finvite%252F[redacted]&a=b
/login?next=%25252Finvite%25252FFAKE&a=b -> /login?next=%25252Finvite%25252F[redacted]&a=b
/login?next=/invite/FAKE&a=b             -> /login?next=/invite/[redacted]          (existing path rule takes the rest, both)
/signup?next=%2Fapi/invitations%2FFAKE&a=b -> /signup?next=%2Fapi/invitations%2F[redacted]&a=b
/signup?next=/api%2Finvitations/FAKE     -> /signup?next=/api%2Finvitations/[redacted]
/login?next=%2Finvite/FAKE/accept        -> /login?next=%2Finvite/[redacted]/accept
/api/m/desk/undo/FAKEUNDO                -> /api/m/desk/undo/[redacted]
/API/M/DESK/UNDO/FAKEUNDO?x=1            -> /API/M/DESK/UNDO/[redacted]?x=1
/login?next=%2Fapi%2Fm%2Fdesk%2Fundo%2FFAKEUNDO&a=b -> /login?next=%2Fapi%2Fm%2Fdesk%2Fundo%2F[redacted]&a=b
/login?next=%25252Fm%25252Fdesk%25252FFAKE&a=b -> /login?next=%25252Fm%25252Fdesk%25252F[redacted]&a=b
```

New proxy-over rows `[input, proxy, app]`:

```
/login?next=/invite%2FFAKE%3Fx%3D1&a=b  | /login?next=/invite%2F[redacted]&a=b | /login?next=/invite%2F[redacted]%3Fx%3D1&a=b
/login?next=/invite%2FFAKE%2Faccept&a=b | /login?next=/invite%2F[redacted]&a=b | /login?next=/invite%2F[redacted]%2Faccept&a=b
/api/m/desk/undo                        | /api/m/desk/[redacted]               | /api/m/desk/undo
/api/m/desk/undo/                       | /api/m/desk/[redacted]/              | /api/m/desk/undo/
/api/m/desk/not-now                     | /api/m/desk/[redacted]               | /api/m/desk/not-now
```

New readable rows (unchanged in both):

```
/x?postcode=1&barcode=2   /x?post%63ode=1   /x?%70ostcode=1   /x?codes=1   /x?tokens=1   /x?invitee=1   /x?pairing=1
/x?zipcode=1&%62arcode=2  /x?a=%2574        /x?q=t%6Fken      /x?pairing__code=1
/login?next=%2Finvite     /login?next=/invite   /login?next=/invite%2F   /login?next=%2Finvite/
/api/platform/invitations/abc   /login?next=%2Fplatform%2Finvitations%2Fabc   /login?next=/inviter%2Fabc
/install/app/linux.sh     /install/app/x?y=1    /x?q=100%25   /x?q=%2
```

Server tests to add or keep:

- S1 `redact-url.test.ts`: the loops above. Also keep the "raw, once- and twice-encoded token" check over `URL_APP_CASES`.
- S2 `deploy-proxy-config.test.ts`: the loops above. The existing "lists every capture group", "keeps braces and
  backslashes out" and SELF-HOSTING tests stay, and they check the new line.
- S3 (one assertion in `deploy-proxy-config.test.ts`): the Caddy line contains the key alternation text that
  `redactUrl` builds. Export `QUERY_SECRET` from `app.ts`, or compare against a fixed string in the fixture file, so a
  typo in one place shows as a test failure and not only as a missed case.

**Runner tests**:

- R1 `claude-accounts.test.ts`: `signInValues()` with a fixture home (`tmp()`). Main's `.claude/.credentials.json` holds
  `claudeAiOauth.{accessToken, refreshToken}` = `ACCESS`, `REFRESH`; a `config_dir` account `work` has its own file with
  `WORK_ACCESS`/`WORK_REFRESH`; a `token` account has a stored token. All five values are returned once each. Then: no
  file → `[]` (with `mainCredential: () => ({ authMode: 'default' })`); file `not json`, `[]`, `{"claudeAiOauth":"x"}`,
  `{"claudeAiOauth":{"accessToken":5,"refreshToken":""}}` → `[]`; a file with mode 000 → `[]` (skip when
  `process.getuid?.() === 0`). Rewriting the file changes the result on the next call (no cache).
- R2 `maintenance-benchmark.test.ts`: `setup()` gains `secretValues?: () => string[]`. A new `describe('sign-in tokens
  on disk')` builds a real `ClaudeAccountRegistry` over a fixture home with `authMode: 'default'` and
  `accounts: () => []`, and passes `secretValues: () => reg.signInValues()`. The fixture tokens must not match any shape.
  Use e.g. `const ACCESS = ['fix', 'acc', 'Q7m2Lx9Vw4Zp8Rt'].join('-')` and `REFRESH = ['fix', 'ref', 'H3k8Nt5Yb1Cq6Ws'].join('-')`,
  and write them as plain text or under a JSON key that is not `token|secret|password|…`. First assert
  `scanOutput(d, [])` on such a file gives `withheld: []` and `flagged: []`, which proves the test goes through the
  needle path and not the shape path.
  - (a) access token in `samples/a/events.jsonl` with a request folder: `withheld: 1`; the copy has
    `events.jsonl.withheld.txt` and no `events.jsonl`; other files are copied. Criterion 1.
  - (b) the same with the refresh token, and with its base64 form. Criterion 2.
  - (c) rotation: the file holds `ACCESS` at start; before `exit`, rewrite it with new values; the output holds the old
    `ACCESS` → still withheld (start snapshot).
  - (d) no credentials file, and a malformed file (`{"claudeAiOauth":`): the run completes (`state: completed`), a
    file with `Bearer placeholder-token-value` is flagged and kept and copied as before, and `withheld: 0`. Criterion 3.
  - (e) no leak, in each of (a)-(c): the child writes `ACCESS` to stdout. `JSON.stringify(t.logs)`,
    `JSON.stringify(t.notes)`, `JSON.stringify(await svc.status(...))` (includes the tail), the file
    `<dataDir>/maintenance/benchmark-jobs.json`, and every file under `out/` and the request-folder copy must not contain
    `ACCESS`, `REFRESH` or their base64/base64url forms. Criterion 4. Take the status while the run is still live, so
    the tail is filled, and once more after the end.
  - (f) keep every existing GWP-532 test unchanged. Criterion 9.
- R3 `secret-scan` unit (same file): `maskKnown` replaces the value and its base64 forms, and leaves short values
  (under 8 characters) alone.

## 5. Acceptance criteria → design

| Criterion | Design | Test |
|---|---|---|
| Access token sample withheld, not copied, default sign-in | 4.1 `signInValues` (file tokens) → `secretValues` → `scanOutput` needles | R2a, R1 |
| Refresh token likewise | same | R2b, R1 |
| Missing, unreadable or malformed file: completes, pattern-only as before, no content in errors | `readCredentials` returns null; `loginTokens` returns `[]`; `signInValues` never throws, never logs | R1, R2d |
| No log, error, output, request folder or snapshot holds the token | needles withhold the files; `maskKnown` on the status tail; values only in memory (`Live.startValues`) | R2e, R3 |
| `redactUrl`: encoded letters or `_`, upper- and lower-case hex | 4.2 `QUERY_SECRET` | S1 |
| `redactUrl`: `next=%2Finvite/<t>` and `next=/invite%2F<t>` | 4.2 `INVITATION_IN_NEXT` | S1 |
| Caddyfile: the same forms, the same table | 4.3 line; shared fixture | S2, S3 |
| Earlier forms still redacted; `/install/app/` and plain URLs readable | All existing cases pass in scratch; readable rows | S1, S2 |
| Runner and server suites pass | — | builder runs both (unit only) |

## 6. Risks

- **Caddy must still load.** No Caddy or Go binary was available in this design shift. Each earlier Caddyfile card
  (GWP-354, GWP-515) had `caddy validate` and `caddy adapt` run on devbox with the proxy image
  (`media/Dockerfile --target proxy`, Caddy 2.11.9). The test stage must do the same before merge. The pattern uses only
  constructs the current line already uses (`(?:25)*`, classes, `(?i)`).
- **RE2 and JS differ.** The tests use JS. The pattern has no lookahead, backreference or lazy quantifier, and Go's
  leftmost-first alternation gives the same match as JS here, as it does for the current rule.
- **Over-redaction in the proxy** grows a little (the five rows in `URL_PROXY_OVER_CASES`). It only hides more, never
  less, and the header comment documents it.
- **`signInValues` calls `list()`, which calls `refresh()`.** That re-reads the accounts config and may write the small
  state file. The runner's tick already does this; it is harmless here.
- **Values in memory.** `Live.startValues` lives in the runner process for the length of a run. It is the same trust
  level as the credentials the runner already holds. Never put it on `BenchmarkJob` (that object is saved to
  `benchmark-jobs.json`).
- **macOS.** The machine login lives in the keychain there, so there is no file and no extra values (the same as today).
  The benchmark runs on Linux workstations in practice.

## 7. Out of scope / follow-ups

- `apps/runner/src/vaults/sync.ts` `redactUrl` (git clone URL), per the card.
- The Guildwise-Cloud mirrors (Cloud `deploy/Caddyfile`, hosted nginx access log): the same forms and the two GWP-514
  Caddy gaps probably apply there. A separate Cloud card is for the manager to open.
- `mcpOAuth` plugin tokens in the same credentials files are not added as known values. Suggested as a backlog item.
