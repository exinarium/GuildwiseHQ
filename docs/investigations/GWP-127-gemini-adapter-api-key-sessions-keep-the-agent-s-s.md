# GWP-127. Gemini: API-key sessions keep the agent's shared OAuth login

## Question

When a Gemini session signs in with an API key, `GeminiAdapter.prepareHome` deletes the OAuth login files in the agent's
Gemini home (`<ghome>/.gemini/gemini-credentials.json` and `oauth_creds.json`). An OAuth session of the same agent that runs at
the same time, or starts later, loses its login copy. Can the deletion go without the key session picking up the OAuth login,
and without weakening the sandbox?

Short answer: yes. Remove the deletion. The key session already selects API-key auth through its own settings layer and
environment, and its egress allow-list cannot reach the OAuth endpoints. One more change is needed to keep the sandbox as strict
as before: a key session must hide the login files from its shell, as an OAuth session already does. Before this change the
files were simply absent in a key session. Once they stay, the key session's shell could otherwise read them.

## Findings

All line numbers refer to `apps/runner/src/adapters/gemini.ts` at `c0142a36`.

1. **The deletion.** `prepareHome` (`:864-865`):
   ```ts
   const loginFiles = LOGIN_FILES.map((n) => join(dir, n));
   if (sel.via === 'key') for (const f of loginFiles) rmSync(f, { force: true });
   ```
   `dir` is `dotGemini(geminiHomeOf(sandbox))`. That is the agent's home for each account, shared by every session of that agent
   and account. The line dates from the first Gemini commit (`ebd27762`) and has no comment. It was written before GWP-77, when
   the auth type sat in the shared user `settings.json`. Removing the files was then the simplest way to keep a key run from
   finding an OAuth login.

2. **The per-session selection already exists (GWP-77).** `geminiSettings({ auth })` puts `security.auth.selectedType`
   (`gemini-api-key` or `oauth-personal`). `geminiSessionSettings` moves `security` out of the shared user file and into the
   session's own `<ghome>/aom-sessions/<key>/settings.json`. That file is passed as `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`
   (`sessionEnv`, `:949`). The shared `settings.json` never contains an auth type. Two sessions of one agent therefore already
   carry different auth types without touching each other's files.

3. **The key session's environment selects the key too.** `buildGeminiCommand` (`:304-308`) sets `GEMINI_API_KEY` to a dummy
   value and `GOOGLE_GEMINI_BASE_URL` to the runner's proxy route. The real key is added by the proxy (`routes`, `:1104-1114`)
   and is never written to a file or to the environment. The CLI's headless auth path (`validateNonInteractiveAuth` in
   gemini-cli) takes the configured `selectedType`, else `getAuthTypeFromEnv()` (which picks `GEMINI_API_KEY`). It never
   deletes or clears cached OAuth files. So a session with `selectedType: gemini-api-key` uses the key whether or not
   `oauth_creds.json` exists.

4. **Network backstop.** A key session's `cliHosts` (`:1092-1095`) is only `generativelanguage.googleapis.com`. The OAuth hosts
   (`cloudcode-pa.googleapis.com`, `oauth2.googleapis.com`, `www.googleapis.com`) are not on its egress allow-list
   (`harness-session.ts:96`). Suppose a key session did switch to OAuth: for example, a repository's workspace
   `.gemini/settings.json` sets `selectedType: oauth-personal`, which beats the lowest-tier defaults layer. It still could not
   reach Code Assist or refresh a token. It fails closed and never uses or refreshes the login. (The workspace-override
   precedence is the same as before GWP-77 and is not changed here. See "Residual risks".)

5. **What protects the login files today, and the gap that removing the deletion would open.**
   - File tools: the admin policy denies any path tool whose arguments name a login file (`GEMINI_LOGIN_ARGS_PATTERN`,
     priority 990, `:249-255`). It is written for **every** session, key or login.
   - Shell: `hiddenFromShell` masks the login paths (`--ro-bind /dev/null` over each one that exists, in the shell shim's nested
     bwrap, `harness-sandbox.ts:286-289`). Today this applies **only to login sessions** (`:1119`):
     ```ts
     hiddenFromShell: sel.via === 'login' ? loginPaths.filter((p) => existsSync(dirname(p))) : [],
     ```
     In a key session the files were deleted, so nothing needed hiding. If the deletion goes and the mask stays login-only, an
     agent in a key session could `cat` (or overwrite) the OAuth refresh token from its shell, because `ghome` is writable in
     the box. That would widen access. **So the mask must apply to key sessions too.** That is a stricter rule, not a wider one.
     A masked file is a read-only `/dev/null` bind for the shell. The shell can neither read it nor write it, and it cannot
     unlink it (`EBUSY` on a mount point).

6. **What the bug breaks in practice.**
   - *Overlap (the real breakage).* An OAuth session A runs. A key session B of the same agent starts, and `prepareHome` removes
     A's login copy under it. A keeps its tokens in memory, but its CLI may re-read the file. If A does not refresh before it
     ends, `harvestLogin` then finds no file. The fake binary's `ends.jsonl` snapshot can show the file vanishing.
   - *Later session.* `prepareLogin` copies the owner's login back in, so a later OAuth session usually still starts. What
     gets lost is an agent copy that is **fresher** than the owner's and was not handed back, for example when `harvestLogin`
     refused it (`:926-931`: a plain file while the owner keeps an encrypted store). A deleted copy means the next OAuth session
     starts from the owner's older login. Keeping the copy lets `prepareLogin`'s "keep a fresher, valid copy" branch (`:884-894`)
     work as designed.

7. **`login-accounts.ts` needs no change.** It resolves the owner's login folders (`loginDir`/`loginFile`). The bug is only in
   the agent-home copy.

8. **`prepareLogin`'s own `rmSync` (`:896`)** runs only for OAuth sessions. It replaces a stale or invalid agent copy with the
   owner's login, under the login lock. That is OAuth login behaviour, and the card forbids changing it. It stays.

## Options

| Option | What | Verdict |
|---|---|---|
| A | Remove the deletion. Hide the login paths from the shell in key sessions as well. Auth stays selected by the session's own settings layer and environment. | **Recommended.** Minimal. Strictly no wider access. Fixes both cases. |
| B | Remove the deletion only. | Rejected: a key session's shell could read or write the OAuth tokens (finding 5). |
| C | Give key sessions a separate Gemini home (for example `gemini-key`). | Rejected: changes `geminiHomeOf`, the per-account home layout, the skills lease, `--resume` session storage (`tmp/`) and the orphan sweep. Too wide for a bug fix. |
| D | Also set `security.auth.enforcedType: gemini-api-key` in the key session's layer, so that a workspace override makes the CLI refuse. | Not now: it sits in the same lowest tier, so a workspace file could override it too. Its behaviour on 0.65.0 is unverified, and finding 4 already fails closed. Possible follow-up together with moving the auth type to a tier a workspace cannot override. |

## Design (option A)

### Changes: `apps/runner/src/adapters/gemini.ts` only

1. **`prepareHome`** (`:864-866`): delete the `if (sel.via === 'key') ... rmSync` line. Keep `loginFiles` in the return value
   (no caller uses it today, but it is harmless; or drop it from the return type if nothing reads it, so check with
   `grep loginFiles`). Add a short comment so nobody puts the deletion back:
   ```ts
   // The login copy is shared by the agent's sessions: a key session leaves it alone. Its auth type comes from its own
   // settings layer (GEMINI_CLI_SYSTEM_DEFAULTS_PATH) and GEMINI_API_KEY; its egress cannot reach the OAuth hosts, and its
   // shell does not see the login files (hiddenFromShell).
   ```
   Do not rename `sel`'s type. `prepareHome` still needs `sel.via` for the auth type.

2. **`runPrepared`** (`:1119`): hide the login paths in both modes:
   ```ts
   hiddenFromShell: loginPaths.filter((p) => existsSync(dirname(p))),
   ```
   The shim masks only the paths that exist when the shell starts. Listing them all in a key session is the same rule a login
   session already uses.

3. **Optional, recommended (defence in depth for logs):** in a key session, register the tokens of a login copy that is
   present with the redactor. This is read-only and writes nothing:
   ```ts
   if (sel.via === 'key') for (const p of loginPaths) if (existsSync(p)) registerGeminiLoginSecrets(p);
   ```
   Put it in `runPrepared`, next to where `prepareLogin` runs for login sessions. Skip it if it complicates the tests. The file
   tools and the shell already cannot read the files.

Do **not** change: `prepareLogin`, `harvestLogin`, `locked`, `authSelection`, `geminiSettings`/`geminiSessionSettings`,
`launchSpec` (the `writable` list stays `[ghome]`), `login-accounts.ts`, the Claude Code or Codex adapters.

### Data model and API

None. No new files, settings keys or flags. The API key stays in the runner's proxy route only.

### Why the per-session selection is enough (for the PR text)

The key session's own settings layer selects `gemini-api-key`, and its environment carries `GEMINI_API_KEY` (a dummy) with the
base URL of the runner's proxy route. The Gemini CLI's headless auth takes the configured type and never falls back to, or
clears, a cached OAuth file. Even if a repository overrode the auth type, the key session's egress allow-list has only
`generativelanguage.googleapis.com`, so it cannot use or refresh an OAuth login. The deletion therefore protected nothing that
the selection and the network rules do not already cover. It only broke the OAuth sessions that share the same home. The
login files are now hidden from the key session's shell, and the file-tool policy blocks them as it always has, so the key
session has no new read or write access to them.

### Tests: `apps/runner/test/gemini-adapter.test.ts`

The `world()` helper gives one adapter. Its `authMode` decides login or key, and `auto` prefers the login. For a key session
and an OAuth session of the **same agent**, build a second `GeminiAdapter` on the same `paths`, `store`, `sb` and host hooks
(`launch`, `sandboxProbe`, `home`, `parent`, `warn`) with `authMode: 'api_key'`, or let `world()` return a factory for it.
The `start` helper hard-codes `shiftId: 's1'`. Use the `shift(w, id, ...)` helper from the GWP-77 overlap block (`:1053`),
or add a `shiftId` override, so two live sessions get distinct own folders.

Seed helper: write fake login copies into `join(geminiHomeOf(w.sb), '.gemini')`: `oauth_creds.json` (plain JSON with
`access_token`, `refresh_token`, `expiry_date` set later than the owner's) and `gemini-credentials.json` (any bytes, for
example `encryptGeminiStore(...)` or a plain string). Keep their `Buffer` contents.

1. **Key session leaves the login byte-identical; settings select the key** (AC 3, AC 4).
   `world({ key: 'org', login: <owner login>, mode: { lines: REAL_LINES } })`, plus the `api_key` adapter. Seed the copies. Run
   a key session to the end. Assert:
   - both files exist and `readFileSync(f)` equals the seeded buffers;
   - the fake's call shows `JSON.parse(c.settings).security.auth.selectedType === 'gemini-api-key'`,
     `c.env.GEMINI_API_KEY === 'aom-key-is-added-by-the-runner'`, `c.env.GOOGLE_GEMINI_BASE_URL` is the proxy route, and the
     env contains no real key;
   - the launch has `cliHosts` without `cloudcode-pa.googleapis.com` or `oauth2.googleapis.com`, and `routes[0]` carries the key;
   - the launch's `hiddenFromShell` contains both login paths, and `sandbox.writable` is still `[geminiHomeOf(w.sb)]`.
2. **Key session then OAuth session keeps the login** (AC 1). Continue test 1 with the `auto` adapter (the owner login exists,
   so it selects login) and run a session. Assert the fake saw `c.oauth` equal to the **seeded agent copy** (its
   `access_token`), not the owner's. That shows `prepareLogin` found the copy the key session left, and no new login was
   needed. With today's code it gets the owner's token, so this test fails before the fix.
3. **Overlap** (AC 2). Use `waitFile`, as in `:1100`. Start an OAuth session A with a `WAIT` prompt on the `auto` adapter, and
   `waitFor` its first call. Then run and drain a key session B on the `api_key` adapter. Assert the agent's login copy still
   exists and is byte-identical. Release A, drain it, and assert `w.fake.ends()[0].oauth === aStart.oauth` (A saw its login
   throughout). Assert no `harvestLogin` warning.
4. **Update the existing test** `uses the stored key when there is no login` (`:799`): `expect(l.hiddenFromShell).toEqual([])`
   becomes a check that it lists the two login paths. `expect(c.oauth).toBeNull()` stays: no copy was seeded.
5. All other Gemini adapter tests stay green unchanged, in particular the GWP-77 overlap block and
   `the own files are read-only binds inside the writable home; the writable list is unchanged`.

Run: `pnpm --filter <runner package> exec vitest run test/gemini-adapter.test.ts` (or the repo's usual per-file command). Leave
`gemini-real.test.ts` and any integration suite to the testers.

## Acceptance criteria mapping

| AC | Covered by |
|---|---|
| Key session then OAuth session keeps the login, no new login | Change 1; test 2 (the OAuth session gets the agent copy the key session left). Manual check on a workstation with both: testers |
| Overlap: OAuth session keeps working while a key session starts and ends | Change 1; test 3 (`waitFile`). Real overlap with both credentials: testers |
| Unit: login files byte-identical after preparing a key session | Test 1 |
| Unit: key session's settings/env select API-key auth | Test 1 (`selectedType`, `GEMINI_API_KEY`, base URL, `cliHosts`, route) |
| Existing Gemini adapter tests pass | Test 4 (one assertion updated), test 5 |
| Constraint: no wider sandbox rule; no write access to login files | Change 2 (mask now in key sessions too); `writable` unchanged; file-tool policy unchanged; test 1 asserts both |
| Constraint: no API key in shared or persistent files | Unchanged: the key lives only in the proxy route; test 1 asserts the env has no real key |
| Constraint: OAuth login/refresh unchanged | `prepareLogin`/`harvestLogin` untouched |

## Risks

- **Residual, unchanged from login sessions:** the whole `ghome` is writable for the CLI and its shell. A shell could rename
  the `.gemini` folder or create a login file that does not exist yet. A later OAuth session recovers from this:
  `prepareLogin` replaces a missing or invalid copy with the owner's, and `harvestLogin` refuses a forged one. This is the same
  exposure a login session already has, and this card does not widen it.
- **Workspace override of the auth type:** a repository's `.gemini/settings.json` can still override the lowest-tier
  `selectedType`, as it could before GWP-77. In a key session this fails closed (finding 4). Follow-up idea, not on this card:
  move the auth type into a tier a workspace cannot override (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`, merged with the host file, as
  GWP-77 D5 sketched).
- **Test flakiness:** the overlap test relies on `waitFile` polling, which the GWP-77 block already uses. Reuse its `waitFor`.

## Size

Small: about 5 lines of product code and about 100 to 150 lines of tests in one file.
