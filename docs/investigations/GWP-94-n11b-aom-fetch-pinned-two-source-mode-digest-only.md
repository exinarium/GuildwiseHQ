# Two-source mode for `aom fetch-pinned` (digest only when two allow-listed hosts agree)

## Question

Some upstreams publish no detached signature and no checksum file: Chrome for Testing (`storage.googleapis.com/chrome-for-testing-public/`) and its Playwright mirror (`cdn.playwright.dev/builds/cft/`) are two examples. `aom fetch-pinned` refuses every request that has neither `--sig` nor `--checksums`. Until now the digests of those zips had to be computed by hand outside the sandbox. How should `aom fetch-pinned` get the same file from two independent allow-listed hosts and report the SHA-256 only when they agree, with an audit note, without pinning anything and without weakening the existing modes?

Scope: this design covers only the fetch-pinned path (`toolchain/pinned-fetch.ts`, `toolchain/pinned-keys.ts`, the CLI, the supervisor RPC, the runner wiring and docs). The staging lock (`toolchain/user-install.ts`, `toolchain/ensure-lock.ts`) is a separate change and is not touched here.

## Findings

1. **Mode selection** (`pinned-fetch.ts` `fetchPinned`, around line 527): `mode = req.sig ? 'signature' : req.checksums ? 'checksum' : undefined`. With no mode, or with both, the call is refused (exit 5). Every URL goes through `checkFetchUrl`, which allows https only, with no port, user info, query, fragment or dot segments.
2. **The allow-list** is built only from the project's pinned-key list (`trust/pinned-keys.json` in the project vault, which a shift cannot change). `fetchAllowHosts(list)` collects the hosts of every key prefix, every `keyUrl` and every `checksumSources` prefix, plus the implied GitHub asset hosts. The per-call egress proxy gets this list, and `proxiedDownload` checks redirect targets against the same list with `hostAllowed`.
3. **The trust check of the existing modes is prefix coverage, which is stricter than a host check.** Signature mode needs a pinned key whose `prefixes` cover the file URL and the signature URL (`pickKeys` → `keyCovers` → `covers`). Checksum mode needs one `checksumSources` entry that covers both the file and the checksum file. The host check (`hostAllowed`) is only the proxy and redirect guard.
4. **The Chrome for Testing hosts are not on any list today.** The two hosts have no key and no checksum source, so they are not in `fetchAllowHosts`. Two-source mode can only work for them after the owner lists their prefixes somewhere in `pinned-keys.json` (see "Options").
5. **Download path**: `proxiedDownload(url, dest, hop)` streams into the quarantine folder (mode 0600, `wx`) and returns `{ path, size, sha256, sha512, blake2b512, finalUrl }`. `finalUrl` is already the shown form (origin and path, no query). One `Budget` (the call's timeout) covers all downloads of a call, and `maxBytes` applies to each download. The `finally` block removes the quarantine folder.
6. **Output invariant**: "A failure never prints a SHA-256." The `failed()` helper in `fetch-pinned.test.ts` asserts that no 64-hex string appears in any failure body. The card requires a mismatch to *show* both digests, so this invariant gets one documented exception (see "Design").
7. **Audit**: the supervisor (`fetchPinnedRpc`, around line 3073) posts `fetchNote(body)` on the card for every call (`card.comment` for DevOps, a `comment` report for card shifts) and appends one line to `logs/fetch-pinned.jsonl`. The note today shows only `body.file.url`.
8. **RPC params** are read one by one in `Runner.fetchPinned` (`str('sig')`, ...). A new optional `mirror` string param is backward compatible: an older CLI never sends it, and its requests behave exactly as before.
9. **The `.strict()` schema of the pinned-key list**: a runner that does not know a new top-level section refuses the whole list. This matters for option 1 below.

## Options

### Where the two hosts must be listed

| | Option 1 (recommended): new optional `mirrorSources` section | Option 2: reuse `checksumSources` | Option 3: host check only |
|---|---|---|---|
| What the owner adds | `"mirrorSources": [{ "name": "chrome-for-testing", "prefixes": ["https://cdn.playwright.dev/builds/cft/", "https://storage.googleapis.com/chrome-for-testing-public/"], "source": "…" }]` | the same prefixes under `checksumSources` | any entry that puts the host into `fetchAllowHosts` |
| Effect on `--sig` / `--checksums` | none: the mirror hosts join the proxy allow-list only for two-source calls | checksum mode would also trust a checksum file under those prefixes (single-source HTTPS) | depends on the entry |
| Strength of the check | prefix coverage, the same check the existing modes use | prefix coverage | host only: any bucket on `storage.googleapis.com` or any repo on `github.com` would qualify |
| Schema change | yes (optional section, defaults to `[]`) | no | no |
| Version skew | a runner older than this change refuses a list that has the section, so the owner adds it only after the runner is updated | none | none |

**Recommendation: option 1.** It uses the same check the existing modes use (each URL under a listed prefix), it keeps `--sig`/`--checksums` byte-for-byte unchanged, and it names what the owner is trusting ("these prefixes may serve as digest sources; they are trusted for nothing else"). The allow-list is still owner-controlled in the vault, and the command adds no way to extend it. A non-blocking question to the owner was raised during design. If the owner picks option 2, skip the schema part (D1) and the `mirrorAllowHosts` helper: two-source then covers URLs with key and `checksumSources` prefixes, and everything else in this design is unchanged. Option 3 is rejected because a host-only check on multi-tenant hosts is weaker than what the current modes do.

### Flag style

`--two-source <urlA> <urlB>` needs a two-value flag, which the parser (`one(p, key)`) has nowhere else. **`--url <A> --mirror <B>`** matches `--sig <URL>` and `--checksums <URL>`: one URL per flag, and `--url` keeps its meaning (the file). Recommended: `--mirror`.

### Downloads: sequential or parallel

Sequential (A, then B) under the one existing `Budget` is simpler, keeps the "at most two calls, one per shift" accounting unchanged and matches "all downloads of a call together" in the docs. Parallel would halve wall time but complicates failure handling. Recommended: sequential.

### Redirects that land on the same host

If URL A redirects to host B's host (or both redirect to one CDN), the two downloads came from one place and the agreement proves nothing. **Refuse when the two final hosts are equal** (exit 5, "both downloads ended at <host>; that is one source, not two"). This is honest. If `cdn.playwright.dev` turns out to redirect to `storage.googleapis.com`, the manual check refuses, and that is the correct answer: that pair is not two sources.

## Design

### D1. `toolchain/pinned-keys.ts` (option 1 only)

- `listSchema`: add `mirrorSources: z.array(z.object({ name: z.string().regex(NAME), prefixes: prefixesSchema(o), source: sourceSchema }).strict()).max(200).default([])`. Add its names to the unique-name `superRefine`.
- `PinnedList`: add `mirrorSources: ChecksumSource[]` (the same shape; a `MirrorSource` alias is fine). Set it in `parsePinnedList`'s return value.
- `fetchAllowHosts(list)` stays **unchanged** (no mirror hosts), so the existing modes' proxy allow-list does not change.
- New `mirrorAllowHosts(list): string[]`: `fetchAllowHosts(list)` plus the hosts of the `mirrorSources` prefixes (and `impliedHosts` of those). Used only for two-source calls.
- New `allPrefixes(list): string[]`: key prefixes, `checksumSources` prefixes and `mirrorSources` prefixes. The two-source coverage check uses it.

Code that builds `PinnedList` by hand (tests, if any) needs `mirrorSources: []`; the TypeScript compiler finds them.

### D2. `toolchain/pinned-fetch.ts`

**Request.** `FetchRequest` gets `mirror?: string`.

**Body.** One new success member and an optional field on the failure member:

```ts
export interface SourceDigest { url: string; finalUrl?: string; size?: number; sha256?: string }
export interface TwoSource { outcome: 'match' | 'mismatch' | 'refused' | 'failed'; sources: [SourceDigest, SourceDigest] }

export type FetchBody =
  | { ok: true; status: 'verified'; /* unchanged */ }
  | {
      ok: true;
      status: 'sources_agree';          // never 'verified': nothing is marked verified
      exitCode: 0;
      file: { name: string; url: string; size: number; sha256: string };
      twoSource: TwoSource;              // outcome 'match', both sources with finalUrl, size, sha256
      out?: string;
    }
  | { ok: false; /* unchanged fields */; twoSource?: TwoSource };
```

`sha256` (and `size`) appear in `twoSource.sources` **only** for `outcome: 'mismatch'` (both differing digests, required by the card) and `'match'`. For `'refused'` and `'failed'` the sources carry the URLs only. So a download failure of B after A succeeded never shows A's digest.

**Mode selection** (replaces lines 527-531):

```ts
const modes = [req.sig, req.checksums, req.mirror].filter((v) => v !== undefined && v !== '').length;
const mode = req.sig ? 'signature' : req.checksums ? 'checksum' : req.mirror ? 'two-source' : undefined;
if (!mode || modes > 1)
  throw refusal('give exactly one of --sig (a detached signature), --checksums (a publisher checksum file) or --mirror (the same file on a second host)');
if (req.mirror && (req.key || req.checksumsSig)) throw refusal('--key and --checksums-sig are not used with --mirror');
```

`--checksums-sig` without `--checksums` and the `--name` rule stay as they are (`--name` with `--mirror` is already refused, because `--name` needs `--checksums`). Add `req.mirror` to the `urls` list that goes through `checkFetchUrl`. Update the `!req.url` usage text to include `| --mirror <URL>`.

**Two-source checks, all before the quarantine and proxy are created** (a new `else if (mode === 'two-source')` branch next to the key and checksum-source branches, after `ctx.list.ok`; turn the existing `else` into `else if (mode === 'checksum')`):

1. `hostA = new URL(req.url).hostname.toLowerCase().replace(/\.$/, '')`, and `hostB` the same for the mirror. If `hostA === hostB`, refuse: "--url and --mirror are on the same host <h>; two-source needs two different hosts". The port is ignored (production URLs have none anyway).
2. For each URL: `allPrefixes(list).some((p) => covers(p, u, po))` **and** `hostAllowed(host, mirrorAllowHosts(list))`. Otherwise refuse with a Desk hint: "<url> is not under a prefix of the project's pinned-key list", hint "Raise a Desk question (`aom question --topic dependency`) asking the owner to list <dirOf(url)> under mirrorSources in the project's pinned-key list. You cannot add it yourself." The second check is implied by the first; keep it so the code states plainly that the proxy rule holds.
3. `fileName(req.url) !== fileName(req.mirror)`: refuse ("--url and --mirror must name the same file"). This is a cheap guard against a typo, such as comparing the arm64 and x64 zips.

No PGP discovery in this mode.

**Proxy allow-list**: `const allowedFetchHosts = mode === 'two-source' ? mirrorAllowHosts(list) : fetchAllowHosts(list);`. Existing modes get exactly today's list.

**Downloads** (after the proxy starts, sharing the one `hop` and `Budget`):

```ts
const a = await proxiedDownload(req.url, join(q, 'file.bin'), { ...hop, maxBytes, ...redirects });
const b = await proxiedDownload(req.mirror, join(q, 'mirror.bin'), { ...hop, maxBytes, ...redirects });
const finalA = new URL(a.finalUrl).hostname, finalB = new URL(b.finalUrl).hostname;
if (finalA === finalB) throw refusal(`both downloads ended at ${finalA} (a redirect); that is one source, not two`);
if (a.sha256 !== b.sha256 || a.size !== b.size) {
  mismatch = [{ url: req.url, finalUrl: a.finalUrl, size: a.size, sha256: a.sha256 },
              { url: req.mirror, finalUrl: b.finalUrl, size: b.size, sha256: b.sha256 }];
  throw new PinnedFetchError('verify',
    `the two sources differ: ${shownUrl(req.url)} has sha256 ${a.sha256} (${a.size} bytes), ${shownUrl(req.mirror)} has sha256 ${b.sha256} (${b.size} bytes); neither digest is usable`);
}
if (target) await copyOutDone(a.path, target);
return { ok: true, status: 'sources_agree', exitCode: 0,
         file: { name, url: req.url, size: a.size, sha256: a.sha256 },
         twoSource: { outcome: 'match', sources: [ {url: req.url, finalUrl: a.finalUrl, size: a.size, sha256: a.sha256},
                                                   {url: req.mirror, finalUrl: b.finalUrl, size: b.size, sha256: b.sha256} ] },
         ...(target ? { out: target } : {}) };
```

Exit codes follow from the error kind: a mismatch is `verify` (exit 3, `verification_failed`); a timeout, 404 or over-budget download of either source is `download` (exit 4); host, list or same-host problems are `refused` (exit 5).

**Failure bodies carry `twoSource`.** In the `catch`, when `req.mirror` was given, add `twoSource` to the `failBody` result: `outcome` is `'mismatch'` when the local `mismatch` variable is set (with both digests), otherwise `'refused'` or `'failed'` (from `err.kind`) with `sources: [{ url: A }, { url: B }]` and no digests. Change `failBody` to take an optional `twoSource` argument. The `fileRef` is unchanged (name and `url` A).

**Quarantine**: `mirror.bin` lives in the same `q-*` folder and is removed by the existing `finally`. Only a matching file is copied to `--out`, and only via `copyOutDone`. A mismatching file is never copied anywhere.

**`fetchNote(body)`**: when `body.twoSource` is present, return the two-source text (both URLs always, shown form only):
- match: `Two-source fetch of <name>: <urlA> and <urlB> agree (final hosts <hA>, <hB>), sha256 <hex>, <size> bytes. Nothing was pinned: a person approves the pin in this thread.`
- mismatch: `Two-source fetch of <name> FAILED (the sources differ): <urlA> sha256 <a> (<sizeA> bytes); <urlB> sha256 <b> (<sizeB> bytes). Neither digest is usable.`
- refused/failed: `Two-source fetch of <urlA> and <urlB> FAILED (<status>): <reason>`.
Leave the existing two branches as they are for bodies without `twoSource`.

**Module comment** (top of file): add one sentence. Two-source mode reports a digest that two listed hosts agree on; it verifies nothing against a publisher key and pins nothing.

### D3. `aom/aom-cli.ts`

- The handler (around line 2662): `...(one(p, 'mirror') ? { mirror: one(p, 'mirror') } : {})`. Usage string: `(--sig … | --checksums … | --mirror <same file on a second host>)`.
- `FetchPinnedBody`: add `twoSource?: { outcome: string; sources: { url: string; finalUrl?: string; size?: number; sha256?: string }[] }`.
- `renderFetchPinned`:
  - `status === 'sources_agree'`:
    ```
    <name>
      url:     <A>
      mirror:  <B>
      size:    <n> bytes
      sha256:  <hex>
      check:   two sources agree (no publisher signature or checksum; nothing is pinned, a person approves the pin in the card thread)
      out:     <path>            (when given)
    ```
  - Failure with `twoSource.outcome === 'mismatch'`: the existing `NOT VERIFIED (...)` header plus the `mirror:` line, then `  source:  <url>  sha256 <hex>  (<size> bytes)` for each source and `  Neither digest is usable; do not pin either.`. There is **no `sha256:` result line**.
  - Other failures with `twoSource`: add the `mirror:` line under `url:`.
- The `--help` line (around line 3166): add `| --mirror <URL>` and a short sentence: "--mirror: for upstreams with no signature or checksum file, the same file from a second listed host; prints the SHA-256 only when both agree, proves the two hosts agree (not who published it), never pins: a person approves the pin".

### D4. `shifts/supervisor.ts` (`fetchPinnedRpc`)

- Type narrowing: `body.ok ? body.verification.key : body.key` becomes `body.ok ? (body.status === 'verified' ? body.verification.key : undefined) : body.key`. Do the same for `signature:` in the jsonl line.
- The jsonl line adds `...(body.twoSource ? { mirror: body.twoSource.sources[1].url, twoSource: body.twoSource } : {})`. For a mismatch, both digests are logged.
- The card note needs no change (`fetchNote` handles it). The RPC deps type does not change (params are a record).

### D5. `runner.ts` (`Runner.fetchPinned`)

Pass `...(str('mirror') ? { mirror: str('mirror') as string } : {})` into the request. Nothing else.

### D6. Optional prompt text

`devops/requests.ts` line 247 (DevOps prompt): add "for an upstream with neither, `--mirror <the same file on a second listed host>` prints the SHA-256 only when both hosts agree; post it in the card thread for the owner's approval". Keep it to one clause.

### D7. Docs: `docs/RUNNER.md`

- The usage block (around line 1352): a third line `aom fetch-pinned --url <https file> --mirror <the same file on a second host>`.
- "Pinned upstream files" section: a new bullet **Two-source mode (`--mirror`)**:
  - When to use it: only for upstreams that publish neither a signature nor a checksum file (Chrome for Testing and its Playwright mirror, for example).
  - Rules: both URLs must lie under a prefix of the pinned-key list (normally a `mirrorSources` entry), on two different hosts, naming the same file. The runner downloads both through the call's proxy with the same size and time limits. If a redirect makes both end on one host, the call is refused.
  - What it proves: two independent hosts serve identical bytes, so a single compromised or corrupted host is caught. What it does not prove: who published the file. Both hosts can carry the same bad file if the publisher's pipeline was compromised.
  - It never pins: no lockfile, pin or toolchain entry is written, and nothing is marked verified (status `sources_agree`, not `verified`). The digest goes into a pin only after the owner approves it in the card thread.
  - Exit codes: 0 agree, 3 the sources differ (both digests shown, neither usable), 4 a download failed, 5 refused.
- Amend "A failure never prints a SHA-256" to "…except a two-source mismatch, which shows both differing digests labelled as not usable".
- JSON shape: add the `sources_agree` body and the `twoSource` field.
- Log bullet: the note and log line of a two-source call carry both URLs, both digests (on match or mismatch) and the outcome.
- "The pinned-key list" section: add `mirrorSources` to the example and rules ("prefixes a two-source fetch may read from; trusted for nothing else; needs a runner with two-source support, since an older runner refuses a list that has this section").
- Rebase note: GWP-93 also edits RUNNER.md (a different section). Whichever merges second resolves the text conflict.

## Data model and API summary

- RPC `fetch.pinned` params: adds optional `mirror: string`. Old clients are unaffected.
- `FetchBody`: adds the `status: 'sources_agree'` success member, plus optional `twoSource` on failures.
- `pinned-keys.json`: optional `mirrorSources` (option 1).
- No new dependency. Hashing stays `node:crypto` sha256 inside `proxiedDownload`.

## Tests (builder)

The test HTTPS server's certificate needs a second name: add `DNS:mirror.test` to the `subjectAltName` in the `pki()` helper of `fetch-pinned.test.ts`. The proxy hook already maps every name to 127.0.0.1. Add a `mirrorSources: [{ name: 'mirror', prefixes: [`${base()}/m/`, `https://mirror.test:${port}/m/`] }]` entry through `listOf(keys, extra)`. **Do not use the `failed()` helper for the mismatch case** (it asserts that no 64-hex string appears); write a `mismatch()` helper that checks `exitCode 3`, `twoSource.outcome 'mismatch'`, two digests present and no `file.sha256`.

`fetch-pinned.test.ts`, a new `describe('two-source (--mirror)')`:
1. Match: the same bytes on `files.test/m/x.zip` and `mirror.test/m/x.zip` → `status 'sources_agree'`, `exitCode 0`, `file.sha256 === sha256(bytes)`, both URLs in `twoSource.sources`; `fetchNote(body)` contains both URLs and the digest.
2. Mismatch → exit 3, both digests in `twoSource` and in `reason`, no `file.sha256`; the note says "differ" and has both digests.
3. Off-list A, and separately off-list B (for example `evil.test`) → exit 5, and `seen` stays empty (no request reached either host).
4. The same host twice → exit 5, no request.
5. B answers 404; B over `maxBytes`; B hangs past the timeout → exit 4, no 64-hex string anywhere in the body.
6. A redirect from A to the mirror's host → exit 5 ("one source").
7. Different file names → exit 5. `--mirror` with `--sig`, `--checksums` or `--key` → exit 5.
8. No pin or registry change: snapshot the quarantine root, the `--out` directory (except the requested target) and a fake toolchain registry file and lockfile path in a temp dir before and after a match, and assert they are unchanged. Also assert there is no leftover `q-*` folder.
9. `--out` with a match writes a copy (mode 0644); with a mismatch, `--out` is not created.
10. Regression: the existing cases pass unchanged. `{ url }` alone is still refused (exit 5). With option 1, an existing-mode call against a list that has `mirrorSources` gets the old allow-list (a `--checksums` call whose redirect goes to a mirror-only host is still refused).

`pinned-keys.test.ts`: `mirrorSources` parses, defaults to `[]`, applies the prefix rules, rejects duplicate names across sections; `fetchAllowHosts` excludes mirror hosts; `mirrorAllowHosts` includes them.

`aom-cli-fetch-pinned.test.ts`: `--mirror` is sent as `mirror`; the `sources_agree` rendering shows `url:`, `mirror:`, `sha256:` and the "nothing is pinned" text; the mismatch rendering has both `source:` lines and **no** `sha256:` result line, and exits 3; `--help` mentions `--mirror` and "never pins".

`fetch-pinned-supervisor.test.ts`: a match body and a mismatch body each produce one card note with both URLs, both digests and the outcome, and a jsonl line with `mirror` and `twoSource`.

Manual check (QA, in a shift, only once the owner has added the `mirrorSources` entry): `aom fetch-pinned --url https://cdn.playwright.dev/builds/cft/158.0.8127.18/linux64/chrome-headless-shell-linux64.zip --mirror https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.18/linux64/chrome-headless-shell-linux64.zip` prints the linux-x64 digest approved for GWP-69 (`18352d22…`), and the note appears on the card. A refusal saying "one source" means the Playwright CDN redirects to Google storage. That is a correct refusal, not a bug.

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| Identical bytes → prints sha256 and both URLs, exit 0 | D2 match path (`sources_agree`), D3 rendering; test 1 |
| Different bytes → PinnedFetchError, non-zero, both digests, no result digest | D2 `verify` error with `twoSource.mismatch`, D3 mismatch rendering; test 2 |
| Host outside the list → refused before downloading, no request reached either host | D2 checks 1-2 before the quarantine and proxy start; test 3 |
| The same host twice → refused | D2 check 1; test 4 |
| Every run writes a card note with both URLs, both digests and the outcome | D2 `twoSource` on every body, `fetchNote`; D4 posts the note for every call; supervisor test |
| No pin, lockfile or registry change | The mode only downloads to quarantine and optionally `--out`; no call into toolchain code; test 8 |
| `--sig`/`--checksums` unchanged; a bare request is still refused | Mode selection keeps the refusal; `fetchAllowHosts` unchanged; test 10 plus the existing suites |
| RUNNER.md and CLI help describe it and say it never pins | D7, D3 |

## Risks

- **Version skew (option 1)**: a runner older than this change refuses a pinned-key list that has `mirrorSources`, which blocks every fetch-pinned call for that project. Document it, and the owner adds the section only after updating. Option 2 avoids this at the cost of looser semantics.
- **The mismatch body shows digests**: this is required by the card. It is labelled "not usable" in the rendering, the note and the reason, and the status is `verification_failed`, so an automated reader of `--json` sees `ok:false`.
- **"Different hosts" is not "different operators"**: `a.example.com` and `b.example.com` pass. The docs say what is proven. No public-suffix logic is added (no new dependency).
- **Wall time**: two large zips are downloaded sequentially under one timeout (default 300 s). A caller can only lower the limit; if CfT zips (~100-200 MB) hit it, the owner raises `fetchPinned.timeoutSec`.
- **Type ripple**: the new `FetchBody` member makes `body.verification` need narrowing in the supervisor. The compiler finds every such place.
