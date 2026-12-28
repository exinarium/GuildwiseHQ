# GWP-843: Removing a named AI account also removes the agents' copies; a Claude session never overwrites another account's sign-in

Covers backlog items cb6d5982 (named-account copies) and f2c6c65b (Claude harvest account check), plus "one folder, one lock" for Codex and Gemini. Runner only (`apps/runner`). Builds on GWP-842 (`adapters/login-copies.ts`, landed in `cf3ed69f8`).

## Revision 2026-12-28 (checked against the landed GWP-842 code)

The first version was designed before GWP-842 landed. Each assumption was checked against `cf3ed69f8`:

| # | Assumption | Result | What changed |
|---|---|---|---|
| 1 | `login-copies.ts` with a lock-free inner step, a locked outer step and path checks | Holds in substance (`removeMainCopiesLocked` / `removeHomeCopiesLocked` lock-free, `dropSignedOutCopies` locked, `plainDir` / `within` / `unlinkCopy` / `protect` checks). Its shape differs. | Named accounts reuse `COPY_SPEC`, `agentMainCopies` (generalised to an account), `removeHomeCopiesLocked` and `unlinkCopy`. There is no separate `removeInside` helper and no recursive `rmSync`. Gemini removes the same two login files as main (not the whole `.gemini` folder). A file-level symlink is unlinked, never followed (GWP-842's rule). A folder-level symlink is skipped. See 4.1. |
| 2 | In-memory sign-out generation per runtime, compared at harvest | Holds (`generations: Record<CopyRuntime, …>`, `signOutGeneration(rt)`, `noteMainSignedOut`). Another function already has the name `copyGeneration`. | `copyGeneration(home)` / `setCopyGeneration(home, gen)` already exist and mean "the generation a home's copy was written in". This card keys the per-account counter by `(rt, account)` through `signOutGeneration(rt, account = 'main')` and `noteAccountRemoved(rt, key)`. The names `copyGeneration(rt, account)` / `bumpCopyGeneration` from the first version are dropped. See 4.1, 4.4. |
| 3 | Startup sweep in `Runner.start` after orphan sessions are killed, before the first shift | Holds (`runner.ts:2797-2800`, `await this.dropCopies(...)` after `killOrphanSessions`, before the review/tmp sweeps). | None. The named sweep goes right after these three lines. |
| 4 | Claude harvest gets a main sign-out check; the `expiresAt` compare stays | Holds. The shape is a `guard?: () => boolean` option, run first under the lock, that blocks only the model login (plugin sign-ins still go back). Prepare has `onCopied`. | No new `stillValid` option. The named-account check and the account check are layered on `guard`: it returns `'login'` (block the model login, GWP-842's main case) or `'all'` (write nothing, drop the copy). The origin is captured in `onCopied`, so `prepareAgentCredentials` keeps its return type (R4 is gone). See 4.4, 4.5. |
| 5 | One lock helper for sign-out and the adapters' `locked()` | Partly. `withLocks` moved to `login-lock.ts` as `withFileLocks(locks, fn)`. `LoginRuntimeDef.lockFiles(folder)` is the lock list for sign-out and `dropCopies` (Gemini: both `gemini-credentials.json.aom-lock` and `oauth_creds.json.aom-lock`). The adapters' `locked()` still lock one file derived from the login file that exists. | Not a new fixed Gemini name. Every caller takes `def.lockFiles(folder)` through one helper `withLoginLock(rt, folder, fn)` = in-process chain + `withFileLocks(loginDef(rt).lockFiles(folder), fn)`. The adapters' `locked()` switch to it. This gives the same lock set everywhere and still excludes an older runner (it takes one of the two). See 4.2. |

Other facts the builder needs: the agents root is `this.paths.agents` (runner) / `this.env.paths.agents` (integrations), not `agentsRoot`. `prepareAgentCredentials` and `harvestAgentCredentials` each have exactly one caller (`claude-code.ts:3744`, `:3804`). `claude-auth.ts` `withLock` still runs `mkdirSync(dirname(lockFile))` (line 171), so the "createDir" trap stands.

## 0. Source basis and limits

- First version: designed from a v1.10.0 checkout plus the code graph. Revised against development at `cf3ed69f8`, which includes GWP-842. Line numbers below are from `cf3ed69f8` where stated.

## 1. Questions

1. How do we remove every app-made copy of a named Codex, Gemini or Claude account from every agent folder, under the adapters' own locks, without touching anything else?
2. How does a busy session on a removed account avoid writing its copy back?
3. How can `harvestAgentCredentials` tell which Claude account a login belongs to? What happens when it cannot tell?
4. Where can the adapters and sign-out end up with different folders or lock files, and how do we close that?

## 2. Findings

### 2.1 Where the copies live

`sandboxFor` (`sandbox/sandbox.ts`) puts every agent in `<dataDir>/agents/<id>/`. The per-account folders inside it are:

| Runtime | Main copy (GWP-842 `COPY_SPEC`) | Named-account copy (this card) |
|---|---|---|
| Claude | `claude/.credentials.json` | `claude-acct-<KEY>/.credentials.json` |
| Codex | `codex/auth.json` (+ regular `codex/aom-sessions/<s>/auth.json`) | `codex-acct-<KEY>/auth.json` (+ regular `codex-acct-<KEY>/aom-sessions/<s>/auth.json`) |
| Gemini | `gemini/.gemini/{oauth_creds,gemini-credentials}.json` | `gemini-acct-<KEY>/.gemini/{oauth_creds,gemini-credentials}.json` |

- Keys match `ACCOUNT_KEY_RE = /^[a-z][a-z0-9-]{0,31}$/` (`packages/shared`). They cannot contain `/`, `.` or `..`. `main` is reserved.
- The Gemini adapter copies only the two `LOGIN_FILES` into an agent's `.gemini` (`gemini.ts:1209`, `prepareLogin`). The rest of that folder (settings, policies) is the runner's own per-session setup. So "the copy" in `gemini-acct-<KEY>/.gemini` means those two files, exactly as for main.
- `claude-acct-<KEY>` can exist for a Codex-only key (it is the sandbox config dir for a shift on KEY). Harmless: only `.credentials.json` in it is removed, and only when KEY is not a registered Claude account.

### 2.2 Removal today

- Codex/Gemini: `LoginRuntimeIntegration.remove` (`integrations/login-runtimes.ts`) calls `unregisterLoginAccount`, deletes the account's own folder when it carries `OWNER_MARKER`, then refreshes the registry. It takes no lock and does nothing in agent folders.
- Claude: `ClaudeCodeIntegration.remove` (`integrations/claude-code.ts`) removes a token account's token store and calls `unregisterAccount`. A config-dir folder is kept. No lock, nothing in agent folders.
- CLI: `accountsRemove` (`cli.ts`) calls `unregisterAccount` from a separate process. The builder checks whether it also handles Codex/Gemini keys on development.

### 2.3 Locks today (`cf3ed69f8`)

- `login-lock.ts`: `withFileLock(dir, fn)` (mkdir lock folder, bounded wait, then runs anyway) and, new from GWP-842, `withFileLocks(locks, fn)` (fixed order).
- `LoginRuntimeDef.lockFiles(folder)`: Codex `[auth.json.aom-lock]`, Gemini `[gemini-credentials.json.aom-lock, oauth_creds.json.aom-lock]`. Used by `signOutMain`, `Runner.dropCopies` and Gemini's `dropCopiesIfSignedOut`.
- Codex `locked()` (`codex.ts:1710`): module-private `withAuthLock` chain + `withFileLock(`${loginFile(account)}.aom-lock`)`. For main that equals `CODEX_DEF.lockFiles(folder)`.
- Gemini `locked()` (`gemini.ts:1788`): chain + ONE lock beside whichever login file exists (`gemini-credentials.json` first). Sign-out takes both, so main sign-out is excluded. Two adapter callers can still lock different files when a file appears or disappears between them. That is the remaining "two locks" gap.
- Claude `withLock` (`claude-auth.ts:164`) runs `mkdirSync(dirname(lock))`. Main lock: `<dataDir>/claude-credentials.lock`. Named: `<configDir>/.aom-credentials.lock`. A lock on a deleted account folder **recreates the folder**.
- Unknown named key: Codex `loginFile` → `~/.codex-gw-unknown-<KEY>/auth.json`, Gemini `loginDir` → `~/.gemini-gw-unknown-<KEY>/.gemini` (`gemini.ts:1275`). `withFileLock` gets ENOENT and runs unlocked. A harvest after removal must lock the folder bound at prepare.

### 2.4 The busy-agent gap

- Codex/Gemini harvest for a named account has no GWP-842 guard (it only runs for main). After removal the source becomes the "unknown" path: nothing goes back, but the agent's copy stays. The CLI inside a running session can rewrite its `auth.json` after a removal deleted it.
- Claude binds `credentialPaths` at session start. For a removed config-dir account the folder stays on disk, so `harvestAgentCredentials` (no guard for named accounts) writes the refreshed token back into a folder that is no longer an account, and the agent copy stays.
- Prepare has the same race: a prepare that resolved the account before removal waits for the lock, then copies the login in.

### 2.5 Claude account identity

- `.credentials.json` (`claudeAiOauth`) names no account, and the access token is opaque (no JWT), so Codex's `codexLoginProblem` approach cannot be copied.
- Claude Code keeps the signed-in account in `.claude.json` → `oauthAccount` (`accountUuid`, `organizationUuid`, …). Main: `<home>/.claude.json`. Config-dir account: `<configDir>/.claude.json` (`readProfile` in `claude-accounts.ts`; `claude-main-swap.ts` swaps it on "Make main").
- The agent's copy is always rewritten whole from the canonical file at prepare, so the agent's account is "the canonical account at prepare time".
- Refresh tokens rotate, so token equality alone cannot prove "same account" after any refresh.

### 2.6 One folder

- `LoginAccountRegistry` resolves main through `deps.mainFolder()` (fresh config) at every `refresh()` (`login-accounts.ts:362-374`).
- `CodexAdapter.loginFile()` (`codex.ts:1082`) and `GeminiAdapter.loginDir()` (`gemini.ts:1277`) resolve main through `codexMainFolder(this.cfg, …)` / `geminiMainFolder(this.cfg, …)`. `this.cfg` is the start-time object, so after "Make main" or `setMainLoginDir` the adapters keep the old folder and lock. GWP-842's `dropCopiesIfSignedOut` and harvest guards inherit this, because they call `this.loginFile()` / `this.loginDir()`.
- Other resolver callers: `codex.ts:2362` (`runHarnessIn`), `headlessEnv` (`integrations/headless.ts`).

## 3. Options

- A. Where removal lives. A1 (chosen): extend `login-copies.ts` (account parameter on its existing functions). A2: a new module. Refused by AC10.
- B. Busy-agent write-back. B3 (chosen): both a fresh-config "still registered" check and the in-memory generation for `(rt, key)`, under the lock. The config check alone misses remove-then-re-add. The generation alone misses a CLI removal in another process.
- C. Claude identity. C3 (chosen): refresh-token lineage first, then `oauthAccount` uuid, otherwise unknown, which means no write.
- D. Lock. D1 (revised): one helper over the existing `def.lockFiles(folder)` + `withFileLocks`, used by adapters, sign-out, removal and sweeps. No new lock scheme and no renamed lock file.

## 4. Design

### 4.1 `adapters/login-copies.ts` (extend GWP-842's functions)

```ts
/** Folder of an account's copy inside an agent folder: main = COPY_SPEC[rt].dir[0]; named = `${rt}-acct-${key}`. */
export function accountHomeName(rt: CopyRuntime, account: string): string | undefined; // undefined: key fails ACCOUNT_KEY_RE

/** GWP-842's agentMainCopies, generalised: the copy files of ONE account (default main) in every agent. */
export function agentCopies(rt: CopyRuntime, agentsRoot: string, account = 'main', protect = ownerSignInDirs()): string[];
export const agentMainCopies = (rt, root, protect?) => agentCopies(rt, root, 'main', protect); // kept for callers/tests

/** LOCK-FREE: the caller holds the account's locks. Notes the removal (generation of (rt,key) up) and unlinks every agent's copy of key. */
export function removeAccountCopiesLocked(rt: CopyRuntime, agentsRoot: string, key: string, o?: { protect?: readonly string[] }): number;

/** Startup: copies of named keys of rt that `registered(key)` says are gone. Never 'main', never a registered key. */
export function sweepUnregisteredCopies(rt: CopyRuntime, agentsRoot: string, registered: (key: string) => boolean | undefined, log?: (m: string) => void): number;

// generation, keyed by (rt, account); main keeps GWP-842's behaviour unchanged
export function signOutGeneration(rt: CopyRuntime, account = 'main'): number;
export function noteAccountRemoved(rt: CopyRuntime, key: string): void; // always +1
```

- `agentCopies`: the loop of `agentMainCopies` with `spec.dir[0]` replaced by `accountHomeName(rt, account)`. Keep everything else: `realOrUndefined(agentsRoot)`, the agent entry must be an lstat directory, `plainDir(dir)` (lstat directory and realpath equals itself, so a linked `codex-acct-K` or `gemini-acct-K/.gemini` is skipped), the `protect` guard (`ownerSignInDirs()`: a custom login folder pointed into an agent folder is never touched), and the Codex `aom-sessions/<s>/auth.json` rule (regular file only).
- Deletion goes through `unlinkCopy` only. A regular file is unlinked. A symlink at file level is unlinked itself and never followed, so the outside target is untouched (GWP-842's rule). Directories are never removed, so no `rmSync` recursive.
- Named key validation: `accountHomeName` returns undefined for a key failing `ACCOUNT_KEY_RE` or equal to `main`. Callers then do nothing.
- `sweepUnregisteredCopies`: list `agents/<id>/` entries matching `^(claude|codex|gemini)-acct-([a-z][a-z0-9-]{0,31})$` for rt, collect the keys, and for each key where `registered(key) === false` (strictly false; `undefined` = config unreadable = skip) call the `removeAccountCopiesLocked` path. No lock is needed: it runs before any session, and an unregistered key has no lock that any adapter would take. Put that reason in a comment.
- The generation record becomes `Map<string, { gen; signedIn }>` keyed `${rt}:${account}`. `noteMainSignedIn` / `noteMainSignedOut` keep their signature and act on `main`. `copyGeneration(home)` / `setCopyGeneration(home, gen)` stay as they are: homes of named accounts are distinct paths, so they work for named keys too.
- `harvestBlocked(rt, g)`: add `account?: string` and `gone?: () => boolean` to `HarvestGuard`. For a named account (`account && account !== 'main'`): if `gone()` (not registered, fresh config) or `g.gen !== signOutGeneration(rt, account)`, run `removeHomeCopiesLocked(rt, g.home, g.extraFiles)` and return `'removed'`. Main keeps its exact current branch. `removeHomeCopiesLocked` already works for a named home (`spec.dir.slice(1)`).
- Logs: runtime, key, counts only. Never paths or contents (GWP-842's rule).

### 4.2 One lock helper (`login-lock.ts`)

```ts
const chains: Record<'codex' | 'gemini', Promise<unknown>> = …;   // the in-process chains, moved out of codex.ts / gemini.ts
/** The one lock of a login folder: the runtime's in-process chain + every file lock of `locks` (def.lockFiles(folder)). */
export function withLoginLock<T>(rt: 'codex' | 'gemini', locks: readonly string[], fn: () => T | Promise<T>): Promise<T>;
```

- Callers pass `loginDef(rt).lockFiles(folder)`. Passing the list keeps `login-lock.ts` free of an import of `login-accounts.ts`.
- `CodexAdapter.locked` / `GeminiAdapter.locked` become `withLoginLock(rt, def.lockFiles(this.loginFolder(account)), fn)`. Gemini thereby takes both lock files in fixed order, the same set as sign-out. A file appearing or disappearing no longer changes the lock (closes 2.3).
- `signOutMain`, `Runner.dropCopies`, `dropCopiesIfSignedOut` (Codex currently passes `[`${mainFile}.aom-lock`]`: switch to `CODEX_DEF.lockFiles(folder)`), removal and the per-agent drop all use the same helper or `withFileLocks(def.lockFiles(folder))`. `dropSignedOutCopies` keeps its `locks` parameter.
- Claude keeps `withLock` from `claude-auth.ts`. Add `withLock(lock, fn, { createDir: false })`: when `dirname(lock)` does not exist, run `fn` without the lock and do not create the folder. Use it for named accounts in removal, harvest and prepare.

### 4.3 Removal

Codex/Gemini, `LoginRuntimeIntegration.remove(instance)`:
```ts
const a = h.registry.get(instance); if (!a || a.main) return …;
const folder = a.folder;                               // captured before unregistering
let copies = 0;
await withLoginLock(rt, this.def.lockFiles(folder), () => {
  noteAccountRemoved(rt, a.key);
  unregisterLoginAccount(configPath, rt, a.key);
  h.registry.refresh();
  copies = removeAccountCopiesLocked(rt, this.env.paths.agents, a.key);
});
// then the existing OWNER_MARKER folder deletion, unchanged; log "<kind> account <key>: removed, <n> agent copies removed"
```
- Errors: as in `signOutMain`, catch and never pass an fs message (it names a path).

Claude, `ClaudeCodeIntegration.remove(instance)` (and `cli.ts` `accountsRemove`):
```ts
const lock = acct.lockFile();   // new: <configDir>/.aom-credentials.lock for a config-dir account; undefined for token accounts
const run = () => { noteAccountRemoved('claude', key); token? store.remove(); unregisterAccount(config, key);
                    registry?.refresh(); copies = removeAccountCopiesLocked('claude', agents, key); };
await (lock ? withLock(lock, async () => run(), { createDir: false }) : run());
```
- CLI: no registry in that process. Read the configDir from `loadConfig` before unregistering, and the agents root from the runner paths the CLI already resolves. The generation does not cross processes. The running runner's harvest catches the removal through the fresh-config check (4.4). Change the message so it says the agents' copies were removed and the account folder was kept.
- If the CLI removes Codex/Gemini keys too, share one exported function (`removeLoginAccount(def, key, deps)` in `login-accounts.ts` or the integration) rather than a copy.
- No server or web change: the result status is unchanged.

### 4.4 Prepare and harvest re-check under the lock

Add `LoginAccountRegistry.registered(key): boolean | undefined` (`refresh()` from fresh config, then `byKey.has(key)`; `main` → true; config unreadable → undefined). Add the same to `ClaudeAccountRegistry`.

Codex and Gemini, named account (main keeps GWP-842's path unchanged):
- Prepare under the lock: if `registered(key) !== true`, `removeHomeCopiesLocked(rt, home)` and throw the normal "account is not set up" error. Otherwise record `gen = signOutGeneration(rt, key)` and the bound `folder` (the account's folder at prepare). Codex stores it in `loginGens` (by `sessionHome`) as GWP-842 does for main: extend the map value to `{ gen, folder, account }`. Gemini returns it from `prepareLogin`, as GWP-842 does for main, and passes it to `harvestLogin`.
- Harvest: lock `def.lockFiles(boundFolder)`, not the re-resolved `loginFile(account)`, which becomes `.codex-gw-unknown-*` after removal. First under the lock: `harvestBlocked(rt, { account, gone: () => registry.registered(key) === false, gen, home, extraFiles, … })`. `'removed'` → log "account <key> was removed: this session's copy was dropped" and return without writing.
- `registered === undefined` (config unreadable) is not "gone": the usual checks decide, as today.

Claude, `claude-code.ts` `sessionHooks` / `linkCredentials`:
- Named accounts get a guard too (today only main does): `guard = () => !registered || gen changed ? (rmCopy(), 'all') : identityCheck()` (4.5). Here `rmCopy` is `removeHomeCopiesLocked('claude', configDir)`.
- Extend `harvestAgentCredentials`'s `guard` return to `boolean | 'login' | 'all'`. `true` and `'login'` keep GWP-842's meaning: the model login stays, plugin sign-ins still go. `'all'` means write nothing (neither login nor `mcpOAuth`). Read `copy` again under the lock after the guard (it is read before the lock today), so a copy the guard removed is not used.
- Named accounts lock with `{ createDir: false }`. If the folder is gone the guard returns `'all'` and `writeCredentialsAtomic` never runs, so the folder is never recreated. Prepare for a named account checks `registered` under the same lock and removes the copy instead of writing.

### 4.5 Claude account check in harvest

In `claude-auth.ts` (only SHA-256 digests are kept, in memory, never logged):

```ts
export interface LoginOrigin { refresh: string; account?: string } // sha256(claudeAiOauth.refreshToken) or ''; `${accountUuid}|${organizationUuid ?? ''}`
export function loginOrigin(doc: CredentialsDoc | null, profileFile: string | undefined): LoginOrigin;
export type SameAccount = 'same' | 'different' | 'unknown';
export function sameClaudeAccount(origin: LoginOrigin | undefined, current: LoginOrigin, canonical: string): SameAccount;
```

- `CredentialPaths` gets `profile?: string`: main `<home>/.claude.json`, config-dir account `<configDir>/.claude.json` (`ClaudeAccount.profileFile()`).
- Prepare: change `onCopied?: () => void` to `onCopied?: (doc: CredentialsDoc) => void` (the doc it just wrote, after any refresh). The caller computes `origin = loginOrigin(doc, paths.profile)` there and keeps it for the harvest. The return type of `prepareAgentCredentials` stays `'copied' | 'missing'`. Call `onCopied` for named accounts too (today only main).
- Lineage: module-level `Map<canonical, Map<refreshHash, rootHash>>`, at most 64 entries per canonical. When harvest writes a login, it records `root(new) = root(origin.refresh)`.
- Decision inside the lock (in the guard, after the main/named checks), against `current = loginOrigin(readCredentials(canonical), profile)`:
  1. Both refresh hashes are non-empty and `root(current) === root(origin)`: **same**.
  2. Otherwise both `account` values known: **same** if equal, **different** if not.
  3. Otherwise, or with no origin: **unknown**.
- **same**: the guard returns `false`, and today's `expiresAt` compare decides (AC8). **different** / **unknown**: the guard returns `'all'`, so nothing is written and the person's sign-in stays (AC6/AC7). One warn line with the account key only.
- No regression for single-account users: an agent refresh lands on a canonical that is still in its lineage (case 1). When the person's own `claude` refreshed meanwhile, `oauthAccount` normally decides (case 2). Only a canonical changed outside the lineage **and** missing `oauthAccount` is kept, and that is the person's newer, valid login.
- "Make main" swap exchanges credentials and `oauthAccount`, so a session running across it gets **different**.

### 4.6 One folder for Codex and Gemini

- Add `LoginAccountRegistry.mainFolder(): string` (`resolve(this.deps.mainFolder())`, read fresh).
- `CodexAdapter.loginFile()` main branch (`codex.ts:1082`) and `GeminiAdapter.loginDir()` main branch (`gemini.ts:1277`): `this.host.accounts?.mainFolder() ?? codexMainFolder(this.cfg, …)`. The fallback is only for adapters built without a registry (tests). No folder kept in a field. GWP-842's `dropCopiesIfSignedOut` and harvest guards then follow automatically.
- Same for `codex.ts:2362` (`runHarnessIn`) and `headlessEnv` (`integrations/headless.ts`) when a registry is available.
- With 4.2 the locks follow the folder: prepare, harvest, check (`loginState`, `accountGate`, `syncAccounts`) and sign-out use the same folder and the same `def.lockFiles(folder)`.

### 4.7 Startup sweep

In `Runner.start`, directly after `runner.ts:2798-2800` (GWP-842's `dropCopies`), before the review and tmp sweeps:
```ts
sweepUnregisteredCopies('codex', this.paths.agents, (k) => this.codexAccounts.registered(k), (m) => this.log.info(m));
sweepUnregisteredCopies('gemini', this.paths.agents, (k) => this.geminiAccounts.registered(k), …);
if (!realClaudeBlocked()) sweepUnregisteredCopies('claude', this.paths.agents, (k) => this.claudeAccounts.registered(k), …);
```
Never throws (catch, log without a path).

### 4.8 Files to change

| File | Change |
|---|---|
| `adapters/login-copies.ts` | `accountHomeName`, `agentCopies` (generalised `agentMainCopies`), `removeAccountCopiesLocked`, `sweepUnregisteredCopies`, generation keyed by (rt, account) + `noteAccountRemoved`, `harvestBlocked` named branch |
| `adapters/login-lock.ts` | `withLoginLock(rt, locks, fn)` with the in-process chains moved here |
| `adapters/claude-auth.ts` | `withLock` `createDir` option; `LoginOrigin`, `loginOrigin`, `sameClaudeAccount`, lineage; `CredentialPaths.profile`; `onCopied(doc)`; guard returns `boolean \| 'login' \| 'all'`; copy re-read under the lock |
| `adapters/claude-accounts.ts` | `ClaudeAccount.profileFile()`, `lockFile()`, `credentialPaths` fills `profile`; `ClaudeAccountRegistry.registered()` |
| `adapters/claude-code.ts` | guard and origin for named accounts too; identity check in the guard |
| `adapters/login-accounts.ts` | `registered()`, `mainFolder()`; optional shared `removeLoginAccount` |
| `adapters/codex.ts`, `adapters/gemini.ts` | main folder from the registry; `locked` via `withLoginLock` + `def.lockFiles`; named prepare/harvest re-check; harvest locks the folder bound at prepare; drop the local `withAuthLock` |
| `integrations/login-runtimes.ts` | `remove` under the lock with copy removal; `signOutMain` via the same helper |
| `integrations/claude-code.ts` | `remove` under the account lock with copy removal |
| `cli.ts` | `accountsRemove` removes copies under the lock; message |
| `runner.ts` | startup sweep for named accounts after `dropCopies` |

## 5. Risks

- R1: file locks are best effort (bounded wait, then they run anyway). Harvest and prepare re-check under the lock and delete instead of write. A timeout can at worst leave a copy for the sweep, never write into another account.
- R2: TOCTOU between `plainDir` and `unlinkCopy` if an agent can swap its own per-account folder for a link. `unlink` never follows a link, so the worst case is unlinking a file inside the agent folder. The builder confirms in the box write scope that agents cannot write `agents/<id>/` itself, and says so in the handoff.
- R3: Gemini `locked()` now takes two lock folders. All callers take them in the same order (`def.lockFiles`), so there is no deadlock. An older runner taking one of them is still excluded.
- R4: the `guard` return type widens. `true` keeps its meaning, so GWP-842's tests stay valid.
- R5: the lineage map is in memory only. After a restart the first harvest decides by `oauthAccount`, otherwise "unknown" (no write). Safe.
- R6 (owner note faac32ca, on the card thread): a removed Claude config-dir account keeps its folder, and `setOwnerSignInDirs` (`runner.ts:1333`) builds the hidden/secret list from registered accounts only. After removal that folder may no longer be hidden from agents (macOS GWP-628, Linux deny lists, Codex/Gemini roots likewise). The builder checks this. If confirmed and it fits, keep every former account folder in the list (persisted, since it must survive a restart) with a test. Otherwise report it as a follow-up.

## 6. Acceptance criteria → design → tests

All in `apps/runner/test`, temporary folders, a fake home and `<dataDir>/agents` with three agents.

| AC | Design | Test |
|---|---|---|
| 1 removal, every agent, one operation, same locks | 4.1, 4.3 | `login-copies.test.ts` "removes named copies in every agent" per runtime; `provider-login-integrations.test.ts` and the Claude integration remove test call `remove()` and check three agents. Lock: hold `withLoginLock` / `withLock` in the test, start removal, assert nothing deleted until release |
| 2 nothing else touched | 4.1 | two named accounts per runtime, main copies, `~/.codex`, `~/.gemini`, `~/.claude`, a custom `loginDir`/`configDir` (also one pointed into an agent folder: `protect`), a provider key file; hashes of every other file before and after |
| 3 links / outside paths | 4.1 | `codex-acct-K` and `gemini-acct-K/.gemini` and `claude-acct-K` as links to an outside folder: outside untouched, link left; `auth.json` as a link to an outside file: outside file untouched; keys `../x`, `main`, `A` refused |
| 4 startup sweep | 4.7 | `sweepUnregisteredCopies` unit test plus `runner-login-copies.test.ts` (GWP-842's Runner test): unregistered key gone, registered and main kept, unreadable config = nothing deleted |
| 5 busy agent | 4.4 | Codex and Gemini adapter tests: prepare on K, remove K, fake CLI rewrites the copy, harvest: copy gone, nothing written, `~/.codex-gw-K` not recreated, lock taken on the bound folder. Claude: same through `harvestAgentCredentials` with guard `'all'`, folder not recreated, `mcpOAuth` not written |
| 6 Claude different account | 4.5 | origin X, canonical replaced by Y (new refresh, profile Y), copy with later `expiresAt`: canonical byte-identical; same for a named canonical |
| 7 unknown | 4.5 | no `oauthAccount` on either side and canonical changed outside the lineage: no write; no origin: no write |
| 8 same-account refresh | 4.5 | unchanged canonical + newer copy: written (existing test kept); two agents in one lineage; person's CLI refreshed with the same uuid: written |
| 9 one folder and lock | 4.2, 4.6 | start with `loginDir` A, change config to B: prepare, harvest, `accountGate`, sign-out use B and `def.lockFiles(B)`; Gemini lock set identical whichever login file exists |
| 10 reuse | 4.1 | review: no second path-check or removal implementation |
| 11 typecheck and unit suite | — | runner typecheck, then the runner unit suite (exclude `*-real.test.ts`) |

Keep green: `claude-auth.test.ts`, `claude-accounts.test.ts`, `claude-account-provision.test.ts`, `codex-adapter.test.ts`, `codex-hardening.test.ts`, `gemini-adapter.test.ts`, `login-lock.test.ts`, `login-copies.test.ts`, `runner-login-copies.test.ts`, `provider-login-integrations.test.ts`, `cli.test.ts`. No E2E spec changes.
