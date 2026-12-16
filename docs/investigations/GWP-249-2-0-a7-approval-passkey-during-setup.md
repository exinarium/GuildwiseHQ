# GWP-249 (2.0 A7): approval passkey during setup

Status: design. Base commit `1ce375658`. Inputs read: GW2-01-SPEC (sections 3, 4, 5.2 C3/C9, 5.9 D5, 5.11 H3), GW2-02-SCREENS (fr-04 to fr-11, w-07, s-01, s-02), GW2-03-DESIGN-NOTES, GW2-04-BUILD-CARDS (A2, A4, A6, A7, A11, C3), and the runner code under `apps/runner/src/policy` and `apps/runner/src/window`.

## 1. The questions

1. Where does the A4 desktop app live, and how does it hand a new passkey to the runner?
2. Can the existing runner passkey code (`policy/passkey.ts`, `policy/passkey-store.ts`, `Approvals.onPasskeyAssertion`) hold a locally registered credential next to the Desk-relayed ones, or does this need a separate local store?
3. How does the local Approvals page accept a passkey "in place of a paired device", with every approval bound to the exact held request?

## 2. Findings

### 2.1 The desktop app does not exist yet

- A4 is **GWP-252** ("2.0 A4: Guildwise desktop app: shell and pairing"). It is in `spec` / `draft`. There is no desktop app in the tree (`apps/` holds `runner`, `server`, `web` only), and the technology is not chosen yet (Electron, Tauri or native are all open).
- A1 (**GWP-232**, the design set in `docs/design/v2/`) is in finalize and not merged. The same files are in the project vault (`projects/gwp/docs/gw2-*`), which is what this design used.
- The card says: "Do not start the setup step before A4 has landed on the working branch." So this card is **blocked on GWP-252** (recorded with `aom block --on dependency`). The runner part below does not need A4, but A4's app is needed for the first acceptance criterion and for the "Create approval passkey" row. The builder works the whole card after A4 merges.

### 2.2 How the runner trusts things today

- **Paired browsers** (`window/pairing.ts`): the browser makes a non-exportable ECDSA P-256 key and asks to pair. `approvals pair <code>` in a terminal, as the runner user, moves the key into `window/devices.json` (sealed with the policy key, `sealIfKeyed`). Each visit signs a single-use nonce over `gw-approvals|<instance>|<port>|<nonce>`, which gives a memory-only session (30 minutes idle). A paired session may then do every change on the page's allowlist (`window/api.ts ChangeSchema`). Each change is a plain POST with the session token, with no signature per change.
- **Desk passkeys (GWP-31, R22)**: the passkey is created on the Guildwise website (RP id = the server's domain). The server sends `passkey.offer`; `passkey-store.ts` keeps it PENDING in `passkey-offers.json`. `passkey trust` (CLI or the page) copies it into `policy.json passkeys[]` (`TrustedPasskeySchema`: credentialId, SPKI, alg, rpId, origin, signCount, workstationId). The Desk relays the assertion; `Approvals.onPasskeyAssertion` runs `checkPasskeyAssertion`, which **first** checks `eligible = passkeyMayApproveRecord/Group` (the three GWP-31 kinds plus the eligible `env.ensure`, ledger 97e1ccbc / a631a760), then the v2 challenge published on the held record (`HeldPasskey`, bound to workstation id + request hash), then the WebAuthn checks. `decidedBy` becomes `passkey`, and the audit line says `device: passkey`.
- The local page is served on `http://127.0.0.1:<port>` only. Every request must carry `Host: 127.0.0.1:<port>` (`localhost` is refused with 421), and every POST needs `Origin: http://127.0.0.1:<port>`.

### 2.3 WebAuthn cannot run on `127.0.0.1`

- A WebAuthn RP id must be a domain. An IP address is never a valid RP id, so `navigator.credentials.create/get` on `http://127.0.0.1:<port>` throws `SecurityError` in every browser.
- `http://localhost` is a secure context, and Chromium's list of origins allowed for WebAuthn includes HTTP pages on `localhost`. Firefox treats `localhost` as a secure context too. The RP id is then `localhost`, which does not depend on the port. Safari on `http://localhost` is **not verified** here; it needs a manual check on a Mac (see risks).
- So the passkey part of the page must be served on `http://localhost:<port>`. The DNS-rebinding defence still holds when the page accepts exactly the two literal loopback hosts (`127.0.0.1:<port>` and `localhost:<port>`): a rebinding page sends its own host name, and that stays refused.

### 2.4 Where the passkey ceremony runs

- The credential has to be usable later **in the browser that opens the local Approvals page**. On Windows, Windows Hello credentials sit in the OS and every browser can use them. On macOS, a Touch ID passkey made in Chrome is stored by Chrome (its profile or iCloud Keychain, depending on version), and one made in an embedded webview needs app entitlements: Electron has Touch ID WebAuthn only since `app.configureWebAuthn` (Electron 41/42) with a keychain-access-group entitlement, and WKWebView (Tauri) needs associated domains, which cannot name `localhost`. Linux has no platform authenticator, so only security keys work there.
- Conclusion: the registration and every assertion run on the runner's own page at `http://localhost:<port>`, **in the user's default browser**. The desktop app starts the registration and follows its state; it does not run WebAuthn itself. This works on all three systems without app entitlements, and the passkey ends up where it is used. (If A4 later proves its webview can create a credential that the default browser can also use, the app may load the same URL in its webview. The runner contract does not change.)

### 2.5 Can `PasskeyStore` / `policy.json passkeys[]` hold the local credential?

**No. Use a separate local store.** Reasons:

1. **Different trust source and limits.** `policy.json passkeys[]` is the Desk path. `checkPasskeyAssertion` limits it to the GWP-31 kinds, because the server serves the page the owner reads. A local credential stands in for a paired browser and may approve every kind the page may approve (everything except `TERMINAL_ONLY`). If both lived in one list, a later change to one path could widen the other, and the ledger decision 97e1ccbc must stay exactly as it is.
2. **Different binding.** Desk credentials bind to the server's RP id and origin plus a workstation id, with the challenge published on the held record and relayed by the server. Local credentials bind to `localhost`, the page origin `http://localhost:<port>` and this instance. The challenge is made by the page process and never leaves this computer.
3. **Lifecycle.** A local credential belongs with the page's other browser trust (`window/devices.json`). It must be dropped when the page port moves, as paired browsers are (`approvals port`, a fresh port pick). Policy passkeys must not be.
4. **Keeping the server out.** Nothing about a local credential may reach the server (acceptance criterion 8). `PasskeyStore` and `policy.passkeys` are fed by and shown next to server offers (the Desk lists trusted ids).

What **is** shared: the WebAuthn assertion checks themselves. The block after "the passkey is trusted" in `checkPasskeyAssertion` (clientData type, challenge, origin, crossOrigin, rpIdHash, UP, UV, sign count, signature for alg -7, -257 and -8) moves into one exported function. Both paths call it. The Desk path keeps its eligibility, challenge and workstation checks in front of it, unchanged.

## 3. Options compared

| | A. Passkey replaces pairing only (sign-in) | B. Passkey sign-in, plus a fresh request-bound touch per approval (**recommended**) | C. No session, every request signed |
|---|---|---|---|
| Request-bound approval (AC 6) | No: a session approves anything | Yes: the assertion covers the exact change, including id and version | Yes |
| Reading the page | Session | Session | Needs a touch to even list items |
| Touches per approval | 0 after sign-in | 1 | 1 per page load and 1 per action |
| G6 "saying no never needs a passkey" | Yes | Yes: refusal works on the passkey session with no second touch | No |
| Code size | Small | Medium | Medium, and the page reload logic gets awkward |

Option B meets the card (request-bound, audited, refuse with the passkey) and spec rule G6.

## 4. Design

### 4.1 Overview

```
Desktop app (A4, GWP-252)                Runner (this card)                       Default browser
-------------------------                ------------------                       ---------------
"Create with Windows Hello" ──run──>  guildwise-runner approvals passkey add --json
                                        writes window/passkey-pending/<id>.json
                     <── {"state":"waiting","url":"http://localhost:P/#passkey-new=<token>"}
opens url in default browser ─────────────────────────────────────────────────>  page: POST /api/passkey/register/options
                                                                                  navigator.credentials.create()  (OS prompt)
                                                                                  POST /api/passkey/register  (or .../failed)
                                        verifies, writes window/passkeys.json (sealed), audits
                     <── {"state":"done",...} | {"state":"failed","reason":...}
row: done / failed + Try again

Later: http://localhost:P/  → "Sign in with your approval passkey" (1 touch) → session(principal = passkey)
       Approve on an item   → POST /api/passkey/change-challenge {change} → get() (1 touch) → POST /api/passkey/change
       Refuse on an item    → POST /api/change {held.deny} on the passkey session (no second touch, G6)
```

The server takes no part: no new message, table, route or log line. `packages/shared` and `apps/server` do not change.

### 4.2 Files and modules

| File | Change |
|---|---|
| `apps/runner/src/policy/passkey.ts` | Extract `verifyWebAuthnAssertion({ credential: {credentialId, publicKey, alg, rpId, origin, signCount}, assertion: {clientDataJSON, authenticatorData, signature}, expectedChallenge, signCountSeen })` → `{ok:true, signCount} \| {ok:false, reason}`. `checkPasskeyAssertion` calls it after its own checks, with the **same reasons in the same order** (existing tests must pass unchanged). |
| `apps/runner/src/window/local-passkeys.ts` (new) | `LocalPasskeyStore(policyRoot, now)`: `list()`, `get(id)`, `add(rec)`, `remove(id \| 'all')`, `noteSignCount(id, n)`, `clear()`. File `window/passkeys.json`, mode 600, written with `writeFileAtomic` + `sealIfKeyed`, read with `checkSeal` exactly like `DeviceStore.devices()` (an unsealed or badly sealed file trusts nothing). `assertNotAgentSession()` on every write. Pending registrations: `window/passkey-pending/<id>.json` (600, 10 minutes, at most 3 waiting, oldest dropped, expired files removed on read like `DeviceStore.pending()`). |
| `apps/runner/src/window/passkey-register.ts` (new) | `registrationOptions(pending, ctx)` and `verifyRegistration(pending, body, ctx)` (section 4.5). No CBOR library is needed (section 4.5). |
| `apps/runner/src/window/pairing.ts` | `SessionStore`: sessions get a principal `{type:'device', keyHash} \| {type:'passkey', credentialId}`. Add `passkeyChallenge()` (reuses the HMAC self-checking nonce) and `signInPasskey(nonce, assertion, store)`. `check()` returns the principal and ends a passkey session as soon as its credential is no longer in `passkeys.json` (as it does for a forgotten device). Add `changeNonce()` / `useChangeNonce()` with the same self-checking nonce scheme and a 2-minute TTL, single use. |
| `apps/runner/src/window/server.ts` | Accept `Host` `127.0.0.1:<port>` **or** `localhost:<port>`. POSTs need `Origin` equal to `http://<that same host>`. New routes in 4.4. On a fresh port pick, also clear `passkeys.json` and pending registrations (one audit line, next to the device clear). |
| `apps/runner/src/window/api.ts` | `applyChange(ctx, who, body)` with `who = {device: string, method: 'paired-browser' \| 'setup-passkey'}`. Every audit line in it carries `method`. New change `localPasskey.remove {credentialId}` (narrowing, allowed on any session). `buildState` adds `allows.approvalPasskeys: [{credentialId, name, createdAt, lastUsedAt?}]` (no public key) and `status.session: 'paired-browser' \| 'setup-passkey'`. Changes on a passkey session go through 4.4, except `held.deny`, `held.denyGroup` and `localPasskey.remove`. |
| `apps/runner/src/window/audit.ts` | `AuditEntry.method?: 'paired-browser' \| 'setup-passkey' \| 'cli'`. `devicePrefix` also accepts `passkey:<first 12 of credential id>`. The line written gets `method` when set. |
| `apps/runner/src/window/cli.ts` | `approvals passkey add [--json] [--name <text>]`, `approvals passkey list [--json]`, `approvals passkey remove <id-prefix> \| --all`. `approvals port` also clears passkeys (text: "Every paired browser and approval passkey is forgotten"). `approvals devices` adds one line: "Approval passkeys: N (approvals passkey list)". |
| `apps/runner/src/window/static/window.js`, `index.html`, `window.css` | Sign-in screen, approve-with-passkey flow, passkey section and the registration page (4.6). |
| `apps/runner/scripts/approvals-screenshots.ts` | Add the passkey sign-in, the passkey section and the registration states. |
| Desktop app (from GWP-252) | The "Create your approval passkey" row and its states (4.7). |
| Docs | 4.9. |

Nothing changes in `policy/approvals.ts`, `passkey-store.ts`, `passkey-kinds.ts`, `grants.ts`, `policy/cli.ts`, `held.ts` or `apps/server`. Local passkey decisions use the existing `decide(id, state, extra, expectedVersion)` / `held.decideGroup(..., 'local', ...)`, so `decidedBy` stays `local`, as for a paired browser.

### 4.3 Data model

`window/passkeys.json` (sealed like `devices.json`):

```ts
const LocalPasskeySchema = z.object({
  credentialId: z.string().regex(/^[A-Za-z0-9_-]+$/).max(1024),
  publicKey: z.string().min(1).max(4096),          // SPKI, base64
  alg: PasskeyAlgSchema,                            // -7 | -257 | -8, as for Desk passkeys
  rpId: z.literal('localhost'),
  origin: z.string(),                               // exactly `http://localhost:<port>` at creation
  name: z.string().max(80),                         // e.g. "Sam’s PC" (the computer name, plain text)
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().optional(),
  signCount: z.number().int().nonnegative().default(0),
  transports: z.array(z.string().max(20)).max(6).optional(),
});
export const LocalPasskeysFileSchema = z.object({ passkeys: z.array(LocalPasskeySchema).max(5).default([]) });
```

`window/passkey-pending/<id>.json`:

```ts
{ id: string /* 16 random bytes b64url */, tokenHash: string /* sha256 hex of the URL token */,
  challenge: string /* b64url 32 random bytes */, userId: string /* b64url 16 random bytes */,
  name: string, createdAt: number, expiresAt: number /* +10 min */,
  state: 'waiting' | 'opened' | 'done' | 'failed',
  reason?: 'cancelled' | 'timed_out' | 'no_authenticator' | 'refused' | 'expired',
  credentialId?: string }
```

The token itself is never stored or logged. Only the CLI output and the URL fragment carry it.

### 4.4 Page API (new and changed routes)

Hosts: `127.0.0.1:<port>` and `localhost:<port>`. Every WebAuthn route below answers **only** on `localhost:<port>` (421 `use http://localhost:<port>` otherwise), because the browser cannot run WebAuthn on the IP address.

| Route | Session | Does |
|---|---|---|
| `GET /api/hello` | no | Adds `approvalPasskey: boolean` (one is registered) and `passkeyHost: 'http://localhost:<port>'`. |
| `POST /api/passkey/register/options {token}` | no | Looks up pending by `sha256(token)`. It must be unexpired and in state `waiting` or `opened`. Sets `opened`. Returns creation options: `rp {id:'localhost', name:'Guildwise approvals'}`, `user {id, name:'<instance> on <computer>', displayName:'Guildwise approvals (<instance>)'}`, `challenge`, `pubKeyCredParams [-7, -257, -8]`, `authenticatorSelection {userVerification:'required', residentKey:'discouraged'}` (no `authenticatorAttachment`, so the OS offers both the platform authenticator and a security key), `attestation:'none'`, `timeout 120000`, `excludeCredentials` = the registered ids. |
| `POST /api/passkey/register {token, credentialId, clientDataJSON, authenticatorData, publicKey, alg, transports?}` | no | `verifyRegistration` (4.5). On success: store, set pending `done`, audit `passkey.register` (method `setup-passkey`, target `passkey <id12>`), return `{ok:true, name}`. On failure: pending `failed` / `refused`, audit `passkey.refused`, 400 with a plain reason. |
| `POST /api/passkey/register/failed {token, reason}` | no | The page reports `NotAllowedError` (→ `cancelled`, or `timed_out` when the full timeout had passed), `NotSupportedError` / no authenticator (→ `no_authenticator`), `InvalidStateError` (→ `refused`, a credential for this computer already exists on that authenticator). Sets pending `failed` + reason. Nothing is stored. |
| `POST /api/passkey/session-challenge` | no | `{nonce, challenge, allowCredentials:[registered ids], rpId:'localhost', timeout:60000}`. `challenge = b64url(sha256("gw-approvals-passkey|<instance>|<port>|<nonce>"))`. |
| `POST /api/passkey/session {nonce, credentialId, clientDataJSON, authenticatorData, signature}` | no | The nonce must be valid and unused (spent either way, as in `signIn`). Then `verifyWebAuthnAssertion` against the stored credential, the recomputed challenge and origin `http://localhost:<port>`. Notes the sign count and `lastUsedAt`, makes a session with principal `passkey`, audits `passkey.signin`. |
| `POST /api/passkey/change-challenge {change}` | passkey | `ChangeSchema.parse(change)` (a refused shape is audited, as today). `changeHash = sha256hex(canonicalJson(change))` (keys sorted, no whitespace). Issues a change nonce. `challenge = b64url(sha256("gw-approvals-change|v1|<instance>|<port>|<credentialId of the session>|<nonce>|<changeHash>"))`. Returns `{nonce, challenge, allowCredentials:[session credential], rpId, timeout:60000}`. |
| `POST /api/passkey/change {change, nonce, credentialId, clientDataJSON, authenticatorData, signature}` | passkey | Spends the nonce. `credentialId` must be the session's. Recomputes `changeHash` from **this** body's `change`, then the challenge, then `verifyWebAuthnAssertion`. Any failure: 403, audit `passkey.refused` with `{reason, target}` and method `setup-passkey`. Nothing is decided. On success it notes the sign count, then `applyChange(ctx, {device:'passkey:<id12>', method:'setup-passkey'}, change)`. |
| `POST /api/change` | any | Unchanged for paired-browser sessions. On a passkey session only `held.deny`, `held.denyGroup` and `localPasskey.remove` pass. Anything else gets 403 `Confirm this with your passkey.` (the page always uses the route above for those). |

**Request binding.** `held.approve` carries `{id, version}` and `held.approveGroup` carries `{id, hash, members[{id, version}]}`, so the signed `changeHash` names the exact item and version. An assertion made for item A recomputes to a different challenge for item B and is refused at the challenge check (`the assertion was not made for this request`). A version that changed after the touch is refused by the existing compare-and-set (`HeldVersionMismatch` → 409 `This item changed; look again.`). On the passkey route that 409 also writes `passkey.refused` with reason `the request changed after it was shown: look again`. A nonce is single use and lives 2 minutes, and the binding includes instance, port and credential, so a replay fails.

**Other changes on a passkey session** (DevOps grant, trust profile, ceiling, deploy mode and so on) also go through `/api/passkey/change`, one touch each. This matches A6 ("Changing them later needs the approval passkey on that computer") and keeps a stolen session token from widening anything.

### 4.5 Registration checks (`verifyRegistration`)

The page sends the outputs of `response.getAuthenticatorData()`, `response.getPublicKey()` (SPKI DER) and `response.getPublicKeyAlgorithm()`. All current browsers have them (Chrome 85+, Firefox 119+, Safari 16+), so the runner needs no CBOR decoder. Checks, in order. The first failure refuses and stores nothing:

1. The pending record exists for `sha256(token)`, is unexpired and not `done`. Then it is used up (state `done` or `failed`) whatever follows.
2. `clientDataJSON`: `type === 'webauthn.create'`, `challenge === pending.challenge`, `origin === 'http://localhost:<port>'` (the current port), `crossOrigin !== true`.
3. `authenticatorData`: length ≥ 55, `rpIdHash === sha256('localhost')`, flags UP (0x01), UV (0x04) and AT (0x40) set. The attested credential id (offset 55, length from bytes 53-54) equals the base64url-decoded `credentialId`.
4. `alg ∈ {-7, -257, -8}`. `publicKey` parses with `createPublicKey({format:'der', type:'spki'})`, and the key type matches the alg (EC P-256 for -7, RSA for -257, Ed25519 for -8).
5. The credential id is not registered yet, and fewer than 5 are registered.

Attestation is `none`. The trust anchor is the one-time token from the local CLI (4.6), the same trust as `approvals pair`: only someone who can run the runner CLI as the runner user can start a registration.

### 4.6 CLI and the hand-over from the desktop app

**`guildwise-runner approvals passkey add [--json] [--name <text>]`**

- Refused in an agent session (`assertNotAgentSession`) and when the approvals page has no port yet ("Start the runner once first").
- Creates the pending record and the token. The URL is `http://localhost:<port>/#passkey-new=<token>`. The fragment never reaches a server log.
- Without `--json` (terminal users, A11 machines with a screen): prints the link and "Open this link in your browser on this computer and follow the prompt", then waits and prints the result. Needs a TTY, like `approvals pair`.
- With `--json` (the desktop app): writes one JSON line per state change on stdout and exits when the state is final:
  `{"state":"waiting","url":"...","expiresAt":"..."}` → `{"state":"opened"}` → `{"state":"done","credentialId":"<12 chars>","name":"Sam’s PC"}` or `{"state":"failed","reason":"cancelled|timed_out|no_authenticator|refused|expired"}`. Exit code 0 for `done`, 2 for `failed`. It polls the pending file every 500 ms. The runner process (the page) changes it, and the CLI only reads it.
- The desktop app runs the CLI the way it runs every runner command (on Windows through `wsl -d <distro> -u <runner user> --`, as `localCommand` builds it; A2's `doctor --json` uses the same route). **This is the hand-over: the runner CLI with JSON output, not a new local API.**

**`approvals passkey list [--json]`**: name, created, last used, the first 12 characters of the id. No public key. A2's "approval passkey present" check (GWP-2xx A2) reads `--json`.

**`approvals passkey remove <id-prefix> | --all`**: removes, audits `passkey.remove` (method `cli`). Open passkey sessions end on their next request.

### 4.7 The setup step in the desktop app (after GWP-252)

The step is the "Create your approval passkey" row of the "Connect this computer" check list (C3, fr-07). Words come from GW2-02-SCREENS fr-04 to fr-11. The vocabulary of GW2-01-SPEC section 4 is used (Computer, Guildwise app, Approval passkey).

| State | Drawn? | Title / line | Action |
|---|---|---|---|
| Empty (to do / current) | Yes, fr-07 (Windows), fr-11 (macOS) | "Create your approval passkey" / Windows: "Windows Hello signs your approvals. Replaces pairing codes and fingerprints." macOS: "Touch ID signs your approvals." | Windows "Create with Windows Hello"; macOS "Create with Touch ID" |
| Empty, Linux | Not drawn | Same title / "A security key signs your approvals. Replaces pairing codes and fingerprints." | "Create with a security key" |
| Waiting (OS prompt open) | Not drawn (the row state "running" of C2 is) | Title / "Finish in the window that opened." | none (spinner) |
| Failed, cancelled or timed out | Not drawn (row state "failed") | "The passkey was not created." / "The window was closed or timed out. Nothing was saved." | "Try again" |
| Failed, no authenticator | Not drawn | "This computer has no Windows Hello or Touch ID." / "Plug in a security key, then try again." | "Try again" |
| Failed, refused | Not drawn | "The passkey was not created." / "This computer did not accept it. Nothing was saved." | "Try again" |
| Done | Shown in s-01 / s-02 | Title / "Created on {computer}" | none |

- The button runs `approvals passkey add --json --name "<computer name>"`, opens the `url` in the default browser and maps the JSON states to the row. "Try again" runs a new `add`. An old pending record just expires.
- The Windows Hello or Touch ID window itself also offers a security key, so no separate security-key button is needed on Windows or macOS.
- **No skip button**, because none is drawn. The row is a check like the others ("needs you" or "failed"). It must not stop the "Connect to <organization>" row, so setup can finish with the passkey row still open. Settings "Approval passkey" (D4, GWP-236) then shows it, and terminal pairing stays documented. A4 owns the row order and blocking rules. The builder confirms this with the GWP-252 design.
- All undrawn words go into **one words file** in the desktop app (or a `passkeyWords` block in the runner page for the page words), pending the owner's confirmation. This is the same pattern the owner accepted for B4/B6 (ledger fcf7c081).

### 4.8 The local Approvals page

Plain JS in `src/window/static/window.js`, no new dependencies:

- **Start.** Read `/api/hello`.
  - On `localhost` with `approvalPasskey: true` and `window.PublicKeyCredential` present: first button "Sign in with your approval passkey". Second: the existing "Pair this browser".
  - On `127.0.0.1` with no paired key and `approvalPasskey: true`: one line, "Use your approval passkey" → link to `http://localhost:<port>/`.
  - Paired-browser sign-in is unchanged on both hosts. A paired key is per origin, so a browser paired on `127.0.0.1` pairs separately on `localhost`.
- **Fragment `#passkey-new=<token>`.** The registration page. Remove the fragment from the URL at once (`history.replaceState`). Show "Create your approval passkey" with the computer name and a button. **The browser needs a user gesture for `create()` in Safari**, so the page always shows the button, even though the app already showed one. Then options → `create()` → register, or report the failure. Done: "Approval passkey created. You can close this tab." plus a link to sign in.
- **Approving on a passkey session.** The existing confirm dialog (`confirmHeld`) keeps its text and request code. Its yes button reads "Allow with passkey" (the drawn button of w-07). On click: change-challenge → `get()` → `/api/passkey/change`. A 403 or 409 shows the reason and refreshes the item. Groups work the same with `held.approveGroup`. "Yes, and always for these folders" and `--pin` stay exactly as they are (the change body carries them, so they are signed too).
- **Refusing on a passkey session.** The existing "No" goes to `/api/change` with no second touch (G6). The audit line says `method: setup-passkey`.
- **Section "Approval passkey"** next to the existing passkeys block: each local passkey as "Created on {name}", created date, last used, and **Remove** (`localPasskey.remove`). Empty: "No approval passkey on this computer." plus the command `approvals passkey add`. The existing "Passkeys" (Desk-trusted) block stays separate and unchanged.

### 4.9 Docs

- `apps/web/src/help/articles/install-troubleshooting.md` `#approvals-pair`: lead with "Sign in with your approval passkey" at `http://localhost:<port>`, how to create one (the desktop app, or `guildwise-runner approvals passkey add`), then "Or pair this browser" with the terminal steps as today. Update `#approvals-port` (a port move also forgets approval passkeys) and `#approvals-windows` as the Windows result turns out (risk R2).
- `docs/RUNNER.md` "Approvals on this computer": the new commands; the security points (two loopback hosts, passkey routes on `localhost` only, the store and its seal, request-bound challenge text, one touch per approval, refuse without a second touch, port move clears). "Passkey approvals from the Desk" stays, with one sentence that the setup passkey is a different, local thing and does not widen what the Desk can approve.
- `docs/USER-GUIDE.md` section 3.4c (the page) and `apps/web/src/help/articles/workstations-and-installer.md` (Passkey approvals section): one paragraph each, passkey route first, pairing as the alternative.
- `CHANGELOG.md` entry.

## 5. Acceptance criteria → design

| # | Criterion | Where it is met |
|---|---|---|
| 1 | Setup shows the step with the drawn words and layout | 4.7 (after GWP-252) |
| 2 | Platform authenticator or security key → success; runner lists it | 4.4 register, 4.5, 4.6 `passkey list`; the page section 4.8 |
| 3 | Empty, waiting and failed states; cancel or timeout → failed + retry, nothing stored | 4.4 `register/failed`, 4.6 JSON states, 4.7 table; 4.5 stores only after every check |
| 4 | Machine without `approvals pair`: approve with the passkey, the action proceeds | 4.4 session + change; `applyChange` → `deps.decide` (the same tick as paired browsers) |
| 5 | Refuse with the passkey, the action does not run | 4.4 `/api/change` `held.deny` on a passkey session |
| 6 | Assertion for one item cannot approve another; refused and audited | 4.4 request binding (changeHash), `passkey.refused` audit |
| 7 | Audited like a paired device, recording the setup passkey | 4.2 audit `method: 'setup-passkey'`, `device: passkey:<id12>` on the same `window/audit.log` lines |
| 8 | Stored only on that computer; the server never sees or verifies it | 4.1: no server or shared change; `window/passkeys.json` under the policy dir |
| 9 | After removal it approves nothing | 4.3 store, 4.4 session `check()` ends, verifier finds no credential; `passkey remove` / `localPasskey.remove` |
| 10 | Terminal pairing still works next to the passkey | `DeviceStore`, `/api/pair`, `/api/session` unchanged; both principals coexist in `SessionStore` |
| 11 | Desk passkeys still work, still three kinds | `checkPasskeyAssertion` keeps its order; only the WebAuthn tail is extracted; `policy.passkeys`, `passkey-kinds.ts` untouched |
| 12 | Terminal installer without the app still works and offers pairing | No installer or setup change; `approvals passkey add` is an extra, optional command |
| 13 | Help and runner docs | 4.9 |

## 6. Tests

**Unit, `apps/runner/test`** (run per file):

- `local-passkeys.test.ts` (new): add, list, remove, `--all`; the file is under the policy dir with mode 600 and sealed; a planted unsealed or badly sealed file trusts nothing; the max of 5; pending expiry and pruning; writes refused with `AOM_SHIFT_TOKEN` set.
- `window-passkey.test.ts` (new), using a software authenticator in the test (ES256 key from `generateKeyPairSync`, authData and clientData built by hand, as `policy-passkey.test.ts` already does):
  - Registration ok. Then wrong token, reused token, expired token, wrong origin (`127.0.0.1` / another port), wrong type, wrong challenge, UV missing, credential id mismatch, bad SPKI, alg mismatch: each refused, nothing stored, audit written.
  - `register/failed`: state and reason, nothing stored.
  - WebAuthn routes on `Host: 127.0.0.1` → 421. `Host: localhost:<port>` with `Origin: http://127.0.0.1:<port>` → 403. `Host: evil.test` → 421.
  - Passkey sign-in ok, replayed nonce refused, removed credential refused, a session ends after removal.
  - Approve with an assertion: item approved and `deps.decide` called with the version; audit `held.approve` with `method: 'setup-passkey'`.
  - Assertion for item A sent with item B's change → 403 + `passkey.refused`. Version changed after the challenge → 409 + `passkey.refused`. Nonce reused → refused. Lower sign count → refused.
  - Group approve with an assertion (`held.approveGroup`). Group deny on the session.
  - `held.deny` on a passkey session without a touch works. `devops.grant` on `/api/change` from a passkey session → 403, and via `/api/passkey/change` → ok.
  - No paired device at all: the full approve flow works.
  - Paired-browser sign-in and a paired approve still work with a passkey registered (coexistence).
- `window-approvals-cli.test.ts` or the existing CLI test: `approvals passkey add --json` state lines (simulate the page by editing the pending file through the store), `list --json`, `remove`, and `approvals port` clearing passkeys.
- Regression, unchanged and passing: `policy-passkey.test.ts`, `policy-passkey-approvals.test.ts`, `policy-approvals.test.ts`, `approvals-local-steps.test.ts`, `held-groups.test.ts`, `window-server.test.ts`, `window-page.test.ts`, `pairings.test.ts`. `window-server.test.ts` has a case that `Host: localhost` gets 421. **It changes on purpose** (it now answers). The builder updates that unit test and says so in the handoff.

**Desktop app (after GWP-252)**: a component or unit test of the row for every state in 4.7 with a fake CLI that prints the JSON lines; Try again starts a new `add`; a `failed` line leaves the row failed and stores nothing (the runner test covers storage).

**E2E (tester, new spec, no change to existing specs)**: Playwright Chromium with a CDP virtual authenticator (`WebAuthn.enable`, `WebAuthn.addVirtualAuthenticator {protocol:'ctap2', transport:'internal', hasUserVerification:true, isUserVerified:true}`) against `http://localhost:<port>`. The four test-plan scenarios: register via `approvals passkey add` → approve a held item → action runs + audit line; refuse; pair a browser with `approvals pair` on the same machine and approve with it; remove the passkey → next sign-in and approval refused. The existing combined specs use `127.0.0.1` and keep working.

**Manual (UAT)**: Windows Hello on Windows 11 (runner in WSL, browser on Windows: risk R2), Touch ID in Safari and in Chrome on macOS (risk R1), a security key on Linux in Firefox and Chrome. Check that the server DB and logs hold no credential (`grep` of the server log and a search for the credential id in the database).

## 7. Risks and open points

- **R1, Safari on `http://localhost`.** Chromium and Firefox allow WebAuthn there. Safari is not verified. If Safari refuses, macOS users with Safari as their default browser need Chrome or Firefox for the local page, or the page must be served over HTTPS on localhost (a local certificate, a much larger change). The builder checks this first on a Mac (a 5-minute test page), and the result goes in the card thread. This is not a backlog item.
- **R2, Windows reachability.** Today's help (`#approvals-windows`) says the local page does not open from a Windows browser because the runner lives inside WSL. Windows Hello needs a Windows browser on `http://localhost:<port>`. With WSL2 localhost forwarding (the default) or mirrored networking, a Windows browser reaches a port the distro binds on loopback. This must be confirmed on the Windows UAT machine. If it does not work, the desktop app (A4/A5) runs a loopback relay on Windows `localhost:<port>` to the distro. The relay passes the Host header unchanged, and the runner code does not change. Owner of the fix: GWP-252 / GWP-251 (A5). This card's builder records the finding.
- **R3, agents and the CLI.** `approvals passkey add --json` needs no TTY, because the app has none. An agent that could run the runner CLI as the runner user with access to the policy dir could register its own software credential. Agents run in the private space without the policy dir, and `assertNotAgentSession` refuses shift environments, which is the same guard that protects `devices.json`. This matches the existing review note on `approvals pair` (macOS). No new exposure, but the reviewer should look at it.
- **R4, the shared RP id `localhost`.** Every local site shares the RP id `localhost`. `allowCredentials` limits the prompt to this instance's ids, and the instance and port are in every challenge, so a UAT credential cannot sign for prod. A browser's passkey manager may list the credential as "localhost", so `user.displayName` says "Guildwise approvals (<instance>)".
- **R5, undrawn words.** The waiting, failed and Linux words are not drawn (4.7). They are built from drawn words and kept in one words file, pending the owner's confirmation (as for B4/B6). The handoff mentions this.
- **Rare cases** (no authenticator and no security key; a lost security key; Windows Hello reset by IT): the failed row plus terminal pairing cover them. They are noted in the card thread, with no backlog cards, as the card asks.

## 8. Order and size

- Blocked on **GWP-252** (A4) and **GWP-232** (A1, `docs/design/v2/`). Only the design runs until they merge.
- Grouped with GWP-259 (C3, phone passkeys) in `approval-passkey`. C3 is a server and web WebAuthn path for Desk items. It shares no code with this card beyond the idea, and must not reuse the local store.
- Size: large. About 900 to 1,300 changed lines over the runner (two new modules, server, api, pairing, audit, cli, page JS), the desktop row, tests and docs. It also crosses a security boundary (a new trust path for the local page). Recorded as `risk large`.
