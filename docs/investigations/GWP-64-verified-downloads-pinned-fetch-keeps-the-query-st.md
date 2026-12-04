# Pinned fetch: keep the query string on redirect hops

## Question

`aom fetch-pinned` cannot download a GitHub release asset. `github.com/<o>/<r>/releases/download/<tag>/<file>` answers 302 to
`objects.githubusercontent.com` (or `release-assets.githubusercontent.com`) with a short-lived signed query string
(`?X-Amz-Algorithm=…&X-Amz-Signature=…` or `?sp=…&sig=…`). The runner drops that query, the asset host answers 403, and
the call fails with exit 4. What is the smallest fix that keeps every verification rule in place, and how is it tested?

## Findings

All line numbers refer to `apps/runner/src/toolchain/pinned-fetch.ts` at base `409b4496`.

1. **The cause.** `getOnce` (line 225) builds the request with `path: url.pathname` (line 246). Every hop, including a
   redirect target, is requested without its `search`. That is the whole defect.
2. **The initial URL is already guarded elsewhere.** `fetchPinned` runs `checkFetchUrl` (`pinned-keys.ts:197`) on `--url`,
   `--sig`, `--checksums` and `--checksums-sig` before anything is downloaded (lines 526-529). It refuses `u.search`, `u.hash`
   and any raw `?`/`#` with "a URL with a query or a fragment is refused" (exit 5). So `getOnce` only ever sees a query on a
   redirect target. Changing `getOnce` cannot loosen the rule for initial URLs. Pinned key URLs (`keyUrl`) are checked by
   the list schema, which also refuses a query.
3. **Redirect handling** (`proxiedDownload`, lines 264-283) already does what the card asks:
   - it resolves a relative `Location` against the current URL (`new URL(location, current)`),
   - it refuses a non-https target and a target with user info (exit 5),
   - it stops after `maxRedirects` (default 5) with "more than 5 redirects" (exit 4).
4. **The host allowlist on redirect targets** is enforced today only by the per-call egress proxy. `tunnel()` sends
   `CONNECT host:port`. The proxy checks it with `hostAllowed(host, fetchAllowHosts(list))` (`sandbox/egress-proxy.ts:160`)
   and answers 403, which `tunnel()` turns into `PinnedFetchError('refused', "the host X is not allowed by the runner's fetch
   rules")`. No TCP connection is opened to a refused host, so nothing is requested from it. `fetchAllowHosts` adds
   `GITHUB_ASSET_HOSTS` (`release-assets.githubusercontent.com`, `objects.githubusercontent.com`, `codeload.github.com`)
   when the list contains a `github.com` prefix (`box/egress-allow.ts:92-108`).
5. **Verification is unaffected.** The digest, signature and checksum checks run on the bytes in the quarantine file after
   `proxiedDownload` returns (lines 628-672). They do not depend on the request path. On any failure the `finally` block
   removes the quarantine folder (line 704), and `--out` is written only after verification passes (line 674). A digest
   mismatch therefore leaves no file anywhere.
6. **Places where the query could leak once it is sent:**
   - `Fetched.finalUrl = current.href` (line 346) would now contain the signed query. Nothing reads it today
     (`grep finalUrl` finds only the definition and this assignment), but it is a trap for later code.
   - The error texts use `current.hostname` / `current.pathname` (lines 237, 252, 275, 278, 288) and `tunnel()` uses the
     host only. None of them includes the query today. They must stay that way.
   - The fetch note, `logs/fetch-pinned.jsonl` and the CLI body report `req.url` (the initial URL, which has no query) and the
     signature or checksum URL (also query-free). Neither `Runner.fetchPinned` (`runner.ts:4253`) nor
     `ShiftSupervisor.fetchPinnedRpc` (`supervisor.ts:3019`) sees a redirect URL, so neither changes.
   - The egress proxy sees only `CONNECT host:port`. The path and query travel inside TLS, so the proxy never logs them.
7. **Signature, checksum and key downloads use the same code.** `small()` (line 609) calls `proxiedDownload` for `.asc`/
   `.minisig`, `SHA256SUMS` and `keyUrl`. GitHub serves those as release assets too, so the same fix covers them.
8. **The test harness** (`apps/runner/test/fetch-pinned.test.ts`) runs one HTTPS server with a throwaway CA. Its routes are
   keyed by the exact `req.url`, which is path plus query. The proxy hook resolves every name to 127.0.0.1. The server
   certificate's SANs are `files.test`, `evil.test` and `keys.test` (line 93). The existing case "refuses a redirect … to a host
   the list does not allow" (line 545) and "follows a redirect … but not forever" (line 555) already cover the foreign host
   and the hop limit. Because routes match on the exact `req.url`, a route registered with its query is only hit when the
   query arrives. A test with such a route fails (404, exit 4) on today's code and passes after the fix.

## Options

| | Option | Effect | Verdict |
|---|---|---|---|
| A | `path: url.pathname + url.search` in `getOnce` only | Minimal; the initial URL cannot carry a query (finding 2) | Fixes the bug |
| B | A, plus an explicit host check on each redirect target in `proxiedDownload` before `getOnce`, using the same `hostAllowed` and `fetchAllowHosts` the proxy uses | Defence in depth: a foreign target is refused before any CONNECT, with the same message and exit 5. It does not rely on the proxy alone | **Recommended** |
| C | Pass the query only for hosts in `GITHUB_ASSET_HOSTS` | Special-cases one publisher. Other CDNs that sign redirects (S3, GCS, Azure) would still fail. It adds nothing to safety, because the host allowlist and the digest already bound what is trusted | Rejected |
| D | Allow a query on the initial URL as well | Against the card and the trust model (prefix matching ignores the query) | Rejected |

## Recommendation and design

Option B, plus one redaction helper. Expect about 30 lines of product code, 120-150 lines of tests and a few doc lines.

### `apps/runner/src/toolchain/pinned-fetch.ts`

1. **Redaction helper** (module level, near `dirOf`):
   ```ts
   /** A URL as messages, notes and logs may show it: scheme, host, port and path. Never the query (signed links are credentials). */
   const shown = (u: URL): string => `${u.origin}${u.pathname}`;
   ```
2. **`getOnce`**: send the query.
   ```ts
   // a redirect target keeps its query (a signed CDN link needs it); the initial URL never has one (checkFetchUrl refuses it)
   path: `${url.pathname}${url.search}`,
   ```
   `url.search` is `''` when there is no query (also for a bare trailing `?`). The fragment is never sent. Do not touch the
   `host` header, the ALPN, the CA or the tunnel.
3. **`Hop`**: add `allowHosts?: readonly string[]`. In `fetchPinned`, set it on `hop` from the same `fetchAllowHosts(list)`
   value passed to `startProxy`. Compute it once into a `const allowHosts`, then use it for both.
4. **`proxiedDownload` redirect branch**: after the https and user-info checks and before `current = next`:
   ```ts
   if (o.allowHosts && !hostAllowed(next.hostname, o.allowHosts))
     throw new PinnedFetchError('refused', `the host ${next.hostname} is not allowed by the runner's fetch rules`);
   ```
   Import `hostAllowed` from `../sandbox/egress-proxy.ts` (it is already exported, and that module is already imported for
   `startEgressProxy`). The message matches `tunnel()`'s 403 text, so the existing `/not allowed/` test assertion holds. The
   proxy check stays: it also enforces the port and public addresses. `allowHosts` is optional, so a direct caller of
   `proxiedDownload` without it keeps today's behaviour.
   Leave the first hop alone. It is already covered by `checkFetchUrl` plus the key/checksum prefix rules and by the proxy.
5. **`finalUrl`**: set it to `shown(current)` instead of `current.href`, so the signed query never escapes `getOnce`.
6. **Messages**: keep using `hostname`/`pathname` in every message (as today). Do not add `href`, `next.toString()` or the
   raw `Location` header to any message. Do not change the "redirects to a non-https URL" and "bad address" messages: they
   name only `current.hostname`.

No other module changes. The callers in `runner.ts` and `supervisor.ts`, `pinned-keys.ts`, the CLI and the pins stay as they
are; the pin values belong to GWP-65.

### Tests (`apps/runner/test/fetch-pinned.test.ts`)

Harness changes:
- Extend the SAN line (line 93) with `DNS:github.com,DNS:objects.githubusercontent.com`.
- In the server handler, record every request: `seen.push({ host: req.headers.host, url: req.url })`. Clear the array per test.
- Add a list for these cases. Use a checksum source with the prefix `https://github.com:${port}/o/r/releases/download/v1/`.
  `fetchAllowHosts` then implies `objects.githubusercontent.com`, as in production. Use `parsePinnedList(…, { allowPorts:
  true })` like `listOf`. Checksum mode needs no gpg, so put these cases in a `baseDescribe` block.

New cases (test plan numbers in brackets):
1. **[1] Redirect with a signed query.** `/o/r/releases/download/v1/tool.bin` → 302 →
   `https://objects.githubusercontent.com:${port}/gh/tool.bin?X-Amz-Signature=SECRET1&X-Amz-Expires=300`, and the same for
   `SHA256SUMS` (whose entry is the real sha256 of the body). Register the routes with the query, so a request without it gets
   404. Expect `ok: true`, `file.sha256` equal to the body's sha256 and `seen` to hold the full `…?X-Amz-Signature=SECRET1…`
   with host `objects.githubusercontent.com:<port>`.
2. **[2] Initial URL with a query is refused.** `?x=1` on `--url` and on `--checksums`: `status: 'refused'`, exit 5, reason
   contains "a URL with a query or a fragment is refused". The existing case at line 537 already covers `--url`; add the
   checksum URL. `seen` stays empty.
3. **[3] Foreign host.** Redirect to `https://evil.test:${port}/x?sig=SECRET3`: refused, exit 5, `/not allowed/`. No `seen`
   entry has host `evil.test`. With the new pre-check this holds even when the stand-in proxy is used.
4. **[4] Wrong digest after a query redirect.** As in case 1, but the `SHA256SUMS` entry is another hash. Pass `out:
   join(outDir, 'bad.bin')`. Expect `verification_failed`, exit 3, no sha256 in the body (the existing `failed()` helper), the
   `--out` file absent, and `quarantineRoot` empty.
5. **[5] Relative Location with a query.** `Location: /gh/rel.bin?sig=SECRET5` from `github.com`. Expect success and a `seen`
   entry with host `github.com:<port>` and url `/gh/rel.bin?sig=SECRET5`. The route only answers with the query.
6. **[6] No query in error text.** A query redirect whose target answers 403 gives exit 4, and
   `JSON.stringify(body)` does not contain `SECRET` or `?`. Also check that the reason of cases 3 and 4 does not contain
   `SECRET`.
7. Keep "follows a redirect …, but not forever" (hop limit) and "refuses a redirect to http" as they are.

`aom-cli-fetch-pinned.test.ts` and `fetch-pinned-supervisor.test.ts` need no change and must still pass. Run
`pnpm --filter @aom/runner exec vitest run test/fetch-pinned.test.ts test/aom-cli-fetch-pinned.test.ts
test/fetch-pinned-supervisor.test.ts`. They are unit tests: they need a local HTTPS server and `openssl`, but no network.

### Docs

- `docs/RUNNER.md`, section "Pinned upstream files", **Network** bullet: replace the last sentence with:
  "Only `https://` URLs are accepted, and a URL given to the command may not have a query or a fragment. Redirects are
  followed only to `https://`, at most 5. Each target host must be on the allow-list and is reached again through the proxy.
  A redirect target keeps its query (GitHub release assets redirect to a signed `objects.githubusercontent.com` link).
  Messages, card notes and logs name only the host and path of a target, never its query."
- `apps/runner/README.md` (paragraph after the verb table, line ~102): one sentence: "Redirect targets keep their query
  string (signed CDN links); the URLs you pass may not have one."
- `CHANGELOG.md` `[Unreleased]` → `### Fixed`: "`aom fetch-pinned` keeps the query string of a redirect target, so GitHub
  release assets (signed `objects.githubusercontent.com` links) download and verify. URLs passed to the command still may not
  carry a query, every redirect host is still checked against the allow-list, and the signed query never appears in messages
  or logs."

## Acceptance criteria → design

| Criterion | Where |
|---|---|
| A GitHub release asset whose redirect has a signed query downloads and its sha256 is verified | `getOnce` path + search; test 1 (route matched only with the query) |
| An initial URL with a query is refused with the same error | `checkFetchUrl` is unchanged; test 2 |
| A redirect to a host outside the allowlist is refused and nothing is fetched from it | New pre-check in `proxiedDownload` plus the proxy 403; test 3 (`seen` has no `evil.test`) |
| A query redirect with the wrong digest fails and leaves no file | Verification is unchanged, quarantine is removed and `--out` is written only after success; test 4 |
| A relative Location with a query is resolved against the previous URL and keeps its query | `new URL(location, current)` (unchanged) + path + search; test 5 |
| The existing fetch-pinned tests still pass | No API or message change; the pre-check uses the same message as the proxy refusal |
| Docs | RUNNER.md Network bullet, README sentence, CHANGELOG |

## Risks

- **Leaking a signed link.** This is the only new exposure. It is mitigated by `shown()`/`finalUrl` and by test 6. A
  reviewer should check that no new message uses `href` or the raw `Location`.
- **Allowlist semantics drift.** The pre-check reuses the proxy's own `hostAllowed` and the same `fetchAllowHosts` value, so
  the two checks cannot disagree. The proxy also stays in place.
- **URL normalisation.** WHATWG `URL` keeps existing `%XX` escapes in the query, so a signed query is sent byte for byte. It
  only escapes characters that are not valid in a query, and signing services do not emit those.
- **Out of scope (group verified-downloads):** the Chromium pins, the `ensure.ts` lockfile gap and the `e2e/README.md` step
  are GWP-65; the PDF renderer is GWP-66. GWP-65 should depend on this card.
