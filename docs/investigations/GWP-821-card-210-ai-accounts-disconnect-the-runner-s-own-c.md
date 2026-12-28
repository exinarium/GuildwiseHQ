# Settings > AI accounts: disconnect the runner's own main ChatGPT (Codex) or Gemini sign-in from the page

Design for GWP-821, written before GWP-811 has merged (base: `development` at `3b84c831b`; GWP-811's design read from
its design commit `eab94b24a`). It completes point 2 of the "one place for each setting" work: Settings > AI accounts
must let the person disconnect the main ChatGPT and Gemini sign-in, as for Claude, when that sign-in belongs to the
runner only.

## 1. The question

Today `LoginRuntimeIntegration.remove('')` (`apps/runner/src/integrations/login-runtimes.ts:366`) always refuses the
main Codex / Gemini login ("belongs to the machine: sign out in a terminal"). The page therefore offers no Disconnect
for these two (GWP-811 shows a terminal line instead). We need:

1. a runner-side rule that decides when the main sign-in is the runner's own (and only then removes it);
2. a refusal, otherwise, that carries a plain reason and exactly one next step, and that the page shows **instead of**
   a Disconnect button that would fail;
3. a confirmation naming the agents that use the main account;
4. a running shift that never hangs when its account disappears;
5. no change for named accounts and for Claude; no secret anywhere.

## 2. Findings

### 2.1 Where the main sign-in lives

| Runner user mode | Main Codex folder (`codexMainFolder`, `adapters/codex.ts:167`) | Main Gemini folder (`geminiMainFolder`, `adapters/gemini.ts:146`) |
|---|---|---|
| `dedicated` (separate OS user) | `loginDir`, else `$CODEX_HOME`, else the **runner user's** `~/.codex` | `loginDir`, else `$GEMINI_CLI_HOME/.gemini`, else the **runner user's** `~/.gemini` |
| `current` (the person's user) | after a web sign-in: `<runnerRoot>/accounts/codex-main` (owner marker, `ensureCodexMainOwnedDir`, set as `loginDir` by `mainLoginFolder()`); before that: the person's `~/.codex` | the person's `~/.gemini` (no runner-owned main folder exists for Gemini) |

- The mode comes from `AdapterEnv.runnerUserMode()` = `policy().runnerUser?.mode ?? 'current'` (`runner.ts:2131`).
- `runnerOwned(folder, root)` (`ai-connect.ts:38`) = owner marker in the folder, or inside the runner root.
  `isRunnerHome()` (`login-runtimes.ts:263`) = dedicated mode and `folder.startsWith(home)` (a prefix test without a
  separator: `/home/run` matches `/home/runner2`; not safe enough for deleting).
- Login files: Codex `auth.json` (tokens or `OPENAI_API_KEY`); Gemini `gemini-credentials.json` / `oauth_creds.json`
  (`GEMINI_DEF.hasLogin`), plus `google_accounts.json` (the e-mail shown, not a secret but part of the identity).
- The main account is not in `config.json`'s account list; `LoginAccountRegistry.refresh()` always rebuilds it from
  `mainFolder()`. "Unregistering" the main account is therefore not a config edit: once its login file is gone the
  registry reports it `none` (`refreshPresence`, `poll`).

### 2.2 How a shift uses the main login (`adapters/codex.ts`, `adapters/gemini.ts`)

- `prepareLogin` copies the owner's login file into the agent's private home under a lock
  (`withAuthLock` in-process + `withFileLock('<login file>.aom-lock')` cross-process, `adapters/login-lock.ts`; it
  waits at most 5 s, then runs anyway: it never blocks a shift).
- The session runs on that **private copy**. Deleting the owner's file does not disturb a running session.
- `harvestLogin` after the session hands a refreshed copy back **only when the owner's file exists**
  (codex.ts: `if (!existsSync(mine) || !existsSync(src)) return;`; gemini.ts: `const src = this.loginFile(); if (!src)
  return;`). So a removed sign-in is never re-created by a shift that was running. This is the key fact for AC 5.
- Next shift: `accountGate('main')` → `syncAccounts()` → `hasLogin()` false → `{ state: 'login', login: 'none' }`;
  `authSelection` gives the existing not-signed-in reason. The runtime report (`afterChange` → `reportRuntimes`)
  marks the main account `none`, so the server does not dispatch on it. This is the existing not-signed-in path.
- Two small gaps:
  1. `prepareLogin` with a missing owner file returns **without** removing the agent's old private copy (codex.ts
     ~1690, gemini.ts ~1785). The gate stops it being used today, but the stored sign-in should not linger.
  2. `onExit` with `authFailed` calls `markExpired()` even when the owner's file is gone (codex.ts ~1994, gemini.ts
     ~2195). After a disconnect that would show "expired" instead of "not connected".

### 2.3 Refusal and result plumbing

- `IntegrationService.remove` (`integrations/index.ts:480`) → `adapter.remove()` → `done()`: failures are redacted and
  cut to 400 chars, and an attached `status` is passed back (`clean()` redacts `detail`). The server stores error
  **and status** on the request row (`apps/server/src/commands/integrations.ts:198-250`); the page reads it through
  `useIntegrationRequest` (`IntegrationRequestDto.status`, `.error`; no `code`).
- `IntegrationStatusSchema` (`packages/shared/src/integrations/schema.ts:81`) is parsed by the server on every
  report and stored as JSONB: one new optional field is enough, no migration. Unknown fields are stripped, so an
  older server or runner simply does not carry it.
- `machine` scope policy (`refusal(true)`: web allowed, primary pairing) already applies to removing the main login
  (`scopeOf(method)` is `machine` for statuses with a method). Unchanged.

### 2.4 The page

- `AccountRow` (`components/integrations/AiRuntimeSection.tsx:162`) shows Remove only for named login accounts. Its
  Remove fires `useRemoveIntegration` and toasts on **acceptance** (not on the runner's answer) and passes
  `instance: a.key` (would be `main`, wrong for the main login, whose instance is `''`).
- GWP-811 reuses `AiTile`/`AccountRow` as the ChatGPT and Gemini row bodies of Settings > AI accounts and adds under
  them the line "To sign the main ChatGPT account out, sign out of Codex in a terminal on <name>." (its section 4.4/6).
- Agents per account: nothing lists agents per workstation account today. `workstationAiRuntimes`
  (`apps/server/src/commands/provider-keys.ts:391`, owner-only) returns `pinnedProjects`. `agentScope()`
  (`apps/server/src/dispatcher/accounts.ts:45`) maps an agent (runtime, model, workstation runtimes) to its scope.
  The CEO, DevOps and every chat always use the main account (help article, "Accounts"), so **every active agent on
  that computer whose scope is `codex` (or `gemini`) uses the main account** at least for chats.

### 2.5 Provider sign-out commands

- Codex: `codex logout` clears the cached login (file or OS store) ([OpenAI auth docs](https://developers.openai.com/codex/auth)).
- Gemini CLI: no documented `gemini logout` subcommand was found; the sign-in is changed from inside the CLI
  (`/auth`). The builder must check the wording against the installed CLI (see 4.2) and keep the step to one line.

## 3. Options

**Ownership rule**

1. *Dedicated mode only, folder in the runner user's home.* Literal reading of the card. Leaves `current`-mode
   `codex-main` (created by the runner, marker, inside the runner root, never read by the person's `codex`) as
   "refused, it is your own command line sign-in", which is false.
2. *Runner-owned folder in any mode (marker or inside the runner root), or dedicated mode with the folder inside the
   runner user's real home; everything else refused.* **Chosen.** Same safety: the person's `~/.codex` / `~/.gemini`
   in `current` mode is never touched, and every uncertain case refuses. It also lets a `current`-mode person
   disconnect the ChatGPT sign-in the runner made in its own folder. The `current`-mode Gemini main is always the
   person's `~/.gemini`, so it is always refused. (Owner asked to confirm this point; see 8.)

**How to remove**

1. *Run the provider's logout (`codex logout`).* No Gemini equivalent; a subprocess that may fail or hang; may touch an
   OS key store the runner does not use. Rejected.
2. *Delete the login files under the adapters' own lock.* Deterministic, testable, no subprocess. **Chosen.**
3. *Delete the whole folder.* Codex/Gemini folders hold settings, history, the owner marker, `config.toml`
   (`cli_auth_credentials_store = "file"`). Rejected: only the sign-in goes.

**Running shifts**

1. *Stop shifts that run on the account.* A new stop path, interrupts finished work, and a killed CLI could leave a
   worktree half-done. Rejected (the card says use the existing paths).
2. *Let them finish on their private copy; never hand the copy back; next shift sees "not signed in".* **Chosen.**
   Already true in the code (2.2); this card pins it with tests and closes the two small gaps.

**How the page knows (before the click)**

1. *Try remove and show the refusal.* The person meets a failing Disconnect first. Rejected by the card.
2. *A runner-computed `signOut` fact on the main status.* **Chosen.** The runner decides; the page only renders.
   The refusal of `remove` carries the same fact (a second safeguard).

## 4. Design

### 4.1 Shared (`packages/shared/src/integrations/schema.ts`)

Add to `IntegrationStatusSchema` (after `signInMethod`):

```ts
/**
 * AI runtimes (Codex, Gemini CLI), main account with a sign-in: can the page sign it out, decided by the runner from where
 * the sign-in is kept and which OS user it runs as. `terminal`: it is not the runner's alone; `reason` says why and `step`
 * is the one thing to do (one command at most, never a path or a value).
 */
signOut: z
  .object({
    from: z.enum(['page', 'terminal']),
    reason: z.string().max(300).optional(),
    step: z.string().max(200).optional(),
  })
  .optional(),
```

Also add `not_owned` to the doc comment of `IntegrationCommandResultSchema.code`. Nothing else in shared. No server
code change for the field (JSONB, schema-driven).

### 4.2 Runner

**`apps/runner/src/integrations/ai-connect.ts`** — one pure ownership function next to `runnerOwned`:

```ts
export type MainSignInOwner = 'runner' | 'person' | 'unknown';

/**
 * Whose is the main sign-in kept in `loginFolder` (Codex: the CODEX_HOME; Gemini: the `.gemini` folder)? `runner`: a folder
 * the runner made (owner marker in it or in its parent account root, or inside the runner root), or, with a separate runner
 * user, a folder inside that user's own home. `person`: the runner is the person's own user and the folder is theirs.
 * Anything else, or anything that cannot be resolved, is `unknown` (treated like `person`: never removed).
 */
export function mainSignInOwner(i: {
  loginFolder: string; accountRoot: string; runnerRoot: string; home: string; mode: RunnerUserMode | undefined;
}): MainSignInOwner
```

Rules, in order (every path through `realpathSync`; a resolve failure → `unknown`):
1. marker in `loginFolder` or `accountRoot`, or `isUnder(real(loginFolder), real(runnerRoot))` → `runner`;
2. `mode === 'dedicated'` and `isUnder(real(loginFolder), real(home))` → `runner` (use `isUnder`, not `startsWith`);
3. `mode === 'current'` → `person`;
4. else → `unknown` (no mode, or a dedicated runner whose `loginDir` points outside its home, or a symlink that
   leads out of it).

Optionally make `isRunnerHome()` in login-runtimes.ts use `isUnder` too (export it); behaviour for real homes is the
same.

**`apps/runner/src/adapters/login-accounts.ts`** — extend `LoginRuntimeDef` with:
- `signInFiles(folder): string[]` — Codex `[auth.json]`; Gemini `[gemini-credentials.json, oauth_creds.json,
  google_accounts.json]`;
- `lockFiles(folder): string[]` — the lock names the adapters use: Codex `[auth.json.aom-lock]`; Gemini both
  `gemini-credentials.json.aom-lock` and `oauth_creds.json.aom-lock` (the adapter's `LOGIN_FILES` order differs
  from `GEMINI_DEF.loginFile`'s, so take both, in a fixed order);
- `signOutStep: string` — the one command shown when the runner refuses: Codex ``Run `codex logout` in a terminal on
  this computer.``; Gemini: the builder confirms with the installed CLI (`gemini --help`, its slash commands) and
  writes one line, e.g. ``Open `gemini` in a terminal on this computer and use /auth to sign out.`` No path, no
  `CODEX_HOME=`.

**`apps/runner/src/integrations/login-runtimes.ts`**

1. `private mainOwner(a: LoginAccount): MainSignInOwner` → `mainSignInOwner({ loginFolder: a.folder, accountRoot:
   a.root, runnerRoot: this.env.paths.root, home: this.env.home, mode: this.env.runnerUserMode?.() })`.
2. `private signOutFact(a)`: `runner` → `{ from: 'page' }`; `person` → `{ from: 'terminal', reason: 'This <ChatGPT |
   Gemini> sign-in is also your own command line sign-in on this computer, so Guildwise does not remove it.', step:
   def.signOutStep }`; `unknown` → `{ from: 'terminal', reason: 'Guildwise cannot tell that this sign-in is only its
   own, so it leaves it alone.', step: def.signOutStep }`. Use the provider names (ChatGPT, Gemini) in the text, as
   the page does.
3. `status('')`: add `signOut` when `login !== 'none'` (connected or expired), main only. Named accounts never get it.
4. `remove('')` (replaces the early refusal):

```ts
const h = this.handle; const a = this.account('');
if (!h || !a) return this.status('');
if (!a.hasLogin() && !existsAny(this.def.signInFiles(a.folder))) return this.status('');   // nothing to remove
const fact = this.signOutFact(a);
if (fact.from !== 'page')
  return { error: `${fact.reason} ${fact.step}`, code: 'not_owned', status: await this.status('') };
// any sign-in file that is a symlink: refuse as unknown (never follow it out of the folder)
await withLocks(this.def.lockFiles(a.folder), () => {
  for (const f of this.def.signInFiles(a.folder)) rmSync(f, { force: true });   // files only, never the folder
});
a.auth.markNone(); a.watchedMtime = 0;
this.env.log?.info(`${this.kind} main account: signed out from the page`);      // no folder, no file names
h.registry.refresh(); await h.afterChange();
return this.status('');                                                          // not_connected
```

   `withLocks` nests `withFileLock` from `adapters/login-lock.ts` over the list (fixed order, each waits ≤ 5 s then
   runs anyway: never hangs). A removal error → `{ error: 'The sign-in could not be removed on this computer.', code:
   'failed', status }` (no `errText(err)`: an fs error carries the path). Do not touch `loginDir` in config: the main
   account keeps its folder, so a later "Sign in" lands in the same runner-owned place (for `current` Codex the
   `codex-main` folder and its `config.toml` stay).
5. Named-account branch of `remove(instance)`: unchanged.
6. Update the doc comment of `remove`.

**`apps/runner/src/adapters/codex.ts` and `gemini.ts`** (small, defensive):
- `prepareLogin`: when the owner's login file is missing, remove the agent's private copy (Codex: `rmSync(dest,
  {force:true})`; Gemini: each `LOGIN_FILES` in the agent's `.gemini`) before returning. A removed sign-in then never
  survives in an agent's home.
- `onExit` with `authFailed`: when the owner's login file does not exist, call `markNone()` instead of `markExpired()`
  and do not set `authBad`. The page then says "not connected", not "expired".
- `harvestLogin`: no change (its missing-file return is the guarantee); add a comment naming it.

**`apps/runner/src/integrations/index.ts`**: no change needed (`remove` already redacts the error and passes the
status). Check that the audit `detail` for `not_owned` is the sentence (no path).

### 4.3 Server (`apps/server/src/commands/provider-keys.ts`, `packages/shared` response schema)

Add to `AiRuntimesResponseSchema`:

```ts
/** Agents on this computer per login scope (`codex`, `gemini`): each uses the main account at least for chats; the CEO and DevOps always. */
mainAccountAgents: z.array(z.object({ scope: z.string(), agentId: z.uuid(), name: z.string().max(120) })).default([]),
```

In `workstationAiRuntimes` (already owner-only):

```sql
SELECT a.id, a.name, a.runtime, a.model, ws.runtimes
  FROM agents a JOIN workstations ws ON ws.id = a.workstation_id
 WHERE a.workstation_id = $1 AND a.status = 'active'
   AND EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = a.org_id AND om.user_id = $2 AND om.status = 'active')
 ORDER BY a.name LIMIT 200
```

then keep the rows whose `agentScope(row)` is `codex` or `gemini` (pure helper `mainAccountAgentsOf(rows)` with a unit
test). Agents of organisations the person is not a member of are not named (no rights change). The scope list may
include `claude-code` too if GWP-811's Claude body wants it later; this card only uses codex/gemini.

### 4.4 Web

Files: `components/integrations/AiRuntimeSection.tsx` (AccountRow), the GWP-811 ChatGPT/Gemini row body in
`components/settings/AiAccounts.tsx`, its words file `components/settings/ai-accounts-words.ts`, and a pure helper in
`lib/ai-accounts.ts` (GWP-811's file):

```ts
/** The runner's sign-out answer for the main login of a kind, from the integrations page data (B). */
export function mainSignOut(page: WorkstationIntegrationsResponse | undefined, kind: 'codex' | 'gemini'):
  IntegrationStatus['signOut'] | undefined
```

`AccountRow`, main login row of `codex` / `gemini`, `a.state !== 'none'`:

| `signOut` | Shown |
|---|---|
| `from: 'page'` | button **Disconnect** (`danger-ghost`, `data-testid="ai-disconnect-<tile>-main"`, disabled with the existing `blocked` reason) |
| `from: 'terminal'` | no Disconnect; a short note (`data-testid="ai-signout-<tile>-main"`): `reason`, then `step` with the command in `<code>` (render backtick text as code). No path. |
| absent (older runner) | GWP-811's existing terminal line, unchanged |

Disconnect opens a `ConfirmDialog`:
- title: "Disconnect the main ChatGPT account on <computer>?" (Gemini likewise);
- description: "Guildwise signs this account out on <computer>. These agents use it and stop using ChatGPT there
  until you sign in again: Ada, Linus, …. Shifts already running finish first." When the list is empty: "No agent
  uses it right now." The names come from `mainAccountAgents` filtered by `scope === tile.id` (show all; they are
  ≤ 200 and already filtered by rights; list `data-testid="ai-disconnect-agents"`);
- confirm label "Disconnect"; Cancel closes, no request.

On confirm: `useRemoveIntegration` with `{ requestId: newId(), kind: tile.id, instance: '' }` (empty instance for the
main login), then `useIntegrationRequest(workstationId, requestId)`:
- `done` → toast "Main ChatGPT account disconnected"; invalidate `['ai-runtimes', ws]` and the integrations keys
  (GWP-811 already adds the ai-runtimes invalidation; add it here if it is not there), so the row shows **Not signed
  in** without a reload;
- `failed` with `status.signOut.from === 'terminal'` → show the reason and step note (same component as above), not
  an error box;
- other failure → `ErrorBox` with the request's error.

Named rows (Remove) and the key rows: unchanged (same test ids, same toast). Claude rows (IntegrationTile): unchanged.

### 4.5 Help

- `apps/web/src/help/articles/ai-runtimes.md`, "Accounts" (after the **Remove** sentence): "**Disconnect** on the main
  ChatGPT or Gemini account signs it out on that computer when the sign-in belongs to Guildwise alone: the runner runs
  as its own user, or the runner made the sign-in in its own folder. When the runner runs as your own user, that
  sign-in is also your own command line sign-in: the page says so and shows the one command to sign out in a
  terminal. Shifts already running finish; the next ones wait until you sign in again."
- `apps/server/src/assistant/pack/topics/ai-runtimes.md`: the same in one bullet.

## 5. Security

- No file content is read for the decision (only `realpath`, `existsSync`, `lstat`). Removal unlinks files.
- Logs: one info line without folder or file names. Refusal/failure texts are fixed sentences; never `errText(err)`
  on fs errors (paths). `IntegrationService.done()` still redacts and truncates.
- `signOut.step` is a fixed string per runtime (a command, no path, no value).
- The agents list is owner-only (route) and limited to organisations the person is a member of.

## 6. Risks

- **Wrong ownership → deleting the person's own sign-in.** Mitigated by: `realpath` + `isUnder` (no prefix bug),
  explicit `dedicated` mode, `unknown` → refuse, symlinked login files → refuse, files only (never the folder), and
  tests that compare the person's folder byte-for-byte before and after.
- **Harvest race re-creating the file.** Removal holds the adapters' file locks; harvest returns when the owner file
  is missing. Tested.
- **GWP-811 lands differently** (row body names, helper file). Adjust the placement in 4.4 only; the runner, shared
  and server parts do not depend on it.
- **Gemini step wording** must match the installed CLI; it is one constant.
- **Version skew.** Old runner: no `signOut` → the page keeps GWP-811's terminal line. Old server: strips the field →
  same. New runner, old page: remove now succeeds for owned sign-ins only when someone calls it (old page never
  offers it for main).

## 7. Tests (builder; unit only)

Runner (`apps/runner/test/`):
- `ai-connect.test.ts`: `mainSignInOwner` table: marker in folder / in root → runner; inside runner root → runner;
  dedicated + inside home → runner; dedicated + `/home/run` vs home `/home/runner2` (prefix) → unknown; dedicated +
  symlink out of home → unknown; current + person's `~/.codex` → person; mode undefined → unknown.
- `provider-login-integrations.test.ts` (AC 1, 2, 3, 4, 6, 7):
  1. dedicated, main Codex `auth.json` in the runner home: `status('').signOut.from === 'page'`; `remove('')` →
     `not_connected`, `auth.json` gone, `config.toml` and folder kept, `afterChange` called, registry main `none`.
  2. Same for Gemini (all three files gone, `settings.json` kept).
  3. current mode, person's `~/.codex` / `~/.gemini`: `signOut.from === 'terminal'` with reason + step;
     `remove('')` → `code: 'not_owned'`, every file's bytes and mtime unchanged, `status.signOut` present.
  4. current mode, `codex-main` (marker): removal allowed (decision 3/8).
  5. unknown mode / symlinked `auth.json` → refused, nothing changed.
  6. Named Codex/Gemini accounts: existing tests unchanged and green; one added assertion that named statuses carry no
     `signOut`.
  7. Secret check: fixture tokens (`sk-test-…`, a fake JWT, a fake refresh token) in the files; capture `env.log`,
     the outcome JSON and the audit lines through `IntegrationService` (`integrations-service.test.ts`); assert none
     of the token strings, `auth.json`, `oauth_creds`, or the folder path appear.
- `integrations-service.test.ts`: `integration.remove` of main codex goes through `refusal(true)` (machine policy),
  the refused result carries `status.signOut`, the owned result carries `not_connected`.
- Codex / Gemini adapter tests (existing adapter test files): running session (AC 5): prepare → remove the owner file
  (through the integration, holding the lock) → harvest with a newer private copy → owner file still absent;
  `accountGate('main')` → `{ state: 'login', login: 'none' }` with no wait (assert it returns, no timer); `onExit`
  with `authFailed` and the owner file missing → account `none`, not `expired`; `prepareLogin` with the owner file
  missing removes the agent's private copy.
- Claude: existing Claude integration tests unchanged and green (AC 6).

Server: unit test of `mainAccountAgentsOf` (codex/gemini scopes, gemini on key → excluded, other org excluded by the
query) and the `workstationAiRuntimes` route test asserting `mainAccountAgents`.

Web (`apps/web/src/test/ai-runtimes.test.tsx` and GWP-811's `settings-ai-accounts.test.tsx`):
- main ChatGPT with `signOut.from: 'page'`: Disconnect visible; the dialog lists the agents of scope `codex` only;
  Cancel → no POST; Confirm → POST `/remove` with `instance: ''`; request `done` → ai-runtimes refetched and the row
  shows **Not signed in** (AC 1, 3, 8).
- Same for Gemini (AC 2).
- `signOut.from: 'terminal'`: no Disconnect, reason and the single step shown (AC 4, 9).
- refusal from the request (`failed` + `status.signOut`): reason and step, no error box.
- no `signOut` (old runner): GWP-811's terminal line.
- named rows and key rows: Remove as before (AC 6, 10).

Manual (testers): dedicated runner: disconnect main ChatGPT and Gemini from the page; current-mode runner: the
explanation shows and the person's own `codex login status` / Gemini CLI are still signed in.

## 8. Decisions and open point

- Running shifts finish on their private copy and are not stopped; the next shift takes the existing not-signed-in
  path. (Card: "ends normally or stops with a clear reason".)
- Only sign-in files are deleted; folders, settings and `loginDir` stay.
- **Open (asked the owner, non-blocking):** in `current` mode the main ChatGPT sign-in made from the page lives in the
  runner's own `codex-main` folder, not in the person's `~/.codex`. This design lets the page disconnect it (it is the
  runner's alone). If the owner wants the literal rule ("never from the page when the runner is the person's user"),
  change rule 1 of `mainSignInOwner` to apply only in `dedicated` mode and give that case the `unknown` wording; tests
  4 flips.

## 9. Acceptance criteria → design

| AC | Covered by |
|---|---|
| 1 Dedicated, ChatGPT: confirmation names agents, signs out, row shows not connected without reload | 4.2 `remove('')` + `signOut: page`; 4.3 `mainAccountAgents`; 4.4 dialog + request polling + invalidation; tests runner 1, web 1 |
| 2 Same for Gemini | same; tests runner 2, web 2 |
| 3 Cancel leaves it unchanged | 4.4 Cancel sends nothing; web test |
| 4 Person's own user: nothing removed, reason + one step | 4.2 ownership `person` → `signOut: terminal`, `remove` refuses `not_owned`; 4.4 note instead of Disconnect; tests runner 3, web 3/4 |
| 5 Running shift never hangs, ends normally or with a reason | 2.2 private copy + harvest skip; 4.2 locks with bounded wait, `onExit` → `none`, `prepareLogin` cleanup; adapter tests |
| 6 Named accounts and Claude unchanged | named branch untouched; Claude code untouched; existing tests + assertions |
| 7 No secret in logs, events, errors, responses | section 5; secret test |
| 8 Tests cover 1-6 | section 7 |

## Assumptions about unlanded dependencies (GWP-811)

1. GWP-811 reuses `AiTile` / `AccountRow` from `AiRuntimeSection.tsx` as the ChatGPT and Gemini row bodies and passes
   a `PageCtx` whose `page` holds the computer's integrations statuses (B). If it renders its own row instead, put the
   Disconnect / note logic there; the runner, shared and server parts are unchanged.
2. GWP-811 shows a terminal sign-out line for the main ChatGPT/Gemini login; this card replaces it when `signOut` is
   reported and keeps it as the fallback for older runners.
3. GWP-811 adds `lib/ai-accounts.ts` and `ai-accounts-words.ts`; new strings go there. If not, put them next to
   `AccountRow`.
4. GWP-811 adds the `['ai-runtimes', ws]` invalidation in `useIntegrationRequest`; if not, this card adds it.
5. GWP-811 changes no runner, shared or server code (its design says so); no conflict with 4.1-4.3.
