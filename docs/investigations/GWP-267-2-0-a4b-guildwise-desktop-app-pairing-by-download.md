# GWP-267 (2.0 A4b): Guildwise desktop app, pairing by download link with a one-time token

Status: design, revised after GWP-266 (A4a) landed. Part (b) of A4. Coordinates with GWP-268 (A4c, signed builds and
updates).

Revision note (assumption review against the landed A4a code, see §12): A4a is Electron at `apps/desktop`, as assumed.
It has **no** command bridge that runs `guildwise-runner` with stdin. The app talks to the running runner through the
runner's loopback **app API** (`POST /app/v1/pair`, bearer token from the app link file). When the runner is not
installed, the app runs the app-mode installer, which skips pairing when it is given no code. So a link now reaches the
runner only through the app API: §4, §6.1 (app API schemas), §6.3, §6.4, §8, §10, §11 and §12 changed. The
`guildwise-runner pair --link-token-stdin --json` command is dropped. The server, web, data model, log and help parts are
unchanged, apart from the help page now having its own section for the app.

## 1. The question

When someone downloads the Guildwise app from the Add workstation page, the app should pair its runner with the right
account and organization. The person should not copy or type a code. The requirements are:

- the server mints a one-time pairing token (30 minutes, single use) and puts it in the download link;
- the design decides how the token reaches the installed app on each system;
- the app pairs on first start, or shows the failed state with the existing code as a fallback;
- the web page shows a waiting state and then switches to connected without a reload;
- the token is never logged in full and never shown on screen.

## 2. What exists today (findings)

| Area | Today |
| --- | --- |
| Installer session | `apps/server/src/commands/installer.ts`: `createInstallerSession` stores an `installer_sessions` row with `token_hash` = sha256 of a 24-byte session token that sits in the script URL `/install/<token>/install.sh`. It also stores one `pairing_codes` row with a 30-minute TTL (`INSTALLER_TTL_MS`). The code itself is minted fresh on every script fetch (`mintCode`): only its hash is stored, and only the latest fetched copy can pair. Starting a new session retires the user's earlier unused sessions and their codes. |
| Pairing code | `apps/server/src/commands/workstations.ts`: `createPairingCode` makes `XXXX-XXXX` Crockford codes (eight characters; the card says "6-character", meaning this existing code). Defaults: `CODE_TTL_MS` 10 min, `MAX_ACTIVE_CODES` 3 per user, `MAX_CODE_ATTEMPTS` 5. `pairRunner` runs `pairingRelease` first (signed runners, refused before the code is spent), then bumps attempts in its own commit and marks the code used inside the transaction. It also handles relink (`previous`), serving for the orgs the user owns (R9), DevOps hires, the CEO bind and the new-workstation mail. |
| Pair endpoint | `POST /api/runner/pair` (unauthenticated, 5/min). The body is `RunnerPairRequestSchema` (`code` required). |
| Runner | `guildwise-runner pair --server --code [--name] [--new-workstation]` → `pairWithServer` (`apps/runner/src/pair-request.ts`) → `addPairing`. The installer passes the code in argv. |
| Runner app API (A4a) | `apps/runner/src/app-api/server.ts`: loopback `127.0.0.1:<port>/app/v1/…`, Host check, no Origin allowed, bearer token compared by hash, 16 KB body, 120/min. `POST pair` takes `PairRequestSchema` (`packages/shared/src/desktop/app-api.ts`: `{ server, code, name? }`) and calls `pairForApp` (`apps/runner/src/cli.ts`), which builds the same `RunnerPairRequestSchema` body (with `currentReleaseProof`) and returns `PairResult { ok, detail }`. The log line is `app: pairing with a code`. |
| Desktop app (A4a) | `apps/desktop`, Electron + React. `src/core/controller.ts` pairs the code by route (`codeRoute`): **install** (no runner: the app-mode installer from `GET /install/app/<file>` runs behind one prompt with `--pairing-code <code>` in argv; without a code it skips pairing: "the Guildwise app connects with your code next"), **app-api** (runner running: `AppApiClient.pair`), **admin** (installed but not running: elevated `guildwise-admin pair --server --code`, argv). `src/core/pairing.ts` has a `PairingMethod` with `kind: 'link' \| 'code'` and `pickPairing` (link before code). `src/renderer/App.tsx` has `PairPanel` with an empty `LinkPairingSlot`. `src/main/index.ts` takes the single-instance lock (`second-instance` only shows the window) and registers no URL scheme. `src/core/words.ts` holds every on-screen string. `electron-builder.yml` declares no `protocols`. `GUILDWISE_DEFAULT_SERVER` (env) prefills the server field. |
| Web | `AddWorkstationWizard.tsx` opens a script session on open or when the system changes. It polls `useInstallerStatus` every 1.5 s, with states waiting/running/paired/checking/done/expired. "Pair it with a code instead" opens the PairDialog (`usePairingCode`, 10 min). |
| Connected | `workstations.connected` (set by the gateway) is exposed as `connected` on the workstation list. `installerStatus` does not return it. |
| Log redaction | Core `redactUrl` (`apps/server/src/app.ts`), the core `deploy/Caddyfile` filter and the hosted nginx map (Guildwise-Cloud `00-cloudflare-realip.conf`) all redact `?token=` and `?code=` query values. None of them redacts the `/install/<token>/` path segment, so today's installer session token does reach access logs (an existing gap, see §9). |
| Runner redaction | `apps/runner/src/redact.ts` redacts `token=` query values and known token prefixes. |
| Help | `apps/web/src/help/articles/workstations-and-installer.md` has a section "The Guildwise app" `{#desktop-app}` (from A4a) whose "Connecting" bullet ends "Pairing from the download link comes later." |
| Design boards | fr-03 (download, "It already knows you / The download is tied to this sign-in. No code to copy."), fr-04 (app follows along: "This is the Guildwise app on your computer. This page follows along; you can close it.", last check line "Connect to {org} / Signed, outgoing connection. No ports opened on this computer."), fr-08 (connected: "{computer} is connected", "Online"), fr-11 (macOS). **No board draws a waiting state on the web page, a failed link, or the code fallback in the app.** Those words are proposed in §6.4 and §6.5 and are built only from drawn lines and patterns. |

## 3. Options: how the token reaches the installed app

The artifacts from A4c are signed once by Guildwise and are the same for everyone, and Guildwise can be self-hosted. So
the app knows neither the token nor even which server to talk to. Whatever carries the token must also carry the server
address.

| Option | How | Windows | macOS | Linux | Verdict |
| --- | --- | --- | --- | --- | --- |
| A. Token in the file name | `Guildwise-Setup-<token>.exe` | works, the app reads its own path | lost: the app is dragged out of the .dmg | AppImage `$APPIMAGE` works | **Rejected**: the token is shown on screen (download bar, Finder, Explorer), which breaks requirement 5. Browsers also rename duplicates. |
| B. Signature-safe tag in the artifact | The server stamps `{server, token}` into each download (Chrome/Omaha "certificate tag": a superfluous certificate in the Authenticode PKCS#7, outside the signed digest) | works (Chrome does this at scale) | **not possible**: a notarized .app or .dmg cannot be changed without breaking the signature or the notarization | possible only for unsigned AppImages | **Not now**: Windows only, and a PE/ASN.1 rewriter on the server is heavy and risky for this card. Kept as a later improvement for Windows only (noted in the thread). The token-carrying download URL in this design is what it would need. |
| C. Browser download metadata | Read Zone.Identifier `HostUrl` (Windows) or `kMDItemWhereFroms` / the quarantine database (macOS) | browser dependent | undocumented, needs TCC for Downloads | none | **Rejected**: unreliable (private windows and some browsers strip it) and undocumented. |
| D. App opens the browser (RFC 8252 loopback) | On first start the app opens `<server>/desktop/connect`, and the signed-in page redirects to `127.0.0.1:<port>` | works | works | works | **Rejected**: the app does not know the server (see above), and it needs a loopback listener in the app. |
| **E. Deep link from the web page** | The page that started the download offers **Open the Guildwise app**, which opens `guildwise://connect?server=<origin>&token=<token>`. The OS hands the link to the installed app. | HKCU URL protocol (per user, no admin) | `CFBundleURLTypes` / Launch Services | `.desktop` `MimeType=x-scheme-handler/guildwise` | **Chosen.** One mechanism on all three systems. It carries both server and token, needs no change to the signed artifacts beyond declaring the scheme, and the token never appears as visible text. |

**Recommendation: option E on all three systems.** The download link itself also carries the token (requirement 1 and
AC1) as `?token=`, which every log layer already redacts. The server uses it to record that the download happened and
never needs it for the file. That keeps option B open for Windows later without a protocol change.

What the person does: press **Download and open** → open the downloaded file (installer or .dmg) → press **Open the
Guildwise app** on the page → the browser asks "Open Guildwise?" (Chrome and Edge offer "Always allow") → the app shows
the server filled in and **Set up this computer** (no runner yet) or pairs straight away (runner already running) → one
system prompt for the install → the app pairs → the page shows connected. They type and copy nothing. The browser's
"Open Guildwise?" is a browser confirmation, not a system prompt. The one system prompt from A4a (UAC, macOS
authorization, polkit) is unchanged.

## 4. Design overview

```
Web (Add workstation)                 Server                                   Desktop app (A4a)              Runner (app API)
 Download and open ──POST /api/workstations/desktop-links──► mint: installer_sessions(channel=desktop)
                                         + pairing_codes(kind=link, gwpl_ token, 30 min, group g)
                                         + pairing_codes(kind=code, XXXX-XXXX fallback, 30 min, group g)
 ◄── {downloadUrl(?token=), openUrl(guildwise://…), code, expiresAt}
 navigate downloadUrl ──GET /desktop/download/:os?token=──► downloaded_at; 302 → /api/desktop/releases/<file>
 waiting state; poll GET /api/workstations/installers/:id (1.5 s)
 [Open the Guildwise app] ── guildwise://connect?server&token ──────────────► main: parse, trust check,
                                                                              token kept in main memory only
                                                                              not installed: Set up (installer
                                                                              WITHOUT a code, one prompt)
                                                                              runner running → POST /app/v1/pair
                                                                                 {server, linkToken, name} ──────► pairForApp
                                                     POST /api/runner/pair {linkToken,…} ◄──────────────────────────────┘
                                         pairRunner: signed check → attempts → used_at, expire sibling (group g)
                                         → workstation paired; runner connects (workstations.connected)
 status: paired → workstationConnected=true → "{name} is connected / Online"
```

## 5. Data model

New migration `apps/server/migrations/<next free number>_desktop_pairing_links.sql` (idempotent, like 1319; the highest
number today is 3049):

```sql
-- A pairing credential is a typed code (XXXX-XXXX) or a link token (gwpl_…, desktop app deep link). The rows made for one
-- download share a group: when one pairs, the others stop working.
ALTER TABLE pairing_codes ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'code';
ALTER TABLE pairing_codes DROP CONSTRAINT IF EXISTS pairing_codes_kind_check;
ALTER TABLE pairing_codes ADD CONSTRAINT pairing_codes_kind_check CHECK (kind IN ('code', 'link'));
ALTER TABLE pairing_codes ADD COLUMN IF NOT EXISTS group_id uuid;
CREATE INDEX IF NOT EXISTS pairing_codes_group ON pairing_codes (group_id) WHERE group_id IS NOT NULL;

-- A wizard session is a terminal script (today) or a desktop app download.
ALTER TABLE installer_sessions ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'script';
ALTER TABLE installer_sessions DROP CONSTRAINT IF EXISTS installer_sessions_channel_check;
ALTER TABLE installer_sessions ADD CONSTRAINT installer_sessions_channel_check CHECK (channel IN ('script', 'desktop'));
ALTER TABLE installer_sessions ADD COLUMN IF NOT EXISTS fallback_code_id uuid REFERENCES pairing_codes(id);
ALTER TABLE installer_sessions ADD COLUMN IF NOT EXISTS org_id uuid REFERENCES organizations(id);
ALTER TABLE installer_sessions ADD COLUMN IF NOT EXISTS downloaded_at timestamptz;
```

A desktop session row has the following columns:
- `channel='desktop'`;
- `pairing_code_id` = the **link** row (`kind='link'`, `code_hash` = sha256 hex of the raw token, which is not
  normalized);
- `fallback_code_id` = an ordinary code row (`kind='code'`, 30 min), in the same `group_id`;
- `token_hash` = the hash of a fresh random value that is thrown away (the column is NOT NULL UNIQUE). The desktop
  session has no script token: see the `channel='script'` filters below.

Token format: `gwpl_` + `randomToken(32)` (base64url, 43 characters, 256 bits). The prefix lets every redactor and
secret scanner find it. Only the hash is stored. The data is operational and not event-sourced, like `pairing_codes`.

## 6. Changes per module

### 6.1 Shared (`packages/shared`)

- New `src/api/desktop-link.ts` (exported from the index):
  - `PAIRING_LINK_TOKEN_PATTERN = /^gwpl_[A-Za-z0-9_-]{40,64}$/`, `DESKTOP_LINK_SCHEME = 'guildwise'`.
  - `buildDesktopOpenUrl({ server, token }): string` → `guildwise://connect?server=<encoded origin>&token=<token>`.
    `parseDesktopOpenUrl(url): { server: string; token: string } | null` accepts only scheme `guildwise:`, host or path
    `connect`, a `server` that is an `https:` origin (or `http://localhost`/`127.0.0.1` for development) with no path,
    query or credentials, and a token matching the pattern. One source for the web page and the app.
  - `CreateDesktopLinkRequestSchema = { os: InstallerOsSchema, name?: string(trim, max 80) }`.
  - `DesktopLinkSessionSchema = { id, os, expiresAt, downloadUrl, openUrl, release: { version, size } | null, code: {
    code, expiresAt } }`.
- `src/api/installer.ts` → `InstallerStatusSchema` gains `channel: z.enum(['script','desktop']).default('script')`,
  `downloadedAt: IsoTime.nullable().default(null)` and `workstationConnected: z.boolean().default(false)`. Additive with
  defaults, so old clients and fixtures still parse.
- `src/api/workstations.ts` → `RunnerPairRequestSchema`: `code` becomes `.optional()`, and a new `linkToken:
  z.string().regex(PAIRING_LINK_TOKEN_PATTERN).optional()` is added. **Do not use `.refine`** on this object, because
  zod 4 refuses `.extend` on refined objects and other code may extend it. "Exactly one of code and linkToken" is checked
  in `pairRunner` (400 `bad_request`). Old runners always send `code`, so the change is backward compatible. The runner's
  own callers (`cli.ts` `pair`, `up.ts`, `pairForApp`) keep passing `code` where they pair by code.
- **Revised:** `src/desktop/app-api.ts` (the runner's app API, from A4a):
  - `PairRequestSchema`: `code` becomes `.optional()`, a new `linkToken: z.string().regex(PAIRING_LINK_TOKEN_PATTERN)
    .optional()` is added; exactly one is checked in the runner's handler (no `.refine`, same reason).
  - `PairResultSchema` gains two optional fields: `error: z.enum(['pairing_link_refused', 'relink_refused',
    'signed_runner_required', 'pairing_failed']).optional()` and `reason: z.enum(['used', 'expired', 'unknown'])
    .optional()`. Additive: an older app ignores them. An older runner answers a `linkToken` request with 400 (its schema
    requires `code`); the app treats that as `failed(unknown)` and shows the code fallback.
- `src/protocol/runner.ts`: no change.

### 6.2 Server (`apps/server`)

Unchanged by the review.

- **`commands/desktop-link.ts`** (new), `createDesktopLink(ctx, user, orgId | null, input)`:
  1. Retire the user's earlier unused **desktop** sessions: set `expires_at = now` on their link and fallback rows and on
     the session. Script sessions are left alone.
  2. Insert into `pairing_codes` the link row (`kind='link'`, ttl `INSTALLER_TTL_MS`, `group_id = g`) and the fallback
     code row (via `createPairingCode(ctx, user, { ttlMs: INSTALLER_TTL_MS, groupId: g })`, which needs a new optional
     `groupId`).
  3. Insert `installer_sessions(channel='desktop', os, workstation_name, pairing_code_id=link, fallback_code_id, org_id,
     …)`.
  4. Return `downloadUrl = ${publicOrigin}/desktop/download/${os}?token=${token}`, `openUrl = buildDesktopOpenUrl({
     server: publicOrigin, token })`, the fallback code, and `release` from `desktopRelease(config, os)`.
  Do it in one `withTx`. `org_id`: the `x-aom-org` org if the user is a member (owner or not), else null. It is only used
  for display. The workstation still serves the orgs the user owns (R9 unchanged).
- **`createPairingCode`**: the `MAX_ACTIVE_CODES` count adds `AND kind = 'code'`. Link tokens are 256-bit and cannot be
  guessed, and the limit exists against guessing codes. A script session (1) + a desktop fallback (1) + a PairDialog code
  (1) stays within 3. Accept the optional `groupId`.
- **`commands/installer.ts`**:
  - `createInstallerSession` supersede query adds `AND i.channel = 'script'`.
  - `installerScript` adds `AND i.channel = 'script'`, so a desktop session can never fetch a script, and `mintCode` can
    never overwrite a link row. `mintCode` also adds `AND kind='code'`.
  - `appInstallerScript` (`/install/app/:file`, A4a) is untouched: it carries no session and no code.
  - `installerStatus` joins both credentials:
    ```sql
    LEFT JOIN pairing_codes c ON c.id = i.pairing_code_id
    LEFT JOIN pairing_codes f ON f.id = i.fallback_code_id
    LEFT JOIN workstations w ON w.id = COALESCE(c.workstation_id, f.workstation_id)
    ```
    It uses `paired = c.used_at || f.used_at || i.paired_at` and returns `channel`, `downloadedAt` and
    `workstationConnected = !!(w.connected && w.status = 'active')`. State logic is unchanged.
- **`commands/workstations.ts` `pairRunner`**: `input.code?: string; input.linkToken?: string`.
  - Exactly one must be given, else `HttpError(400,'bad_request',…)`.
  - `pairingRelease` stays first: refused before anything is spent.
  - `hash = linkToken ? sha256Hex(linkToken) : sha256Hex(normalizePairingCode(code))`. The bump is `UPDATE pairing_codes
    SET attempts = attempts + 1 WHERE code_hash=$1 AND kind=$2 RETURNING id`. A link token typed as a code, or the
    reverse, never matches.
  - Link refusals throw a new `PairingLinkError(reason)` = `HttpError(401, 'pairing_link_refused', <plain message>, {
    reason })` with `reason ∈ 'unknown' | 'used' | 'expired'`. Unknown means no row. Inside the transaction the order is:
    `used_at` → `used`; `expires_at <= now` → `expired`; attempts > `MAX_CODE_ATTEMPTS` → `used`. The holder of a 256-bit
    token learns nothing new, and an unknown token gets no detail. Codes keep `PairingError` exactly as today.
  - After marking the credential used, on **both** branches (relink and new): `UPDATE pairing_codes SET expires_at =
    $now WHERE group_id = $g AND id <> $id AND used_at IS NULL`. One download pairs one computer once: a link redeemed
    kills its fallback code, and the reverse.
  - `relink_refused` (409) still rolls back, so the link is not spent.
- **`routes/installer.ts`** (or a new `routes/desktop.ts` registered next to it):
  - `POST /api/workstations/desktop-links`: `requireUser`, **`requireStepUp`** (the same release-readiness O3 rule as
    installers), rate limit 20/min, body `CreateDesktopLinkRequestSchema`, 201 with `DesktopLinkSessionSchema`.
  - `GET /desktop/download/:os?token=`: unauthenticated, 30/min. If the token is valid and not expired, set
    `downloaded_at = COALESCE(downloaded_at, now)`. **It never spends the token.** It always answers `302` to
    `/api/desktop/releases/<fileName>` with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, so the saved
    file's address carries no token. An invalid or expired token still gets the file: the artifact is public, and the
    app shows the fallback. With no desktop release it answers 404 `no_desktop_release`.
  - `GET /api/desktop/releases/:file`: streams the file named in the desktop release manifest (below). Same headers as
    the runner release files.
- **`installer/desktop-release.ts`** (new), `desktopRelease(config, os): { version, fileName, size, sha256, file } |
  null`. It reads `<desktopReleaseDir>/latest.json` = `{ version, files: { windows|macos|linux: { name, size, sha256 } }
  }`. `desktopReleaseDir` comes from new config `AOM_DESKTOP_RELEASE_DIR` (`config.ts`), else
  `<runnerReleaseDir>/desktop`. A4c produces this layout (see §8). With no manifest it returns null: the web hides the
  app download and the terminal installer is shown as today. This lets the card merge before A4c.
- **Logs** (`app.ts`):
  - `redactUrl` already covers `?token=`. Add the path rule `/(\/install\/)[^/?#\s]+/` → `$1[redacted]` for the existing
    installer token, and mirror it in `deploy/Caddyfile` (the comment there says to keep the two in step). Keep
    `/install/app/<file>` readable: the rule may skip the literal `app` segment, or redact it too (it is harmless
    either way; prefer skipping so the logs still show which app installer was fetched).
  - Add `req.body.linkToken`, `*.linkToken` and `body.linkToken` to `LOG_REDACT.paths`.
  - Never put the token in an error message or a log field.

### 6.3 Runner (`apps/runner`) — revised

The link reaches the runner only through the app API. **No new CLI flag**: `guildwise-runner pair` keeps `--code`
exactly as today, and so do the terminal installer, the app-mode installer and `guildwise-admin pair`.

- `pair-request.ts`:
  - `PairInput.code: string` becomes `credential: { code: string } | { linkToken: string }` (or `code?` + `linkToken?`,
    exactly one); the request body is built from it.
  - A 401 with `error.code === 'pairing_link_refused'` → a new `PairingLinkRefusedError(reason)`; a 403
    `signed_runner_required` → its own error class. The error text never echoes the request body. The 300-character
    response slice is fine: the server never echoes the token.
- `cli.ts` `pairForApp(root, req)`:
  - exactly one of `req.code` and `req.linkToken`, else `{ ok: false, error: 'pairing_failed', detail }`;
  - builds `RunnerPairRequestSchema` with `linkToken` instead of `code` (release proof, name, platform as today);
  - maps errors to `PairResult`: `PairingLinkRefusedError` → `{ ok: false, error: 'pairing_link_refused', reason,
    detail }`; `RelinkRefusedError` → `{ ok: false, error: 'relink_refused', detail }` (today's sentence, which should
    say "pairing link or code" for a link); signed-runner → `{ ok: false, error: 'signed_runner_required', detail }`;
    other → `{ ok: false, error: 'pairing_failed', detail: redactSecrets(…) }`. The `detail` sentences stay as today for
    the code path, so the A4a app keeps working.
- `app-api/server.ts` `POST pair`: the log line says `app: pairing with a link` or `app: pairing with a code`, never the
  value. The contract comment ("the token and pairing codes are never logged") gains "and pairing links".
- `redact.ts`: add `gwpl_[A-Za-z0-9_-]{16,}` to the known-prefix list.
- **Do not touch `src/window/pairing.ts`.**

### 6.4 Desktop app (`apps/desktop`, Electron) — revised

A4a's layout: `src/core/` (plain TypeScript, unit-tested), `src/main/index.ts` (Electron), `src/preload/index.ts`,
`src/renderer/App.tsx`, `src/core/words.ts`.

- **Scheme and link intake (`src/main/index.ts`, logic in `src/core/deep-link.ts`)**:
  - Register the `guildwise` scheme at start for the current user. Windows: `app.setAsDefaultProtocolClient('guildwise')`
    (writes `HKCU\Software\Classes\guildwise`; when `process.defaultApp`, pass `process.execPath` and the script path as
    the docs describe). macOS: the scheme must be declared in `Info.plist`, so add to `electron-builder.yml`:
    `protocols: [{ name: Guildwise, schemes: [guildwise] }]` (electron-builder writes `CFBundleURLTypes` on macOS and
    `MimeType=x-scheme-handler/guildwise` in the deb's `.desktop`). Linux AppImage: write
    `~/.local/share/applications/guildwise-url.desktop` (`MimeType=x-scheme-handler/guildwise;`, `Exec="<APPIMAGE or
    execPath>" %u`, `NoDisplay=true`, quoted like `autostartEntry`) and run `xdg-mime default guildwise-url.desktop
    x-scheme-handler/guildwise`; the entry text is a pure function in `src/core/` with a test.
  - Receive the URL: macOS `open-url` (register it in `will-finish-launching`, before `ready`, and `preventDefault`);
    Windows and Linux: `process.argv` at first start and the `argv` of `second-instance` (today that handler only shows
    the window: it must also look for a `guildwise://` argument). Parse with `parseDesktopOpenUrl`; anything else is
    ignored.
  - **Never log argv or the URL.** The token stays in the main process: **it is never put into `ControllerState`**,
    because the state is sent to the renderer over IPC on every change. The controller keeps it in a private field.
- **Link pairing (`src/core/link-pairing.ts` + `Controller`)**: a small state machine the controller owns. The state the
  window sees is `link: { host: string; state: 'confirm' | 'waiting' | 'pairing' | 'failed'; reason?: 'used' |
  'expired' | 'unknown' | 'relink' | 'signed' | 'other' } | null` (host only, no token).
  - `acceptLink({ server, token })`:
    - if the runner answers and `status.paired` → ignore the link and show "{computer} is already connected." Pairing
      again is done from the code field only;
    - if the server is not trusted → `confirm` (host, **Connect** / Cancel). Trusted = `GUILDWISE_DEFAULT_SERVER` plus
      `GUILDWISE_TRUSTED_SERVERS` (comma list, set at build time by A4c; default the official origin). This stops any
      website from pairing an unpaired app with a foreign server;
    - otherwise `waiting`, and the code panel's server field is filled with the link's server.
  - Pairing runs when the link is `waiting` and the runner answers (`refresh()` sees `service.state === 'running'` and an
    app API client): `api.pair({ server, linkToken, name })`. This happens right after the link arrives when the runner
    already runs, or after the install when it does not.
  - **Not installed:** the link does not start an install by itself. The window shows **Set up this computer** with the
    server filled in; pressing it runs `install(server)` **without a code** (the app-mode installer then skips pairing,
    as A4a built it) behind the one prompt, and the link pairs through the app API once the runner answers. The token is
    never passed to the installer, `guildwise-admin` or any argv.
  - **Installed but not running:** the link waits; the runner bar's **Start** (one prompt, as today) starts the runner,
    and the next refresh pairs. There is no `guildwise-admin` route for links.
  - Result: `ok` → `link = null`, `refresh()` → connected (fr-08). `pairing_link_refused` → `failed(reason)`;
    `relink_refused` → `failed('relink')` (the link was not spent; the sentence says to use a link or code made while
    signed in to the same account, as the code path does today); `signed_runner_required` → `failed('signed')`; a 400
    from an older runner or anything else → `failed('unknown' | 'other')`. Every failed state forgets the token.
  - Optionally express it through A4a's `PairingMethod` (`kind: 'link'`, `available()` = a link is waiting) and
    `pickPairing`; the behaviour above is what matters.
- **Window (`src/renderer/App.tsx`)**: fill A4a's `LinkPairingSlot` with the link line (waiting, confirm with Connect /
  Cancel, pairing, failed with its sentence). The code field below it stays visible in every non-connected state, so the
  6-character code is always the fallback. Preload/IPC gains `link(decision: 'connect' | 'cancel')` for the confirm
  state; nothing carries the token to the renderer.
- **Words**: add the undrawn link words to `src/core/words.ts` (marked `// undrawn`, as A4a does), not a new file:
  - waiting: "Connecting to {host} with your download link." · pairing: "Connecting…"
  - confirm: "Connect this computer to {host}?" · "Only connect to a server you use." · Connect · Cancel
  - failed used: "This download link was already used." · expired: "This download link is older than 30 minutes." ·
    unknown/other: "This download link did not work." · each followed by "Type the code from the Workstations page
    instead."
  - already: "{computer} is already connected."
- Tests (`apps/desktop/test/`): `parseDesktopOpenUrl` usage, the Linux entry text, the controller with fake deps: link
  while running and unpaired → `api.pair` gets `linkToken` → connected; link while not installed → install without a code,
  then pair; used / expired / unknown / relink / signed → failed state with the code panel; untrusted server → confirm;
  already paired → ignored; `ControllerState` never contains the token (serialize and search for `gwpl_`).

### 6.5 Web (`apps/web`)

Unchanged by the review.

- `api/queries/workstations.ts`: `useCreateDesktopLink()` (POST, schema-parsed). `useInstallerStatus` is unchanged and
  keeps polling at 1.5 s until `workstationConnected`, `done` or `expired`. Change the stop condition to also stop on
  `workstationConnected`.
- New `components/workstations/DesktopAppDownload.tsx` (reusable; the later `/start/computer` page mounts the same
  component). It takes `os` and `onOsChange` and renders:
  - **Ready (fr-03 words):** "Guildwise for {Windows|macOS|Linux}" · "We think this computer runs {OS}. {size} MB, signed
    by Guildwise." · **Download and open** · "Not this computer’s system?" Windows · macOS · Linux · the three tiles ("It
    already knows you / The download is tied to this sign-in. No code to copy.", "It fixes what is missing / Each check
    has a Fix button. You never open a terminal.", "It picks up where it stopped / …" per the prototype: Windows restart
    line, else "Close the lid; it carries on when you are back."). With no desktop release, the card is not shown.
  - **Download and open**: `createDesktopLink.mutate({os, name})` → `window.location.assign(downloadUrl)`. Use a button,
    **not an `<a href>`**, so no hover status bar shows the token.
  - **Waiting** (proposed words): "Waiting for the Guildwise app" · "1. Open the file you downloaded." · "2. When the app
    is open, press Open the Guildwise app." · button **Open the Guildwise app** (`window.location.assign(openUrl)`; it can
    be pressed again) · "This page follows along; you can close it." (drawn, fr-04) · fallback line, always visible: "No
    link? Type this code in the app: **XXXX-XXXX**. It works for 30 minutes." When `downloadedAt` is set, a small
    "Downloaded" tick.
  - **Paired, not yet connected**: "Connecting {name}…" until `workstationConnected`.
  - **Connected (fr-08):** "{name} is connected" · chip **Online**, plus a Done button in the wizard.
  - **Expired** (proposed): "This download link is older than 30 minutes." · **Download again** (a new mint; the
    downloaded app can stay installed and is reused).
  - Keep the undrawn words in `components/workstations/desktop-app-words.ts`.
  - **The token is never rendered**: not as text, not in an attribute, not in `href`. A test asserts that the DOM
    contains no `gwpl_`.
- `AddWorkstationWizard.tsx`: in the "local" path, add a section **"2. Install the Guildwise app"** with
  `DesktopAppDownload` right after the system picker. Rename the existing script section's heading to "Or run the
  installer in a terminal" and leave its numbering, content, test ids and auto-created script session as they are:
  `installer.spec.ts` asserts `install-command`, `download-script` and `install-progress` and must keep passing
  untouched. "Pair it with a code instead" stays.

### 6.6 Help

- `apps/web/src/help/articles/workstations-and-installer.md`:
  - section "Add a workstation": a new first route, "The Guildwise app", linking to `#desktop-app`;
  - section "The Guildwise app" `{#desktop-app}` (from A4a): replace "Pairing from the download link comes later." in
    the **Connecting** bullet with pairing by link: Download and open, open the file, press **Open the Guildwise app**,
    the browser asks once, the app fills in the server (and sets up the computer behind one prompt when needed), the
    link works **30 minutes and once**, a re-download makes a new link and the old one stops, an app that is already
    connected ignores links, an unknown server is asked about first, and the fallback (type the `XXXX-XXXX` code shown
    on the page into the app). The code field and the terminal installer stay as before.
- `apps/server/src/assistant/pack/topics/workstations-and-installer.md`: the same facts, in the topic's style.

## 7. Security notes

- **What the token grants:** pairing one workstation to the user who minted it (step-up required to mint), once, within
  30 minutes. Nothing else. No git, AI or database sign-in is involved, and the server makes no model calls.
- **Where it appears:**
  - the POST response (JS memory);
  - the download URL `?token=` (redacted by core `redactUrl`, the Caddyfile and the hosted nginx; the 302 means the saved
    file's address has no token);
  - the deep link (the browser's open-app dialog does not show the URL);
  - the app's main-process memory (never the renderer, never `ControllerState`, never a file);
  - the app API request body over loopback (`127.0.0.1`, bearer-authenticated, no Origin allowed; the app API logs only
    "pairing with a link");
  - the POST body to `/api/runner/pair` (pino does not log bodies; `LOG_REDACT` also covers `linkToken`).
  It is never visible text on the page and never in any process's argv. Browser history keeps the download URL, which is
  the same exposure as today's installer link, and it is short-lived and single use.
- **Foreign-server deep links:** a malicious page could fire `guildwise://connect?server=https://evil…`. The app (a) acts
  only while unpaired, and (b) needs an explicit Connect click for servers outside the trusted list. Self-hosters who
  build their own app add their origin to the list (or set `GUILDWISE_DEFAULT_SERVER`).
- **Re-download:** every mint is a new random token. Used rows are never updated: `mintCode` and supersede both filter
  `used_at IS NULL`, and `kind`. A re-download cannot revive a used token.

## 8. Coordination with GWP-268 (A4c) — revised

A4c must:
1. keep the `protocols` entry this card adds to `electron-builder.yml` (macOS `CFBundleURLTypes`, Linux deb
   `MimeType`). If its Windows installer is per-machine or not NSIS, it should also write the `guildwise` URL protocol
   (`URL Protocol`, `shell\open\command "<app>" "%1"`); until then the app's runtime `setAsDefaultProtocolClient` covers
   Windows per user;
2. publish into `<desktopReleaseDir>/latest.json` plus the files, with **fixed file names with no token in them**;
3. set `GUILDWISE_TRUSTED_SERVERS` (the official origin) at build time;
4. optionally, later: a Windows certificate tag carrying `{server, token}`, read by the setup on first start. The server
   already has the token at `/desktop/download/:os`.

No order block is needed: this card works without A4c (runtime scheme registration, and the web hides the app download
until a release manifest exists).

## 9. Risks

- **The browser's "Open Guildwise?" confirmation** is a second dialog besides the system prompt. Chrome and Edge remember
  "Always allow"; Safari and Firefox ask each time. This is accepted and stated in the help page.
- **Pressing Open before the app is installed** does nothing visible in Chrome. The waiting text orders the steps, and
  the button can be pressed again.
- **macOS dev builds:** the scheme works only from a packaged app (Info.plist). `pnpm --filter @aom/desktop dev` on macOS
  cannot receive links; test the controller with fakes and the packaged app manually.
- **Linux scheme registration** varies by desktop. The deb's `.desktop`, the runtime entry + `xdg-mime` cover GNOME and
  KDE, and the code fallback covers the rest.
- **The install takes long:** the link is tried after the install. If the install and the first start take more than 30
  minutes from the download, the link shows expired and the code (also 30 minutes from the download) may have expired
  too; **Download again** on the page makes a new link and code. Noted in the thread, not on the backlog.
- **Non-owner members:** if a member downloads from an org they do not own, the workstation serves only the orgs they
  own (R9). The existing "Works for" accept flow applies. Noted in the thread, not on the backlog.
- **Relink with a link:** a computer paired earlier to another account refuses the link the same way the code path does
  today in the app (no new-workstation question in the app); the link is not spent. Rare; noted in the thread.
- **Existing log gap:** `/install/<token>/` is unredacted today. This card fixes core (`redactUrl` + Caddyfile). The
  hosted nginx map is in Guildwise-Cloud and is suggested on the backlog.
- **Undrawn words** (§6.4, §6.5) follow the B4 rule (ledger fcf7c081): built from drawn words, kept in one words file
  each, pending the owner's confirmation.

## 10. Acceptance criteria → design

| AC | Design |
| --- | --- |
| Download link carries a one-time token valid 30 min | `createDesktopLink` → `downloadUrl …/desktop/download/<os>?token=gwpl_…`, link row `kind='link'`, `expires_at = now + INSTALLER_TTL_MS`. Server unit tests. |
| Opening the app pairs with the right org; the page shows connected without typing | Deep link → app main → (install without a code when needed) → app API `POST /app/v1/pair {linkToken}` → `pairForApp` → `pairRunner(linkToken)` (user of the token; serving = owned orgs) → `installerStatus.workstationConnected` → the web connected state. Runner, app and server unit tests; integration test; E2E. |
| A used token is refused, with the failed state and code fallback | `PairingLinkError('used')` → `PairResult { error: 'pairing_link_refused', reason: 'used' }` → app `link.failed(used)` with the code field visible. Server, runner and app unit tests. |
| A token older than 30 min is refused, with the failed state and code fallback | `PairingLinkError('expired')` (test clock +30 min) → app `failed(expired)`. |
| The code still works, in the app and in the terminal | `code` path unchanged (`kind='code'`); `mintCode` and scripts unchanged apart from the channel filter; the app's code routes (install `--pairing-code`, app API `code`, `guildwise-admin pair`) untouched; existing `installer.spec.ts` untouched. |
| Waiting state until connected, without a reload | `DesktopAppDownload` waiting → paired → connected via 1.5 s polling. Web component test + E2E. |
| The token is not in logs in full and not on screen | `redactUrl` / Caddyfile / nginx `token=`; `LOG_REDACT` `linkToken`; runner `redact.ts` `gwpl_`; app API logs no value; the app never logs the URL and never sends the token to its renderer; no argv anywhere; no `gwpl_` in the web DOM (test); 302 strips it from the download address. |
| The help page describes pairing by link and the fallback | §6.6, both files. |

## 11. Tests

- **Server unit** (`apps/server/test/desktop-link.test.ts`, plus `log-secrets.test.ts` additions):
  - mint: step-up required; rows, kinds, group and 30-minute expiry; URLs carry the token; script session untouched; a
    second mint retires the first desktop session.
  - pair by link: ok; second redeem `used`; +30 min `expired`; unknown; the signed-runner refusal does not spend the
    token; relink 409 does not spend it; the sibling code dies after a link redeem, and the reverse; a link token sent as
    `code` fails, and the reverse; both or neither → 400.
  - `installerStatus` desktop: paired via either credential; `workstationConnected`.
  - `installerScript` refuses a desktop session; `/install/app/:file` unchanged.
  - `/desktop/download`: 302, sets `downloaded_at`, no spend, headers, 404 without a release.
  - `redactUrl` `/install/<t>/` and `?token=gwpl_…`.
- **Runner unit** (revised): `pairForApp` with a `linkToken` against a fake fetch: the body carries `linkToken` and no
  `code`; ok; 401 `used` / `expired` → `error: 'pairing_link_refused'` + reason; 409 → `relink_refused`; 403 →
  `signed_runner_required`; neither or both → `pairing_failed`; the token is never in `detail`. App API `POST pair` with
  a `linkToken`: 200, and the log line has no `gwpl_`. `redactSecrets('gwpl_…')`. Existing code-pairing tests unchanged.
- **App unit** (revised, `apps/desktop/test/`): see the end of §6.4.
- **Web unit:** `DesktopAppDownload` states with mocked queries; no `gwpl_` in the rendered HTML.
- **Integration** (left for the testers, not run in build): a real server and runner, mint → app API pair by link → the
  runner connects → status `workstationConnected`.
- **E2E (tester, new spec):** the wizard shows the app download per system; read the token from the intercepted `POST
  /api/workstations/desktop-links` response (it is never in the DOM); assert the waiting state; pair a test runner with
  `linkToken` (directly on `POST /api/runner/pair`); assert connected without a reload; replay → 401 `used`; the code
  flow still passes. No existing spec needs a change.
- **Manual per system:** download, open, press Open the Guildwise app → Set up (one prompt) → connected; with the runner
  already installed → connected without a prompt; after 30 minutes → the failed state and the code fallback.

## 12. Assumptions about dependencies (reviewed after GWP-266 landed)

1. **Holds, paths changed.** A4a is Electron at `apps/desktop` with `app.requestSingleInstanceLock()`. Its layout is
   `src/core`, `src/main`, `src/preload`, `src/renderer` (not `src/pairing/*`); the words file is `src/core/words.ts`.
   Electron needs the scheme in `Info.plist` for macOS, so this card adds `protocols` to `electron-builder.yml` (§6.4,
   §8).
2. **Did not hold.** A4a has no bridge that runs `guildwise-runner` commands with stdin. The app pairs through the
   runner's loopback app API (`POST /app/v1/pair`, `PairRequestSchema` in `packages/shared/src/desktop/app-api.ts`,
   `pairForApp` in `apps/runner/src/cli.ts`), through the app-mode installer (`--pairing-code` in argv) when no runner
   is installed, or through an elevated `guildwise-admin pair --code` (argv) when it is not running. Revised: the link
   goes only through the app API (`linkToken` in `PairRequestSchema`, structured `PairResult`); not installed → install
   without a code, then pair; not running → Start, then pair. `pair --link-token-stdin --json` is dropped (§6.1, §6.3,
   §6.4).
3. **Holds.** `PairPanel` has an empty `LinkPairingSlot` ("Pairing by download link registers itself here"), the
   `PairingMethod` interface has `kind: 'link'` and `pickPairing` tries link first, and the sixth step is "Connect to
   {org}" with the drawn sentence.
4. **Holds.** The app runs the server's app-mode installer (`/install/app/<file>`, the same `common.sh`), which calls
   `keep_release_proof`; `pairForApp` sends `currentReleaseProof(RUNNER_VERSION)`. "Only signed runners" applies to the
   link exactly as to the code.
5. **GWP-268 (A4c)** has not landed: it publishes the artifacts with a `latest.json` manifest and fixed file names (§8).
   If it serves the artifacts from elsewhere, only `desktop-release.ts` and the 302 target change.
