# A18: the runner downloads and verifies pinned upstream files (`aom fetch-pinned`)

## The question

A builder or DevOps shift needs the SHA-256 of an upstream release file (the case that started this: `ffmpeg-8.1.3.tar.xz` for
GWP-7). Its sandbox cannot reach the publisher's host, and it rightly will not pin a hash it has not checked. Today a person
has to download the file, check the signature and paste the hash on the Desk.

We want a runner-side command that downloads the file outside the sandbox, through the runner's egress rules, checks it against
a pinned signing key or the publisher's checksum file, and returns the SHA-256. A shift must not be able to widen its own trust
with it.

Design questions:

1. Where does the runner-side download go out, and how does it stay inside "the runner's egress proxy and allow rules"?
2. How is OpenPGP and minisign verification done without writing our own crypto?
3. Where does the per-project pinned-key list live, so that a shift cannot change it?
4. Command shape, exit codes, output, logging, and the role text.

## Findings

### Downloads and egress today

- `toolchain/user-install.ts` `defaultDownload`/`defaultFetchText` call `fetch()` straight from the runner process. They enforce
  `https://` on the first URL only. Redirects are followed by `fetch` without a scheme check, and there is no size limit and no
  timeout. Nothing passes through the egress proxy. We should not copy this.
- `devops/dependency-install.ts` (`runDependencyChange`, line ~888) is the pattern to follow. For one call it starts its own
  `startEgressProxy` on a Unix socket under the runner's data dir, with a fixed `allowedHosts` list and `allowedPorts: [443]`,
  and closes it afterwards. The proxy (`sandbox/egress-proxy.ts`) already enforces the allow-list, ports, and "public address
  only": a name that resolves to loopback, the LAN or the metadata address is refused when it connects, so DNS rebinding does not
  work. The shift never gets that socket.
- The shift's own allow-list (`REGISTRY_DOMAINS` in `adapters/claude-policy.ts` + `extraAllowedDomains` + test targets) has no
  `ffmpeg.org`. That is why GWP-7 was stuck (ledger f2b80cd7, 1dd3b8a3, f2fba5f7).
- `box/egress-allow.ts` `GITHUB_ASSET_HOSTS` / `impliedHosts()` give the redirect hosts behind a `github.com` release URL.

### Verification building blocks already in the tree

- **minisign**: `update/minisign.ts` `verifyMinisign()` already checks minisign signatures with `node:crypto` (Ed25519, and
  BLAKE2b-512 for the prehashed `ED` form). The runner's own self-update trust chain uses it, and `parseMinisignPublicKey`
  (`@aom/shared`) parses keys. We reuse it, with no new dependency and no `minisign` binary. One limit: it takes the whole message
  as a `Buffer`. For `ED` signatures (minisign's default) we can pass the BLAKE2b-512 digest worked out while the file streams in
  (a small refactor, below).
- **OpenPGP**: there is no OpenPGP library in the workspace (only `tweetnacl` as a transitive dependency). On this host
  `/usr/bin/gpg` and `/usr/bin/gpgv` are GnuPG 2.4.8. ubuntu-24.04 CI images ship `gpg`/`gpgv`. On macOS they come from Homebrew
  (`gnupg`).
  - Checked in a scratch copy: `gpg --with-colons --import-options show-only --import` and `--dearmor`/`--export` work with a
    throwaway `--homedir` and **need no gpg-agent**. `gpgv` (verify only) needs no agent either.
  - **Key generation needs gpg-agent, and the agent cannot start inside the shift sandbox** (AF_UNIX is blocked). The builder
    therefore cannot make OpenPGP fixtures in its sandbox (see Tests). minisign keys and signatures can be made in the sandbox
    (`minisign -G -W`, checked).
- **Hashing**: `policy/deploy-pin.ts` `sha256Hex` works on in-memory text and buffers. `user-install.ts` `fileDigest` streams a
  file. We hash while streaming: sha256, sha512 (for SHA512SUMS) and blake2b512 (for minisign `ED`), each a `createHash`, in
  one pass.
- **Checksum files**: `user-install.ts` `sumFromText()` falls back to "the first hex token" when the file has one line. That
  breaks requirement 3b ("the file name has to match one entry exactly"): a one-line SHA256SUMS naming *another* file would
  match. We need a strict parser.

### Where trusted, reviewed content lives

- The project vault is read-only to every shift. Server-originated vault writes go through `policy/gate.ts` `gateVaultWrite`.
  Any write that touches a `delivery/` folder (the deploy recipe) is **held for a local yes** by the workstation owner, and a
  `vault.merge` always waits. Shift publications (`aom publish`) reach the vault only as those server commands. The runner reads
  vault files from `vaults.dir(vaultId)` + `msg.vault.folder` (see `delivery/exec.ts`, and `supervisor.ts` ~4037).
- A file in the **repository** is not safe for this. A builder can edit it on its card branch, and a card whose completion
  action is `merge` lands without a human reviewer. A shift could then add a key that a later shift trusts.
- A runner-local file only (data dir) would be safe, but it would belong to one workstation, not to the project. The card asks
  for "per project".

### Shift wiring

- `aom-cli.ts` `VERBS` + `USAGE`. The CLI exits 0 / 1 (error) / 2 (not available). The `rpc()` helper throws on `ok:false`, so
  a verb that needs its own exit codes returns `ok:true` with an `exitCode` in the result (as the `run`-style verb at line ~2481
  does).
- `supervisor.ts handlerFor()`. A DevOps shift in the box reaches only `INSIDE_BOX_RPC` (`devops/requests.ts`). A read-only
  scan reaches only `SCAN_RPC_ALLOWED`. Runner-provided verbs are deps (`toolchainEnsure`, `recipeSave`) wired in `runner.ts`
  (~1079). `s.sandbox.tmp` and `s.sandbox.scratch` are the shift's own writable folders (used by the report lookup ~4004).
- A non-terminal `{ kind: 'comment', note }` through `this.submit(s, …)` posts on the card. DevOps uses the `card.comment` RPC
  for its linked card.
- `cli.ts doctor()` prints `ok/warn/FAIL` lines for host binaries (socat, docker, yt-dlp). That is the "runner's toolchain
  checks" the constraint means.
- Role text: card shifts get `ENVIRONMENT_HELP_SECTION` (`packages/shared/src/prompt/devops.ts`). DevOps notes share
  `TOOLCHAIN_AND_CLONES` (`devops/requests.ts`).

### The FFmpeg key

`https://ffmpeg.org/download.html` (read 2026-12-02) gives the release signing key fingerprint
`FCF986EA15E6E293A5644F10B4322F04D67658D8` and the key file `https://ffmpeg.org/ffmpeg-devel.asc`. The owner gave the hand-made
pin for GWP-7 in ledger **f2fba5f7** (the 1dd3b8a3 answer had no value in it):
`7138d28c96d9d3e3af4ee3d8cad72741f8ffb40da90c1112235dea3ecd3178a3`.

## Options compared

### Network path

| Option | Through the runner's rules | Rebinding / LAN safe | Effort |
| --- | --- | --- | --- |
| A. Plain `fetch()` as in user-install | no | no | low |
| B. **Per-call `startEgressProxy` + our own CONNECT client** (as in dependency-install) | yes, the proxy's allow-list and ports | yes (proxy `publicAddress`) | medium |
| C. Add hosts to the shift's sandbox list | widens the shift | n/a | rejected by the card |

**B.** The allow-list of that proxy is built only from the reviewed pinned-key list (below), never from the shift's arguments.

### OpenPGP

| Option | Own crypto? | New dependency | Platforms |
| --- | --- | --- | --- |
| A. **`gpg` (inspect/export) + `gpgv` (verify)** on the runner host | no | none (host binary, named in doctor + docs) | Linux: distro package; macOS: `brew install gnupg` |
| B. openpgp.js | no | large, LGPL-3.0, needs `aom devops install` | all |
| C. Parse packets with node:crypto | **yes** | none | rejected by the constraint |

**A.** `gpgv` only verifies, keeps no state and needs no agent. It is the tool distributions use for exactly this job.

### minisign

**Reuse `update/minisign.ts`** (node:crypto, already reviewed for self-update). No binary and no dependency.

### Pinned-key list location

| Option | Per project | Shift cannot change it | Reviewed |
| --- | --- | --- | --- |
| A. Repo file | yes | **no** (card branch + auto-merge) | weak |
| B. **Project vault, `projects/<folder>/trust/pinned-keys.json`, gated like `delivery/`** | yes | yes (vault read-only; server writes held for a local yes) | yes (vault history + local yes) |
| C. Runner data dir only | no (per workstation) | yes | owner only |

**B.** This answers the planner's open point 1.

## Recommendation and design

### 1. The command

```
aom fetch-pinned --url <https file URL>
    ( --sig <https .asc|.sig|.minisig URL> [--key <name|fingerprint|minisign key id>]
    | --checksums <https SHA256SUMS|SHA512SUMS|.sha256 URL> [--name <file name>]
          [--checksums-sig <https URL> [--key <…>]] )
    [--out <path in your scratch or temp dir>] [--json]
    [--max-size <MiB>] [--timeout <seconds>]
```

- Available to **builder card shifts** (`msg.agent.roleKey === 'builder'`) and **DevOps shifts** (`msg.agent.isDevops`, in the
  box and outside it). Refused for every other role with "`aom fetch-pinned` is for builder and DevOps shifts". Read-only scans
  refuse it already (not in `SCAN_RPC_ALLOWED`).
- The signature format comes from the extension: `.minisig` means minisign; `.asc`/`.sig`/`.gpg` mean OpenPGP. Anything else is
  refused (usage).
- `--key` is optional. Without it, the runner picks the pinned key(s) of the right type whose prefixes cover the URL. If none or
  more than one cover it, the call is refused (exit 5) and the message names the candidates or the issuer the signature names.
- `--max-size` / `--timeout` may only **lower** the configured limits.

RPC method: `fetch.pinned`, params `{ url, sig?, key?, checksums?, checksumsSig?, name?, out?, maxBytes?, timeoutMs? }`. The
result always has `ok:true` with a body (below), so the CLI can return the body's `exitCode`.

### 2. Exit codes (CLI)

| Code | Meaning |
| --- | --- |
| 0 | verified (`signature verified` / `checksum matched`) |
| 3 | **verification failed**: bad or tampered signature, signed by another key, fetched key material ≠ pinned fingerprint, checksum mismatch, entry missing, expired/revoked key |
| 4 | **download failed**: DNS, TLS, connection, HTTP status ≠ 200, size limit, timeout |
| 5 | **refused by the trust rules**: not https, redirect to non-https, host not allowed, unknown key, key prefix does not cover the URL, no or invalid pinned-key list |
| 1 | other error (runner unreachable, shift over); 2 usage / not available (existing meaning) |

### 3. Output

Plain text, the default:

```
ffmpeg-8.1.3.tar.xz
  url:     https://ffmpeg.org/releases/ffmpeg-8.1.3.tar.xz
  size:    11234567 bytes
  sha256:  7138d28c96d9d3e3af4ee3d8cad72741f8ffb40da90c1112235dea3ecd3178a3
  check:   signature verified (OpenPGP, key ffmpeg-release FCF986EA15E6E293A5644F10B4322F04D67658D8)
           signature https://ffmpeg.org/releases/ffmpeg-8.1.3.tar.xz.asc
```

`--json` (documented shape; a test pins it):

```json
{
  "ok": true,
  "status": "verified",
  "exitCode": 0,
  "file": { "name": "ffmpeg-8.1.3.tar.xz", "url": "https://…", "size": 11234567, "sha256": "<64 hex>" },
  "verification": {
    "mode": "signature",               // or "checksum"
    "format": "openpgp",               // "minisign" | "openpgp" | null (unsigned checksum file)
    "result": "signature verified",    // or "checksum matched"
    "key": { "name": "ffmpeg-release", "fingerprint": "FCF9…58D8" },   // minisign: { name, keyId }
    "signatureUrl": "https://…",       // signature mode, or the checksum file's signature
    "checksumUrl": "https://…"         // checksum mode
  },
  "out": "/…/scratch/ffmpeg-8.1.3.tar.xz"   // only with --out
}
```

On failure: `{ "ok": false, "status": "verification_failed" | "download_failed" | "refused", "exitCode": 3|4|5,
"reason": "<one clear sentence>", "file": { "name", "url" }, "deskHint"?: "<text>" }`. **No `sha256` field on any failure**,
so no hash can be mistaken for a verified one.

`deskHint` for an unknown key, for example: *"Raise a Desk question (`aom question --topic dependency`) asking the owner to pin
the OpenPGP key FCF986EA15E6E293A5644F10B4322F04D67658D8 for https://ffmpeg.org/releases/ in the project's pinned-key list. You
cannot add it yourself."*

### 4. The pinned-key list (data model)

Location: `<project vault>/<msg.vault.folder>/trust/pinned-keys.json`, for example `projects/gwp/trust/pinned-keys.json`.

```json
{
  "version": 1,
  "keys": [
    {
      "name": "ffmpeg-release",
      "type": "openpgp",
      "fingerprint": "FCF986EA15E6E293A5644F10B4322F04D67658D8",
      "keyUrl": "https://ffmpeg.org/ffmpeg-devel.asc",
      "prefixes": ["https://ffmpeg.org/releases/"],
      "source": "https://ffmpeg.org/download.html, read 2026-12-02"
    },
    {
      "name": "example-tool",
      "type": "minisign",
      "keyId": "0403EF6CE164E7D8",
      "publicKey": "RWTY52ThbO8DBHZ9c41CxcwPQPpDjuRWwWPkVk6Ayf7gnPaagxlQp1/H",
      "prefixes": ["https://downloads.example.org/tool/"]
    }
  ],
  "checksumSources": [
    { "name": "nodejs-dist", "prefixes": ["https://nodejs.org/dist/"] }
  ]
}
```

Rules, enforced by a strict zod schema when the list loads. If the file is invalid, every call is refused (exit 5, "the
pinned-key list at … is invalid: …; ask the owner to fix it"). We do not skip bad entries quietly.

- `name` `^[a-z0-9][a-z0-9._-]{0,60}$`, unique.
- OpenPGP: `fingerprint` is 40 hex (v4) or 64 hex (v6), stored upper-case with spaces removed. Exactly one of `keyArmored` (inline
  ASCII-armoured public key) or `keyUrl` (https).
- minisign: `keyId` 16 hex and `publicKey` inline. `parseMinisignPublicKey(publicKey).keyId` must equal `keyId`.
- `prefixes`: each one is `https://<host>/<path>/`. Lower-case host, **no port, no userinfo, no query, no fragment, it must end
  with `/`**. That way `https://ffmpeg.org/rel` cannot match `releases-evil/`.
- `checksumSources`: name + prefixes only. They allow an **unsigned** checksum file to be trusted over HTTPS for URLs under those
  prefixes.
- File: a regular file (no symlink on any path segment under the vault root), at most 256 KiB, read under
  `vaults.exclusive(vaultId, …)` so a sync never shows a half-written file.
- **No project vault** (`msg.vault` absent): refused, "this project has no pinned-key list (no project vault); ask the owner".

**URL coverage** (`covers(prefix, url)`): parse with `new URL`. The URL must be `https:`, with no userinfo, port 443 or none, and
no query or fragment. The raw path must not hold `..`, `.` segments or `%2e`/`%2f`/`%5c`/`%00` (the same rule as
`safeRoutePath`). Then compare `origin + pathname` with `startsWith(prefix)`.

**What a shift may fetch** (all checks done before any network use):

- signature mode: the file URL **and** the signature URL are covered by the chosen key's prefixes;
- signed checksum mode: the checksum-file URL, its signature URL and the file URL are covered by the key's prefixes;
- unsigned checksum mode: the checksum-file URL and the file URL are covered by one `checksumSources` entry;
- key material from `keyUrl`: the key URL itself is fetched (its host is on the allow-list) but is not a "covered" target.

**Proxy allow-list for the call** = the hosts of every prefix and `keyUrl` in the list, plus `impliedHosts()` (GitHub asset
hosts) when a prefix host is `github.com`. Ports `[443]`. No `privateEndpoints`. The shift cannot add to it.

**Protection against shift writes** (two small changes):

1. `policy/gate.ts gateVaultWrite`: treat a path segment `trust` like `delivery`. Any server-originated `vault.write`,
   `vault.write_file` or `vault.move` touching it is **held for a local yes**, with kind `vault.trust` and summary "… touching the
   pinned-key list (trust/)". `vault.merge` already always waits. Keep this a one-line extension of `touchesDelivery` (renamed
   `touchesGuarded`). GWP-27/28/30/31 edit `gate.ts` too, so the builder rebases onto them if they land first.
2. `supervisor.ts`: the runner-direct shift writes into the vault (the investigation report at ~4037, transcripts at ~4079) refuse
   a target path that has a `trust` segment.

### 5. Download (new `toolchain/pinned-fetch.ts`)

```ts
export class PinnedFetchError extends UserInstallError {
  constructor(readonly kind: 'refused' | 'download' | 'verify', message: string, readonly deskHint?: string) { super(message); }
}

interface Fetched { path: string; size: number; sha256: string; sha512: string; blake2b512: Buffer; finalUrl: string }

/** HTTPS GET through the runner's per-call egress proxy (CONNECT over its Unix socket), streamed to `dest`. */
async function proxiedDownload(url: string, dest: string, o: {
  socketPath: string; maxBytes: number; deadline: number; maxRedirects?: number /* 5 */;
  ca?: string | Buffer /* test hook */; }): Promise<Fetched>
```

How it works:

- For each hop: `http.request({ socketPath, method: 'CONNECT', path: \`${host}:443\` })`. A `403` from the proxy means
  `refused` "host <h> is not allowed by the runner's fetch rules". A `502` means `download`. Then
  `tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'], ...(ca ? { ca } : {}) })` with the default CA store and
  `rejectUnauthorized`. Then `https.request({ createConnection: () => tlsSocket, agent: false, host, path, method: 'GET',
  headers: { 'accept-encoding': 'identity' } })`.
- 3xx: resolve `Location` against the current URL. Anything but `https:` means `refused` "redirect to a non-https URL". At most
  5 hops, then `download`. Each hop goes through the proxy again, so the allow-list applies to the redirect host.
- Status ≠ 200 means `download`. A `content-length` above `maxBytes` means `download` "over the size limit" before any body byte
  is read. While streaming, count bytes and destroy the stream past `maxBytes`. One overall **deadline** per call (key, signature,
  checksum file and file together) plus a 30 s socket idle timeout. When either fires, destroy the sockets and fail with
  `download` "timed out after N s".
- Small files (key, signature, checksum file) are capped at 1 MiB each.
- Write with `createWriteStream(dest, { mode: 0o600, flags: 'wx' })`. Hash sha256, sha512 and blake2b512 in the same pass.
  **No decompression** (`accept-encoding: identity`; a `content-encoding` other than identity means `download`).

**Quarantine**: `mkdtemp(<runner data dir>/fetch-quarantine/q-)`, mode 0700. The runner data dir is masked from every agent
sandbox and lies outside every worktree. The file mode is 0600, never executable. `--out` copies to a path whose **real parent
directory** is under `s.sandbox.tmp` or `s.sandbox.scratch`. Open it with `wx` + `O_NOFOLLOW`, mode 0644, and refuse if it
already exists. The quarantine folder (and the proxy socket inside it) is removed in a `finally`, on success and on failure. A
startup sweep removes leftover `q-*` folders older than 1 hour.

**Never executed or unpacked**: the code paths only stream, hash, and hand the path to `gpgv`/node:crypto. No `tar`, no
`unzip`, no `exec` of the file, no package manager.

Limits come from the runner config (new `fetchPinned` block in `config.ts`, top level):
`{ enabled: true, maxBytes: 512 MiB, timeoutSec: 300 }`. The per-call flags may only lower them. At most 2 calls run at once
per runner and 1 per shift; a further call gets `download` "another fetch is running".

### 6. Verification

**OpenPGP (new `toolchain/pgp-verify.ts`)**. Binaries are resolved only from fixed folders (`/usr/bin`, `/usr/local/bin`,
`/opt/homebrew/bin`), never from the shift's PATH. They run with an exact environment (`PATH=/usr/bin:/bin`, `LANG=C`), a
throwaway `--homedir <q>/gnupg` (0700), `--batch --no-options --no-autostart`, and a 60 s timeout each. On Linux, wrap each call
in a minimal `bwrap --unshare-all --die-with-parent` box with `/usr` read-only, the quarantine folder bound read-only (the homedir
writable), and a private `/tmp`. `stagingBoxArgs` in `dependency-install.ts` is the pattern. bwrap is already required on Linux
runners. On macOS the call runs directly with the exact environment.

1. Key material: `keyArmored`, or `keyUrl` downloaded through the same proxy (1 MiB cap).
2. `gpg --with-colons --import-options show-only --import key.asc`. Require **exactly one `pub`** record, and its `fpr` must
   equal the pinned fingerprint. Otherwise `verify` "the key at <url> has fingerprint X, not the pinned Y" (or "holds N keys").
3. `gpg --import key.asc`, then `gpg --export --export-options export-minimal <FPR> > keyring.gpg`. The keyring now holds only
   that key.
4. `gpgv --status-fd 1 --keyring <abs>/keyring.gpg <sig> <file>`. Success needs **all** of: exit 0, a `GOODSIG` line, a
   `VALIDSIG` line whose **last field (primary key fingerprint) equals the pinned fingerprint**, and no
   `BADSIG|ERRSIG|EXPSIG|EXPKEYSIG|REVKEYSIG|NO_PUBKEY` line. `ERRSIG`/`NO_PUBKEY` means `verify` "signed by <issuer>, not by
   the pinned key <name> (<fpr>)". `BADSIG` means `verify` "the signature does not match the file (tampered or wrong file)".
5. Unknown key (no `--key` and nothing covers the URL, or `--key` names something not in the list): **refused** (5). To name the
   needed fingerprint in `deskHint`, run step 4 against an empty keyring and read the issuer from `ERRSIG` (field 8 holds the
   fingerprint when the signature has one) or `NO_PUBKEY`. The fingerprint the shift typed is used when given.

**minisign** (`update/minisign.ts`). Split `verifyMinisign` into a parser plus
`verifyMinisignSigned(signed: Buffer, alg, …)`, and add `verifyMinisignFile({ blake2b512, readWhole }, minisig, publicKey)`:

- `ED` (prehashed, the default): use the streamed BLAKE2b-512 digest.
- legacy `Ed`: read the file only when it is ≤ 64 MiB; otherwise `verify` "legacy minisign signature over a file larger than
  64 MiB is not supported".

The `isPlaceholderReleaseKey` check stays (harmless). An unknown key ID (`minisigKeyId(sig)` not pinned) is refused with
`deskHint` naming the key ID.

**Checksum file** (strict parser, `strictChecksum(text, name, checksumUrl)` in `pinned-fetch.ts`). Accept the GNU form
`<hex>  [*]<name>` and the BSD form `SHA256 (<name>) = <hex>` (and `SHA512`). Hex length 64 is sha256, 128 is sha512. The entry
name must equal `name` exactly (default: the decoded basename of the file URL). Two entries for the name with different hashes
fail. A bare single hex line is accepted **only** when the checksum file's basename is `<name>.sha256` / `<name>.sha512`. If no
entry is found: `verify` "no entry for <name> in <url>". A different hash: `verify` "checksum mismatch". With `--checksums-sig`,
verify the checksum file's signature first (as above, with the key's prefixes covering the checksum URL).

### 7. Logging

After every call, success or failure:

- Append one line to `<logs>/fetch-pinned.jsonl` (0600): ts, shiftId, card ref, url, sig/checksum URL, key name + fingerprint,
  status, sha256 (success only), size.
- Card shifts: `this.submit(s, { kind: 'comment', note })`. DevOps with a linked card: `this.deps.rpc(shiftId, 'card.comment',
  { note })`. Note text:
  `Fetched and checked https://ffmpeg.org/releases/ffmpeg-8.1.3.tar.xz: signature verified with ffmpeg-release
  (FCF9…58D8), sha256 7138…78a3, 11234567 bytes.` or `… FAILED (verification): <reason>`. A failure to post the comment never
  fails the fetch; it is only written to the log.

### 8. Wiring (files to change)

| File | Change |
| --- | --- |
| `apps/runner/src/toolchain/pinned-keys.ts` (new) | zod schema, `loadPinnedKeys(vaultDir, folder)`, `covers()`, `pickKey()`, `fetchAllowHosts()` |
| `apps/runner/src/toolchain/pinned-fetch.ts` (new) | `PinnedFetchError`, `proxiedDownload`, `strictChecksum`, quarantine, `fetchPinned(req, deps)` orchestrator returning the result body. Deps injectable: `startProxy`, `resolve`, `allowPrivate`/`allowedPorts`/`ca` (tests only), `gpg` paths, clock |
| `apps/runner/src/toolchain/pgp-verify.ts` (new) | gpg/gpgv wrapper and status parsing |
| `apps/runner/src/update/minisign.ts` | prehashed / streamed variant (existing callers unchanged) |
| `apps/runner/src/toolchain/user-install.ts` | export `httpsOnly` and `UserInstallError` (already exported) for reuse; no behaviour change |
| `apps/runner/src/shifts/supervisor.ts` | `fetchPinned?` dep; `fetch.pinned` in `handlerFor` (role check, box mode too); the comment; the `trust/` refusal on runner-direct vault writes |
| `apps/runner/src/devops/requests.ts` | `'fetch.pinned'` in `INSIDE_BOX_RPC`; a line in `TOOLCHAIN_AND_CLONES` |
| `apps/runner/src/runner.ts` | wire `fetchPinned: (msg, params, dirs) => …` with `vaults`, `paths`, config limits |
| `apps/runner/src/config.ts` | `fetchPinned` limits block |
| `apps/runner/src/policy/gate.ts` | `trust/` held like `delivery/` |
| `apps/runner/src/aom/aom-cli.ts` | `fetch-pinned` verb (text and `--json` printing, returns `exitCode`), USAGE line |
| `apps/runner/src/cli.ts` (`doctor`) | `warn` line: `pinned fetch: gpg and gpgv found` / `gpg/gpgv not found — OpenPGP checks of aom fetch-pinned refuse (apt install gnupg gpgv / brew install gnupg)` |
| `packages/shared/src/prompt/devops.ts` | `ENVIRONMENT_HELP_SECTION`: a paragraph for builders (below) |
| `apps/runner/README.md`, `docs/RUNNER.md` | docs (below) |

Role text (both builder help and DevOps notes):

> Need the SHA-256 of an upstream file to pin (a release tarball or binary)? Builders and DevOps run
> `aom fetch-pinned --url <file> --sig <signature URL>` (or `--checksums <SHA256SUMS URL>`). The runner downloads it outside
> your sandbox, checks it against the project's pinned keys and prints the verified SHA-256. Never ask the owner for a hash.
> Raise a Desk question only when it refuses an unknown key (name the fingerprint it prints) or a check fails.

### 9. Docs

- `apps/runner/README.md` "The `aom` CLI (inside a shift)": the verb, the flags, the exit codes and the JSON shape.
- `docs/RUNNER.md`: in "The `aom` command (inside a shift)", a new subsection **"Pinned upstream files (`aom fetch-pinned`)"**.
  It covers the egress path (per-call proxy, allow-list from the list), the limits and config, the quarantine, the logging, the
  host binaries (gpg/gpgv; minisign needs none), and **how to add a pinned key**:
  1. Read the fingerprint from the publisher's own page (never a mirror).
  2. Add the entry to `projects/<folder>/trust/pinned-keys.json` in the project vault: edit the vault clone directly, or change
     it from the web, where the change waits for your yes on this computer.
  3. Run the fetch again.
  Include the FFmpeg entry as the worked example. The doc also says that shifts cannot change the list, and why: the vault is
  read-only to them and `trust/` writes are held.

### 10. Tests (`apps/runner/test/`, offline)

- `fetch-pinned.test.ts`: a local `node:https` server with a throwaway CA. Use the `openssl` PKI helper pattern from
  `doctor-instance-ca.test.ts`, and skip with a clear message when `openssl` is missing. Run the real `startEgressProxy` with the
  test hooks `resolve: () => '127.0.0.1'`, `allowPrivate: true`, `allowedPorts: [<server port>]`, and pass the CA to the TLS
  client. Prefixes in the test list use the server's host name; the "no port in a prefix" rule is relaxed only through the test
  dep that also sets `allowedPorts`.
- `pinned-keys.test.ts`: schema, prefix edge cases (`releases-evil/`, `..`, `%2e`, query, port, userinfo), minisign keyId ↔
  publicKey mismatch, invalid list refuses everything, symlinked file refused.
- `gate-*` test: a `vault.write` to `projects/x/trust/pinned-keys.json` is held.
- Fixtures in `apps/runner/test/fixtures/fetch-pinned/`: `file.txt`; `file.txt.asc` (key A); `file.txt.b.asc` (key B);
  `pgp-a.pub.asc`; `pgp-b.pub.asc`; `SHA256SUMS` + `SHA256SUMS.asc` (key A); `file.txt.minisig` (minisign key M) and
  `minisign-m.pub`; `minisign-n.pub` (other key). Only public keys are committed.
  - **OpenPGP fixtures cannot be generated inside the builder sandbox** (gpg-agent cannot start). Commit a script
    `make-fixtures.sh` (temp `GNUPGHOME`, `%no-protection` batch keys, `gpg --detach-sign --armor`, private keys deleted) and
    ask DevOps to run it outside the sandbox (`aom devops "run apps/runner/test/fixtures/fetch-pinned/make-fixtures.sh in my
    worktree"`). minisign fixtures can be made in the sandbox with `minisign -G -W`.
  - Tampering is done at test time (serve `file.txt` with one byte changed).
- OpenPGP tests run when `gpgv` is found (CI ubuntu-24.04 has it; no CI change needed). Use `describe.skipIf(!hasGpg)` with the
  reason in the name, so a missing binary shows as a skip and never as a pass.

## Acceptance criteria → design

| AC | Where |
| --- | --- |
| FFmpeg 8.1.3 + .asc + pinned key gives a 64-hex SHA-256 and `signature verified` with key name + fingerprint, equal to the owner's pin (ledger f2fba5f7: `7138d28c…78a3`) | §1, §3, §6 OpenPGP; the owner adds the `ffmpeg-release` entry (§4/§9). **Manual check on a real runner** (not in unit tests) |
| Tampered file / other key / key material ≠ pin fail clearly, non-zero, distinct from network errors, no verified hash | §2 exit 3 vs 4, §6 steps 2 and 4, §3 no `sha256` on failure; tests 3 |
| Unknown key refused with a Desk hint naming the fingerprint; the shift cannot add it | §6 step 5, `deskHint`; §4 vault location + `trust/` gate; tests 4 |
| Checksum mode: match gives `checksum matched`; missing entry or other hash fails; signed checksum file | §6 checksum; tests 5 |
| Non-HTTPS, redirect to HTTP, host not allowed, size limit, timeout | §4 coverage, §5 proxy/redirects/limits; tests 6 |
| Never executed or unpacked; no exec bit; outside worktrees; quarantine removed | §5 quarantine; tests 7 |
| In builder and DevOps shifts; in `aom --help` and the docs, with the key-request procedure | §1 roles, §8 USAGE, §9; tests 8 |
| Unit tests with fixture OpenPGP and minisign keys, a local HTTPS server, offline in CI | §10 |

## Risks

- **gpg on the host.** macOS runners need `brew install gnupg`. Without it OpenPGP calls refuse with that message (exit 5, not a
  silent pass), and doctor warns. We do not install it quietly.
- **gpg parsing untrusted input.** We call `gpgv`/`gpg --show-only` only, in a throwaway homedir, boxed on Linux, with a
  timeout.
- **Exfiltration by URL path.** A shift can only fetch under reviewed prefixes, so at worst a publisher's access log sees a
  path. This is no wider than the registries the shift already reaches.
- **Overlap.** `gate.ts` (GWP-27/28/30/31) is a one-line change there. `toolchain/` (GWP-35) is untouched apart from new files
  and an export.
- **The list starts empty.** After merge the owner must add `projects/gwp/trust/pinned-keys.json` with the FFmpeg entry before
  the manual GWP-7 check (the runner and the builder cannot write it).

## Size

Well over 200 changed lines (three new modules, CLI, supervisor, gate, config, docs, tests). The card's risk tier is already
`large`.
