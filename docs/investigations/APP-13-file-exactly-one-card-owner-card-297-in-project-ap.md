# The desktop app sets up a computer against a server with a private certificate authority

Design for `apps/desktop`. Repository GuildwiseHQ, base branch `development`.

## The question

People who host Guildwise themselves often use their own certificate authority (CA), for example Caddy's internal CA, step-ca, or a company CA. Today the desktop app cannot reach such a server:

- The main process reaches the server with Node's global `fetch`, which trusts only the bundled public roots. That covers the installer script (`prepareInstall`, `fetchWindowsScript` in `src/main/index.ts`), the Windows progress report (`reportProgress`, `POST /desktop/progress`) and the update manifest and download (`src/main/updates.ts`). Each of these calls fails with `fetch failed`, and the person only sees "The server did not answer".
- `installCommand` (`src/core/installer.ts`) never passes `--ca-file` to the installer, even though the installer already supports it.
- The only workaround today is the terminal installer, or starting the app with `NODE_EXTRA_CA_CERTS`. The card forbids that setting.

The card asks for this:

1. Detect an untrusted certificate and name the server.
2. Let the person choose the CA file, show who it belongs to, its end date and its fingerprint, and ask for a yes.
3. Use the CA for that one server only: for the app's own calls, for updates, and for the installer.
4. Let the person see and remove the saved choice, and say clearly when the CA has expired or the server's certificate has changed.
5. Refuse bad files with a reason.

## Findings

### Where the app talks to a server (TLS)

| Call | File | Today | Must change |
|---|---|---|---|
| Fetch the installer script (Linux, macOS) | `main/index.ts` `prepareInstall` | `fetch(installerUrl(...))` | yes |
| Fetch windows.ps1 for every Windows phase | `main/index.ts` `fetchWindowsScript` | `fetch(installerUrl(server,'win32'))` | yes |
| Windows progress report with the link token | `main/index.ts` `reportProgress` | `fetch(\`${link.server}/desktop/progress\`)` | yes |
| Update manifest and signature | `main/updates.ts` → `core/update/check.ts` | `fetch(url,{redirect:'error'})` | yes |
| Update download | `main/updates.ts` → `core/update/download.ts` | `fetch(u,{redirect:'error'})` streamed | yes |
| App API (status, checks, fix, pair, passkey, …) | `main/index.ts` `apiClient` → `core/app-api-client.ts` | `http://127.0.0.1:<port>`, loopback | **no**: no TLS here |
| Pairing with a code when the runner is already installed | `Controller.pair` → app API or `guildwise-admin pair` | the **runner** talks to the server | no (see Limits) |
| Pairing by download link | `Controller.pairByLink` → app API | the **runner** talks to the server | no (see Limits) |

Updates go only to `updateServer(SERVERS)`, which is the build's default server. A self-hosted build that compiles in its own default server therefore gets its updates through the saved CA for that origin. Nothing in the update path needs to know about the CA except the fetch it is given.

### The installer's CA option (checked, nothing to change)

`apps/server/src/installer/templates/common.sh`:

- The option is `--ca-file <pem file>`, or `GUILDWISE_CA_FILE`. It is accepted together with `--app` (the flag list at lines 406–407).
- `validate_flags` needs a readable file that contains `-----BEGIN CERTIFICATE-----`. **DER is refused, so the app must always store PEM.**
- `server_curl` downloads with `curl --cacert <file>`, which replaces the default roots for that server. TLS checks stay on.
- `install_runner_ca` copies the file into the runner root, and the dedicated service gets a root-owned copy through `guildwise-admin service install --ca-file` (`installRunnerCa`). The runner service then trusts the CA as `NODE_EXTRA_CA_CERTS`. That is the **runner's** own process, which is allowed. The card's ban applies to the app's process.
- The installer runs as root and reads the file by redirect (`<"${OPT_CA_FILE}"`). A 0600 file in the person's app data folder is therefore readable. The paths are quoted, so the space in macOS's `Application Support` is fine (`elevate.ts` quotes arguments for `do shell script`).
- **`windows.ps1` has no CA option.** On Windows the app can use the CA for its own calls, but it cannot pass the CA to the Windows installer or to the runner inside WSL. Adding that needs a change in `apps/server`, which is out of scope. I'll raise it as a backlog suggestion.

### Ways to add a CA for one request (compared)

| Option | Per-origin only | New dependency | Testable in vitest | Verdict |
|---|---|---|---|---|
| A. `node:https.request` / `tls.connect` with `ca: [pem]` and `agent: false` for the saved origin; global `fetch` unchanged for everything else | yes | none | yes, against real HTTPS test servers | **chosen** |
| B. `undici` `Agent({connect:{ca}})` as `dispatcher` for `fetch` | yes | `undici` (not in apps/desktop); mixing an npm undici Agent with Node's bundled fetch is fragile across versions | yes | rejected |
| C. Electron `session.setCertificateVerifyProc` / `net.fetch` | per session; custom host filtering needed | none | no: needs Electron, and the verify callback takes over all verification | rejected |
| D. `NODE_EXTRA_CA_CERTS`, `tls.setDefaultCACertificates`, `https.globalAgent.options.ca`, OS trust store | no: process-wide | — | — | **forbidden by the card** |

Option A notes:
- Node's `ca` option **replaces** the default roots for that connection. For the saved origin the app then trusts only that authority, which pins it. This is what the card wants: if the server later moves to another CA, even a public one, the app says "changed" and asks again. It does not fall back quietly.
- The hostname check (`checkServerIdentity`) stays on, because `rejectUnauthorized` stays at its default (`true`). It is never set anywhere.
- Electron's Node uses BoringSSL. The verify error codes Node exposes are the same names (`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `SELF_SIGNED_CERT_IN_CHAIN`, …), so the classification works in the app and in the unit tests alike. `crypto.X509Certificate` (with `.ca`, `.fingerprint256`, `.validTo`, `.subject`, `.toString()`) is available in Electron 45's Node 22.

### Telling the TLS failures apart

Global `fetch` throws `TypeError('fetch failed')`, and the `cause` carries `code`. `tls.connect` and `https.request` errors carry `code` directly. Walk `err` → `err.cause` (at most 5 levels) and sort the codes like this:

- **untrusted** (offers the CA choice): `UNABLE_TO_GET_ISSUER_CERT`, `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `SELF_SIGNED_CERT_IN_CHAIN`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `CERT_UNTRUSTED`, `CERT_SIGNATURE_FAILURE`.
- **hostname**: `ERR_TLS_CERT_ALTNAME_INVALID`. Keeps today's message, with no CA choice.
- **expired certificate**: `CERT_HAS_EXPIRED`, `CERT_NOT_YET_VALID`. Keeps today's message. A *saved CA* that has expired is caught earlier by the app's own clock, see below.
- anything else (`ECONNREFUSED`, `ENOTFOUND`, timeout, HTTP status): today's message.

## Recommendation and design

Option A, split into small, testable core modules plus thin wiring in `main/`. No change in `apps/server` or `packages/shared`.

### New: `apps/desktop/src/core/server-ca.ts` (pure logic and storage, no Electron)

```ts
export const MAX_CA_FILE_BYTES = 64 * 1024;

export type CaRefusal = 'too-large' | 'private-key' | 'not-certificate' | 'several' | 'not-ca' | 'expired';
export interface CaInfo { pem: string; subject: string; validTo: string /* ISO */; fingerprint256: string /* AB:CD:… */ }
export interface SavedCa extends Omit<CaInfo, 'pem'> { origin: string; file: string }
export type TlsFailure = 'untrusted' | 'hostname' | 'expired-cert';

/** https origins only (scheme, host, port as URL.origin has them); null for http: or a bad address. */
export function httpsOrigin(server: string): string | null;

/** Checks run in this order; the first that fails is the reason. */
export function readCaFile(bytes: Uint8Array, now: Date): { ok: true; ca: CaInfo } | { ok: false; reason: CaRefusal };
//  1. bytes.length > MAX_CA_FILE_BYTES            → 'too-large'
//  2. latin1 text matches /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ → 'private-key'
//  3. PEM: the CERTIFICATE blocks; 0 → 'not-certificate', >1 → 'several'
//     not PEM: try new X509Certificate(bytes) (DER); if that throws, try crypto.createPrivateKey({key,format:'der',type:'pkcs8'|'pkcs1'|'sec1'})
//     → 'private-key' when one parses, else 'not-certificate'
//  4. x509.ca === false                           → 'not-ca'
//  5. new Date(x509.validTo) < now                → 'expired'
//  ok: pem = x509.toString() (normalised: only the certificate is ever kept, never the rest of the file)
//      subject = the CN (and O when present) from x509.subject, e.g. "Acme Internal Root CA (Acme Ltd)"

export function tlsFailure(err: unknown): TlsFailure | null;

/** The saved CAs in `<dir>`: servers.json (index) + one <sha256(origin)[0..16]>.pem per origin. Folder 0700, files 0600. */
export function caStore(dir: string): {
  list(): SavedCa[];
  get(origin: string): (SavedCa & { pem: string }) | null; // null when the pem is missing or its fingerprint ≠ the index's
  save(origin: string, ca: CaInfo): SavedCa;               // writes the pem first, then the index (atomic rename)
  remove(origin: string): void;                            // deletes the index entry and that origin's pem
};

export const isExpired = (ca: { validTo: string }, now: Date): boolean => new Date(ca.validTo) < now;
```

- Index schema (zod): `{ version: 1, servers: Record<origin, { file, subject, validTo, fingerprint256, savedAt }> }`. A file that is missing or does not parse counts as "no CAs saved". It must never make the app crash.
- There is one pem file per origin, so removing one origin never touches another.
- Storage folder: `join(app.getPath('userData'), 'server-ca')`, inside the app's own data folder. Nothing goes to the OS store.

### New: `apps/desktop/src/core/server-fetch.ts` (Node `https`/`tls`, no Electron)

```ts
export interface ServerResponse {
  status: number; ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer>;
  chunks(): AsyncIterable<Uint8Array>;
}
export type ServerFetch = (url: string, init?: { method?: string; headers?: Record<string,string>; body?: string;
  signal?: AbortSignal; redirect?: 'error' | 'manual' }) => Promise<ServerResponse>;

export class ServerCaError extends Error {
  constructor(readonly kind: 'untrusted' | 'ca-expired' | 'ca-changed', readonly origin: string) { super(kind) }
}

/** One request with `ca: [pem]` for this connection only (agent: false, rejectUnauthorized left at its default). */
export function httpsWithCa(url: string, init: …, pem: string): Promise<ServerResponse>;

/**
 * The one fetch the main process uses for the server:
 *  - https origin with a saved CA: expired by `now()` → throws ServerCaError('ca-expired') without connecting;
 *    else httpsWithCa; an 'untrusted' TLS failure → ServerCaError('ca-changed').
 *  - anything else: the global fetch as today; an 'untrusted' TLS failure on an https origin → ServerCaError('untrusted').
 *  - every other error is rethrown unchanged (today's messages stay).
 */
export function serverFetch(d: { caFor(origin: string): { pem: string; validTo: string } | null;
  now(): Date; fetch: typeof fetch }): ServerFetch;

/** One TLS handshake to the origin (tls.connect; servername only when the host is not an IP), 10 s limit. */
export function probeServer(origin: string, pem?: string): Promise<'ok' | TlsFailure | 'unreachable'>;

/** Adapters for core/update: redirect as error (3xx → throw), as the updater's `redirect:'error'` does today. */
export function updateFetch(f: ServerFetch): Fetch;          // core/update/check.ts Fetch
export function updateStream(f: ServerFetch): FetchStream;   // core/update/download.ts FetchStream
```

- `httpsWithCa` never follows redirects. A 3xx comes back as a status, or throws when `redirect:'error'`. Callers already treat a non-ok status as a failure. Use a 30 s socket timeout and honour `signal`.
- Global `fetch` responses are wrapped to the same shape (`chunks()` = `Readable.fromWeb(res.body)`). This keeps behaviour for publicly trusted servers byte-for-byte as it is today (AC 10).

### Changed: `apps/desktop/src/core/installer.ts`

```ts
export function installCommand(os, o: { script; forUser; progress; pairingCode?; server?; caFile?: string }): Command
// Linux/macOS: …, ...(o.server ? ['--server', o.server] : []), ...(o.caFile ? ['--ca-file', o.caFile] : []), ...pairing
// win32: unchanged (windows.ps1 has no CA option)
```

With no `caFile` the output must be exactly what it is today. An existing test already pins that, so keep it.

### New: `apps/desktop/src/core/prepare-install.ts` (moved out of main so it can be tested)

Move the body of `prepareInstall` from `main/index.ts` here, with its dependencies injected: `{ os, fetch: ServerFetch, caFileFor(origin): string | null, tmp(): string, user(): string, random(n) }`. It adds `caFile: caFileFor(httpsOrigin(server))` to `installCommand`. `main/index.ts` keeps only the wiring. `fetchWindowsScript` and `reportProgress` switch to `serverFetch` in place: keep them in main, or move `fetchWindowsScript` next to it, whichever the builder prefers.

### Changed: `apps/desktop/src/main/updates.ts`

Add `fetch: ServerFetch` to `UpdateHost`. Use `updateFetch(host.fetch)` for `Updater.fetch` and `updateStream(host.fetch)` in `download`. **`core/update/trust.ts`, `gate.ts` and `check.ts`'s signature logic do not change.** The CA only affects TLS, and the minisign check stays exactly as it is.

### Changed: `apps/desktop/src/main/index.ts`

- One `store = caStore(join(app.getPath('userData'), 'server-ca'))`. **Create it after `app` is ready**, or lazily, because `getPath` needs it. One `const sfetch = serverFetch({ caFor: (o) => store.get(o), now: () => new Date(), fetch })`.
- `prepareInstall`, `fetchWindowsScript` and `reportProgress` use `sfetch`. `startUpdates({... fetch: sfetch })`.
- The `Controller` gets a `serverCa` dependency:
  ```ts
  serverCa: {
    pick: async () => { const r = await dialog.showOpenDialog(win!, { properties: ['openFile'],
        filters: [{ name: 'Certificate', extensions: ['pem','crt','cer','der'] }, { name: 'All files', extensions: ['*'] }] });
      if (r.canceled || !r.filePaths[0]) return null;
      const st = await stat(r.filePaths[0]); if (!st.isFile()) return { bytes: new Uint8Array() };
      if (st.size > MAX_CA_FILE_BYTES) return 'too-large';           // never reads a large file
      return { bytes: await readFile(r.filePaths[0]) } },
    probe: (origin, pem) => probeServer(origin, pem ?? store.get(origin)?.pem),
    list: () => store.list(), save: (o, ca) => store.save(o, ca), remove: (o) => store.remove(o),
  }
  ```
- IPC `server-ca`: accept only `'choose' | 'confirm' | 'cancel'` or `{ remove: string }`, and ignore anything else (the same pattern as `safety` and `link`). The preload bridge gets `serverCa: (a: unknown) => ipcRenderer.invoke('server-ca', a)`.
- **Never** set `process.env.NODE_EXTRA_CA_CERTS`, `https.globalAgent`, `tls.setDefaultCACertificates` or `rejectUnauthorized`.

### Changed: `apps/desktop/src/core/controller.ts` (state and actions)

New optional dependency `serverCa?` (the shape above), so existing tests and e2e specs that build a `Controller` without it keep working. New state:

```ts
export type ServerCaView =
  | { state: 'untrusted' | 'expired' | 'changed'; server: string; host: string; expiredOn?: string }
  | { state: 'confirm'; server: string; host: string; subject: string; validTo: string; fingerprint256: string }
  | { state: 'checking'; server: string; host: string }
  | { state: 'refused'; server: string; host: string; reason: CaRefusal | 'no-match' | 'hostname' | 'unreachable' };
// ControllerState: serverCa: ServerCaView | null; savedCas: SavedCa[] (list fields only, never the pem)
```

Private fields, which never go into the state: `caRetry: { server: string; code?: string } | null` and `caChosen: CaInfo | null`.

Flow:

1. `install(server, code)`, before anything else, on every OS including Windows (the Windows flow swallows preflight errors, so it has to be checked here). If `d.serverCa` is set and `httpsOrigin(server)` is not null:
   - If a saved CA for that origin has expired by `now()`, set `serverCa: {state:'expired', expiredOn}` and stop.
   - Otherwise run `probe(origin)` and read the result:
     - `'untrusted'` means `serverCa: {state: saved ? 'changed' : 'untrusted'}`; stop.
     - Anything else goes on to today's path, so a wrong hostname, no network or a wrong address keeps the banner `installFailed`/`installNoServer`.
   - Keep `caRetry = {server, code}`. The phase stays `not-installed`.
2. Fallback: if `prepareInstall` throws a `ServerCaError` (for example the server changed between the probe and the fetch), map it to the same states instead of the `installNoServer` banner.
3. `chooseServerCa()` is allowed in `untrusted | expired | changed | refused`. It calls `pick()`:
   - `null` (cancelled) changes nothing.
   - `'too-large'` gives `refused`.
   - Otherwise `readCaFile(bytes, now)`: a refusal reason gives `refused`; ok gives `caChosen = ca` and state `confirm` with subject, validTo and fingerprint256. **Nothing is saved yet.**
4. `confirmServerCa()` is allowed only in `confirm`. It sets `checking`, then runs `probe(origin, caChosen.pem)`:
   - `'ok'` calls `save(origin, caChosen)`, refreshes `savedCas`, clears `serverCa` and `caChosen`, then continues `install(caRetry.server, caRetry.code)`. The person already pressed Set up, and the next thing they see is the system prompt they expected.
   - `'untrusted'` gives `refused: 'no-match'`, `'hostname'` gives `refused: 'hostname'`, and anything else gives `refused: 'unreachable'`. Nothing is saved.
5. `cancelServerCa()` clears `serverCa`, `caChosen` and `caRetry`. Nothing is saved, and the server stays untrusted.
6. `removeServerCa(origin)` calls `remove(origin)` and refreshes `savedCas`. The next install to that origin is refused again, with the `untrusted` state.
7. **There is no skip, continue-anyway or insecure action**: not in the state, not in the IPC, not in the bridge. A test checks this.

`savedCas` is read in the constructor (`d.serverCa?.list() ?? []`) and after every save or remove.

### Changed: `apps/desktop/src/core/words.ts` (new `caWords`, all `// undrawn`)

- `untrusted(host)`: "{host} uses a certificate this computer does not trust." Body: "If your team runs this server with its own certificate authority, choose that authority's certificate file." Button: "Choose certificate file…"
- `expired(host, date)`: "The certificate authority saved for {host} expired on {date}. Choose its new certificate file."
- `changed(host)`: "{host} no longer has a certificate from the authority saved for it. Choose the certificate file of its current authority, or ask whoever runs the server."
- `confirm(host)`: "Trust this certificate authority for {host} only?" Labels: "Belongs to", "Valid until", "Fingerprint (SHA-256)". Note: "Compare the fingerprint with the one whoever runs the server gave you." Buttons: "Trust for {host}" and "Cancel".
- `checking(host)`: "Checking {host} with this certificate…"
- `refused(reason, host, date?)`, each ending "Nothing was saved.":
  - too-large: "The file is larger than 64 KB, too large to be a certificate."
  - private-key: "The file holds a private key. Choose the certificate only and keep the key secret."
  - not-certificate: "The file is not a certificate."
  - several: "The file holds more than one certificate. Choose the file with your authority's own certificate."
  - not-ca: "This is a server's certificate, not the certificate of an authority."
  - expired: "This certificate expired on {date}."
  - no-match: "{host}'s certificate was not issued by this authority."
  - hostname: "{host}'s certificate does not name {host}."
  - unreachable: "{host} did not answer."
- Saved list: title "Certificate authorities you trust". Row fields: server, Belongs to, Valid until (marked "expired" when past), fingerprint. Button "Remove". Avoid the old words that `plain-words.test.ts` rejects (for example "runner" and "agents").

### Changed: `apps/desktop/src/renderer/App.tsx` and `preload/index.ts`

- `ServerCaPanel`: rendered above `PairPanel` when `state.serverCa` is set (`role="alert"` for untrusted, expired, changed and refused; `data-testid="server-ca-<state>"`). The confirm view shows the three fields, with the fingerprint in a monospace `<code>`, plus Trust and Cancel.
- `SavedCas`: a `<details>` section, rendered only when `state.savedCas.length > 0`, in both the setup screen and the connected screen. When both lists are empty nothing new is drawn, so the existing look specs stay the same.

### Data model and files on disk

```
<userData>/server-ca/            0700
  servers.json                   0600  {"version":1,"servers":{"https://hq.example.lan:8443":{"file":"3f…a1.pem","subject":"…","validTo":"2030-…Z","fingerprint256":"AB:…","savedAt":"…"}}}
  3f…a1.pem                      0600  the CA certificate only (normalised PEM)
```

## Limits (stated, not built here)

- **Windows installer**: `windows.ps1` and the runner inside WSL get no CA, because the script has no such option. On Windows the app's own calls (the script fetch and the progress report) do use the saved CA, but a Windows install against a private-CA server still fails inside the script. This needs a change to `apps/server`, so it is raised as a backlog suggestion. The install command for Windows is unchanged, as AC 5 allows ("for that server" on the systems whose installer has the option).
- **A runner installed before the CA was saved**: pairing by code or link then goes through that runner, which does not trust the CA. Setting up again (Set up, with the CA now saved) passes `--ca-file`. Handing the CA to an existing runner (`guildwise-admin service install --ca-file`) is a follow-up, raised as a backlog suggestion.
- **Removing** the CA in the app does not remove the runner's own copy (`ca.pem` in the runner root). The app only stops trusting it for its own calls, which is what AC 7 asks.

## Risks

- The `ca` option replaces the public roots for the saved origin. If the server later moves to a public certificate, the app says "changed" and the person removes the saved CA or chooses again. This is on purpose (no quiet fallback), but the words should make it clear. The `changed` sentence covers it.
- There is one extra TLS handshake per Set up press when `serverCa` is wired. It is negligible, and the e2e specs do not wire it.
- `https.request` does not follow redirects. Today the installer fetch follows them, but only for servers without a saved CA, and those still use global fetch. A self-hosted server that redirects `/install/app/*` is unlikely. It shows up as `installNoServer`.
- The error-code names differ between OpenSSL and BoringSSL only for codes this design does not use. The unit tests pin the classification on real handshakes.

## Acceptance criteria → design → tests

Test helper: `apps/desktop/test/helpers/private-ca.ts`, modelled on `apps/runner/test/private-ca.ts`. At test time it uses `openssl` to make CA A, CA B, a server certificate for `IP:127.0.0.1` signed by A, one signed by B, a leaf certificate (not a CA) and a key PEM. Tests use `describe.skipIf(!hasOpenssl)`, as the runner tests do. Test HTTPS servers use `node:https.createServer({ key, cert })` on port 0.

| # | Criterion | Design | Test (file) |
|---|---|---|---|
| 1 | Refused without a CA, the message names the server, no skip | `probeServer` / `serverFetch` → `untrusted`; controller `serverCa.untrusted` with host and port; no skip action | `server-fetch.test.ts`: global-fetch path to server A throws `ServerCaError('untrusted', origin)`. `server-ca-flow.test.ts`: state `untrusted` with `host === '127.0.0.1:<port>'`; the IPC and controller action names are exactly choose, confirm, cancel and remove |
| 2 | Confirm shows subject, valid-until and SHA-256; nothing is saved before yes; no leaves it untrusted | `readCaFile` → `confirm` view; `cancelServerCa` | `server-ca.test.ts`: the fields equal `openssl x509 -noout -subject -enddate -fingerprint -sha256` of CA A. Flow test: after choose the store is empty; after cancel the store is empty and a new install is refused again |
| 3 | After yes, app calls and updates to that server work | `serverFetch` with the saved CA; `prepare-install.ts`; `updateFetch` / `updateStream` | `server-fetch.test.ts`: GET of `/install/app/linux.sh` with CA A saved returns 200; `reportProgress`-style POST works; `fetchSignedManifest` (minisign helper from `server/test/helpers/signed-release.ts`) gives ok, and `downloadUpdate` gives ok with the right sha256 |
| 4 | A second server is still refused | per-origin store | server B (CA B) → `untrusted`; server A2 (CA A, another port) with only A's origin saved → `untrusted` |
| 5 | The install command has `--ca-file <saved path>`; unchanged without a CA | `installCommand` `caFile`; `prepare-install.ts` | `controller.test.ts` / `prepare-install.test.ts`: args contain `['--ca-file', store.get(origin).file]`; with no CA they deep-equal today's args. Windows is unchanged |
| 6 | No OS store, no `NODE_EXTRA_CA_CERTS`, nothing process-wide | Option A, with nothing global | `server-fetch.test.ts`: after the whole flow, `process.env.NODE_EXTRA_CA_CERTS` is unchanged, `https.globalAgent.options.ca` is undefined, `tls.rootCertificates` is deep-equal to before, and a plain `fetch` to server A still fails. A source check (as in `renderer-csp.test.ts`) that `src/` contains no `NODE_EXTRA_CA_CERTS`, `rejectUnauthorized`, `setDefaultCACertificates` or `globalAgent` |
| 7 | Listed and removable; refused again after removal | `savedCas`, `removeServerCa` | flow test + `server-ca.test.ts`: the store lists the fields; `remove` deletes the pem and the index entry; the next install gives `untrusted` |
| 8 | An expired CA and a changed certificate each get their own sentence and the choice again | the `now()` check → `expired`; untrusted with a saved CA → `changed` | `server-fetch.test.ts`: `now` after validTo → `ca-expired` with no connection; CA A saved, then a server with CA B on the same origin → `ca-changed`. Flow test: the states `expired`/`changed` with `caWords` text, and `chooseServerCa` allowed from them |
| 9 | Bad files are refused with a reason, nothing saved | `readCaFile` order; `pick()` stat limit | `server-ca.test.ts`: random text → not-certificate; key PEM → private-key; cert + key in one file → private-key; DER key → private-key; leaf → not-ca; 64 KiB + 1 → too-large; two certs → several; DER CA → ok (stored as PEM). The store stays empty |
| 10 | Nothing changes for public servers | global `fetch` path unchanged; `serverCa` optional | the full `apps/desktop` vitest suite; e2e `desktop-app`, `desktop-release`, `desktop-safety`, `desktop-link`, `desktop-look` (for the tester) |

Also add `caWords` to `visibleTexts()` in `plain-words.test.ts`.

## Files to change (summary)

- New: `src/core/server-ca.ts`, `src/core/server-fetch.ts`, `src/core/prepare-install.ts`, `test/helpers/private-ca.ts`, `test/server-ca.test.ts`, `test/server-fetch.test.ts`, `test/server-ca-flow.test.ts` (and `test/prepare-install.test.ts`, or extend `controller.test.ts`).
- Changed: `src/core/installer.ts`, `src/core/controller.ts`, `src/core/words.ts`, `src/main/index.ts`, `src/main/updates.ts`, `src/preload/index.ts`, `src/renderer/App.tsx`, `test/plain-words.test.ts`, and `README.md` (a short section on self-hosted servers with their own CA).
- Unchanged on purpose: `src/core/update/trust.ts`, `gate.ts`, the signature logic in `check.ts`, `apps/server`, `packages/shared`, and the e2e specs.
