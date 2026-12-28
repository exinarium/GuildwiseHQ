# Signing the main sign-in out also removes the agents' private copies (Codex, Gemini, Claude)

Base commit: `37be6fda4` (development). Scope: `apps/runner` only. No change to `apps/web`: the sign-out result text stays the same.

## 1. Question

When the main Codex (ChatGPT) or Gemini sign-in is signed out, from the page (`LoginRuntimeIntegration.signOutMain`) or from a terminal, every agent keeps its private copy of that sign-in (Codex `agents/<id>/codex/auth.json`, Gemini `agents/<id>/gemini/.gemini/{oauth_creds,gemini-credentials}.json`). A refresh token stays on disk after the person disconnected the account. Questions:

- How do we remove those copies at once, safely, and under the existing locks?
- How do we stop a busy agent from writing the old sign-in back?
- How do we clean up at startup?
- Does Claude have the same gap?

## 2. Findings

### 2.1 Where the copies live

All agent folders are `paths.agentDir(id) = <root>/agents/<id>`. This includes shift agents, PR-review agents (`pr-review-*`) and benchmark agents. Per agent:

| Runtime | Main-account copy (in scope) | Named-account copy (out of scope) |
|---|---|---|
| Codex | `<agent>/codex/auth.json`, plus a regular file `<agent>/codex/aom-sessions/<key>/auth.json` when Codex replaced the session's link by a rename (GWP-77) | `<agent>/codex-acct-<key>/auth.json` |
| Gemini | `<agent>/gemini/.gemini/oauth_creds.json`, `gemini-credentials.json` | `<agent>/gemini-acct-<key>/.gemini/...` |
| Claude | `<agent>/claude/.credentials.json` | `<agent>/claude-acct-<key>/.credentials.json` |

(`codexHomeOf`, `geminiHomeOf`, `accountConfigDirName`.)

### 2.2 Today's behaviour

- **Page sign-out** (`login-runtimes.ts:255` `signOutMain`): it removes only `def.signInFiles(main folder)` inside `withLocks(def.lockFiles(main folder))`, then calls `markNone`. Agent copies are not touched.
- **Codex gate**: `assertCanRun` → `loginState` returns `expired` when the main `auth.json` is missing, and it throws *before* `prepareLogin` (`codex.ts:1666`, `2363`). So the cleanup in `prepareLogin` for a missing main (`codex.ts:1694`) is never reached for that agent, and other agents are never touched.
- **Codex harvest** (`codex.ts:1723`): it copies the session's own `auth.json` into the agent's shared copy *before* the "main exists" check (`1728-1739`). So a session that was busy during the sign-out writes its refreshed login back into the private copy. It cannot write to the main (`1742`), but if the person signs in again before the session ends, write-back to the main is allowed when `codexLoginProblem` passes (same account).
- **Gemini gate**: `assertCanRun` → `authSelection` gives `none` (throws) or `key` (an org key). In both cases `prepareLogin` is skipped (`gemini.ts:1996`), so the copy stays. A key session "leaves the login copy alone" on purpose.
- **Gemini harvest** (`gemini.ts:1817`): it never writes to the main when the main is missing. But the CLI itself writes refreshed tokens straight into the private `.gemini` folder, so the copy survives, and nothing removes it.
- **Locks**:
  - Codex `locked()` = in-process `withAuthLock` (module chain in codex.ts) + `withFileLock(<main>/auth.json.aom-lock)`.
  - Gemini `locked()` = its own `withAuthLock` + `withFileLock(<main>/<existing login file or gemini-credentials.json>.aom-lock)`.
  - `signOutMain` takes only the file locks, `def.lockFiles(main)`. For Gemini these are both names, `gemini-credentials` then `oauth_creds`, a superset of whichever one the adapter takes.
  - A holder of a file lock never waits for another lock while holding one, so file locks alone give mutual exclusion with no ordering risk. `withFileLock` uses mkdir, which also excludes callers in the same process.
- **Registry poll** (`LoginAccountRegistry.poll`, runner minute tick `runner.ts:2830`): it notices the main login file changing and calls `markNone`. The registry has `onChange` listeners; nobody uses them for cleanup today.
- **Redaction**: `registerSecret` / `unregisterSecret` exist in `secrets/redact.ts`.

### 2.3 Claude: same gap, yes (terminal sign-out only)

Claude has no page sign-out (only Codex and Gemini register `signOutMain`), so requirement 1 does not apply. The other gaps are real:

- `ClaudeCodeAdapter.linkCredentials` (`claude-code.ts:3764`) removes **only this agent's** copy when `~/.claude/.credentials.json` is missing. Other agents keep `claude/.credentials.json`, with `claudeAiOauth` access and refresh tokens, until their next session. `prepareAgentCredentials` itself returns `'missing'` without touching the copy.
- `harvestAgentCredentials` (`claude-auth.ts:245`) returns early when the canonical file is missing, and the copy stays. **It is worse when the logout keeps the file** (only `claudeAiOauth` removed, `mcpOAuth` kept): `loginExpiresAt(canon)` is 0, so `copy.claudeAiOauth && loginExpiresAt(copy) > 0` is true and **the old login is written back into `~/.claude/.credentials.json`**, signing the person in again. Harvest also has no account-identity check, so a sign-out followed by a sign-in to another account while a session runs can be overwritten by the old account's refreshed token.
- Main sign-out detection exists: `claudeAccounts.refreshMainPresence()` runs in the minute tick (`runner.ts:3543`).
- Lock: `<root>/claude-credentials.lock` (`withLock` in claude-auth.ts), used by prepare, harvest and checkLogin.

**Decision: Claude's main shared-login account (`usesSharedLogin()`) is included in this card for requirements 2-6.** Token / API-key Claude accounts, named config-dir accounts and the person's `~/.claude` are not touched.

## 3. Options

| | Option | Pros | Cons |
|---|---|---|---|
| A | Each adapter cleans only its own home at its next start (extend today's `prepareLogin` rule) | small | the gate never reaches it; idle agents keep tokens forever; fails AC1-3 |
| B | Kill running sessions on sign-out | strongest | out of scope, loses work, no AC asks for it |
| **C** | **One shared "remove runner-made copies" step per runtime (lock-free inner + locked outer), a sign-out generation for busy sessions, triggers: page sign-out, poll listener, start gate, harvest, startup** | covers every AC, reuses the existing locks, idempotent | about 350-450 changed lines with tests |

**Recommendation: C.**

## 4. Design

### 4.1 New module `apps/runner/src/adapters/login-copies.ts`

This module never reads or logs a token value, and never prints a path in a user-facing error.

```ts
export type CopyRuntime = 'codex' | 'gemini' | 'claude';

/** Main signed out, judged from files only. Unknown (unreadable / half-written) is NOT signed out. */
export function mainSignedOut(runtime: CopyRuntime, mainFile: string /* codex auth.json | gemini .gemini dir | claude .credentials.json */): boolean
//  codex : auth.json absent, or parsed JSON with no tokens.access_token and no OPENAI_API_KEY (a parse error → false)
//  gemini: neither oauth_creds.json nor gemini-credentials.json present with size > 2
//  claude: file absent, or parsed JSON without claudeAiOauth (a parse error → false)

/** The main-account copy files of every agent (lstat only, never following a link). */
export function agentMainCopies(runtime: CopyRuntime, agentsRoot: string): string[]

/** LOCK-FREE: caller holds the runtime's locks. Bumps the generation on a signed-in→signed-out transition, removes copies. */
export function removeMainCopiesLocked(runtime: CopyRuntime, agentsRoot: string, opts: { protect: string[] }): number

/** Takes the locks itself, re-checks mainSignedOut under them, then removeMainCopiesLocked. Never throws. */
export async function dropSignedOutCopies(runtime: CopyRuntime, o: {
  mainFile: string; locks: string[] /* def.lockFiles(main) | [claude-credentials.lock] */;
  agentsRoot: string; protect: string[]; log?: (m: string) => void;
}): Promise<number>

// generation (in memory, per runtime, main account only)
export function signOutGeneration(runtime: CopyRuntime): number
export function noteMainSignedIn(runtime: CopyRuntime): void   // prepare saw a main login
export function noteMainSignedOut(runtime: CopyRuntime): void  // bump only when the last seen state was "in"; page sign-out bumps always
export function copyGeneration(home: string): number | undefined   // the generation the copy in this home was written in
export function setCopyGeneration(home: string, gen: number): void
```

- **Locks.** Move `withLocks` from `login-runtimes.ts` into `login-lock.ts` as `withFileLocks(locks, fn)` and import it in both places. For Claude, `dropSignedOutCopies` uses claude-auth's `withLock(lockFile)` and not `withFileLock`: the two lock types differ, so it must take the same one prepare and harvest take. Do not add `withAuthLock` to the sweep. It is an in-process chain taken *before* the file lock in the adapters, and taking it after a file lock would invert the order. The file lock alone excludes prepare and harvest.
- **Path safety** (`removeRunnerCopy(file)`):
  - `realAgents = realpathSync(agentsRoot)`, computed once (this makes macOS `/var` → `/private/var` work).
  - For each agent entry: `lstat` must be a real directory (not a link). The expected parent dir is `join(realAgents, id, 'codex' | 'gemini/.gemini' | 'claude')`, or `codex/aom-sessions/<key>`, and `realpathSync(parent) === parent` must hold, so no linked component anywhere.
  - Skip when the parent equals any `protect` folder. That list is the resolved folders of every login account (main and named) of all three registries, so a `loginDir` pointed into an agent folder is never touched.
  - The file must be a regular file or a symlink. Unlink it, which removes a link itself and never its target. A directory is never removed. A missing file is not an error (ENOENT ignored), so the step is idempotent.
  - Codex session own dirs: remove `aom-sessions/*/auth.json` only when it is a regular file. A link there points at the shared copy, which is already removed.
- **Claude copy handling.** When the canonical file is absent, unlink the copy. When the canonical exists without `claudeAiOauth`, rewrite the copy without `claudeAiOauth` (atomic, 0600), or unlink it if nothing is left. Plugin `mcpOAuth` entries in a copy are not the main sign-in. This also makes the macOS keychain case a no-op: there the copy never has `claudeAiOauth`.
- **Redaction.** Do **not** call `unregisterSecret`. The tokens may still sit in a running session's memory and output, in transcripts or logs, and they may still be valid. Requirement 8 allows removal only when safe; it is not safe, so redaction stays as is.

### 4.2 Triggers

1. **Page sign-out** (`login-runtimes.ts` `signOutMain`). Inside the existing `withLocks(this.def.lockFiles(a.folder), …)` callback, after the `rmSync` of the main files:
   `noteMainSignedOut(runtime)` (always bumps), then `removeMainCopiesLocked(runtime, this.env.paths.agents, { protect })`.
   - An fs error keeps the current generic text ("The sign-in could not be removed on this computer."), never the path.
   - Log the count only: `codex main account: signed out from the page, N agent copies removed`.
   - `protect` comes from the handle registry (`h.registry.list().map(a => a.folder)`) plus the Claude account folders when reachable. Add an optional `protectedLoginDirs?: () => string[]` to `AdapterEnv` that is fed by the runner, the same list that feeds `setOwnerSignInDirs` (`runner.ts:1300`).
2. **Terminal sign-out, runner tick.** In `runner.ts` after the registries are built:
   ```ts
   this.codexAccounts.onChange((a) => { if (a.main && a.auth.state === 'none') void this.dropCopies('codex'); });
   this.geminiAccounts.onChange((a) => { if (a.main && a.auth.state === 'none') void this.dropCopies('gemini'); });
   ```
   - Claude: after `refreshMainPresence()` in `probeAccountLogins`, when main `usesSharedLogin()` and `mainSignedOut('claude', canonical)`, call `dropCopies('claude')`.
   - `dropCopies` calls `dropSignedOutCopies`, with the main file from the registry's main folder (`codexAccounts.main.folder`, `geminiAccounts.main.folder`, `~/.claude/.credentials.json`) and the locks from `def.lockFiles(folder)` or `join(paths.root,'claude-credentials.lock')`.
3. **Start gate** (before any agent can run with a copy):
   - Codex: in `assertCanRun(account)` for the main account, when `mainSignedOut('codex', loginFile())`, first `await dropSignedOutCopies(...)`, then throw as today.
   - Gemini: at the start of the run path (`gemini.ts:~1945`, before `assertCanRun` throws and also when `sel.via === 'key'`), the same for the main account.
   - Claude: in `linkCredentials` for main shared login, when signed out, call `dropSignedOutCopies('claude')` instead of only `rmSync(dest)`.
   - When main is present, the cost is one `stat` or `readFile`, with no lock.
4. **Harvest** (busy agent, requirement 4). See 4.3.
5. **Startup** (requirement 5). In `Runner.start()`, right after the orphan sessions are killed (`sweepThenScan` / `killOrphanSessions`, `runner.ts:~2733`), and in office mode too:
   - Run `dropSignedOutCopies` for codex, gemini and claude (Claude only when main `usesSharedLogin()`).
   - Each one re-checks `mainSignedOut` under the lock. With a main sign-in present it removes nothing.
   - Log the count, or a warning without the path on error.

### 4.3 Generation: no write-back after sign-out (requirements 4 and 6)

- **prepare** (Codex `prepareLogin`, Gemini `prepareLogin`, Claude `prepareAgentCredentials` via `linkCredentials`), main account, under the lock it already holds:
  - Main present: call `noteMainSignedIn(rt)`. If `copyGeneration(home) !== signOutGeneration(rt)` and the value is defined, **overwrite the copy unconditionally**; that is, skip the "keep a copy this agent already refreshed" rule (`codex.ts:1701`, `gemini.ts:1795`). Undefined means the first prepare after a restart, and the existing rule stays. Then call `setCopyGeneration(home, gen)`.
  - Main absent: call `noteMainSignedOut(rt)` and `removeMainCopiesLocked(rt, …)` (this replaces today's single-home `rmSync`).
  - **Return the generation** the session started in. Codex `prepareLogin(): Promise<number>`, the same for Gemini; Claude captures `signOutGeneration('claude')` before `linkCredentials`.
- **Thread it to harvest.**
  - Gemini: a local `const gen` in `runPrepared` (`gemini.ts:1996`), passed to `harvestLogin(ghome, account, gen)` at `2207`.
  - Codex: pass it with `own` into `spawnRaw` / `onExit` (for example a `loginGen?: number` next to `own`, or a `Map<own.dir, number>` in the adapter that `prepareLogin(codexHome, account, own)` fills and `harvestLogin` reads and deletes). Both call sites, `2168` (harness) and `2366` / `2439`, must pass it.
  - Claude: `sessionHooks(configDir, parser, account, harvest, gen)` → `harvestAgentCredentials(paths, { gen, … })`.
- **harvest**, main account, under the lock, **first thing, before any copy**:
  ```ts
  const now = signOutGeneration(rt);
  if (mainSignedOut(rt, mainFile)) { noteMainSignedOut(rt); removeMainCopiesLocked(rt, …); return; }      // terminal sign-out not yet seen
  if (gen !== undefined && gen !== now) {                // signed out (and maybe in again) while this session ran
    if (copyGeneration(home) === gen) unlink this home's copy (+ Codex own-dir regular file);  // a newer prepare's copy stays
    warn('a session that ran across a sign-out did not hand its login back');                 // no path, no value
    return;                                              // nothing goes to the main, nothing to the private copy
  }
  // …existing logic unchanged
  ```
  - Codex specifically: move `const src = this.loginFile(account); if (!existsSync(src)) return;` **above** the own→private copy (`codex.ts:1728`) for all accounts. A named account whose login is gone then no longer gets its private copy rewritten. Its copy is not removed: named accounts are out of scope.
  - Claude `harvestAgentCredentials`: never write `claudeAiOauth` when the canonical has none, by changing the condition to `canon.claudeAiOauth && copy.claudeAiOauth && …`. After a generation change, skip the `claudeAiOauth` write-back. The `mcpOAuth` merge continues only while the canonical file exists, because plugin sign-ins were not signed out. The copy is then removed or stripped as in 4.1.
- **Re-sign-in** (requirement 6): no persisted marker. A new main login makes `mainSignedOut` false. The gate passes, and `prepareLogin` writes a fresh copy (the old one is gone, or its generation is stale and it is overwritten). Nothing blocks.

### 4.4 Must not change

- `login-accounts.ts` `swapMainLoginAccount`, named-account folders, `remove(instance)` for named accounts.
- The provider key store / API keys.
- The person's `~/.codex`, `~/.gemini` and `~/.claude`. The sweep only ever unlinks under `<root>/agents`, and only main-account file names. GWP-821's `not_owned` refusal and its texts.

## 5. Risks

- **False "signed out" while the CLI rewrites the main file.** This would drop copies and refuse a harvest, and for Codex, whose refresh tokens rotate, it could lose a rotated token. Mitigation: an unreadable or half-written file is *unknown*, not signed out, and it is re-checked under the lock.
- **Sign-out and sign-in again within one tick while a session runs** (terminal only, `codex logout && codex login`). The runner never sees "absent", so the generation does not change. The existing checks remain: `codexLoginProblem` (same account), `geminiLoginProblem` and `lastRefresh` ordering. Residual risk, documented. Claude harvest has no account check at all; filed as a follow-up below.
- **A copy can still be on disk while its session runs.** A running Gemini or Codex CLI may write refreshed tokens into its home after the sweep. These are removed when that session ends (harvest) or at the next tick or startup. Killing sessions is out of scope.
- **Lock path drift (pre-existing).** Adapters keep the `cfg` snapshot from startup (`registry.ts:56`), while the registry reads fresh config. If `loginDir` moves at runtime (Codex `mainLoginFolder`), the adapter lock file and the `signOutMain` lock file can differ. Not made worse here. The builder should use the adapter's own `loginFile()` for gate and harvest checks, and the registry folder in `signOutMain` and the tick, as today. Follow-up suggested.
- **Gemini lock-name switch.** The adapter locks `<existing file>.aom-lock`. `signOutMain` and `dropSignedOutCopies` take both names (`def.lockFiles`), a superset, so there is no deadlock.

## 6. Acceptance criteria → design → tests

Test files: `apps/runner/test/login-copies.test.ts` (new) and extensions of `provider-login-integrations.test.ts`, `codex-adapter.test.ts`, `gemini-adapter.test.ts`, `claude-auth.test.ts`, plus a runner-start test next to the existing start-up sweep tests. Use temp roots and fake files only, and never real CLIs.

| AC | Design | Tests (Codex and Gemini each; Claude where marked) |
|---|---|---|
| Page sign-out removes every Codex copy under the locks | 4.2-1 | main plus two agents' `codex/auth.json` plus one `aom-sessions/x/auth.json` regular file; `remove('')`; all gone; a `prepareLogin` started during the sign-out waits (hold the lock dir, assert order) |
| Page sign-out removes Gemini copies | 4.2-1 | same with `oauth_creds.json` / `gemini-credentials.json` |
| Terminal sign-out → removed at next check, before any start | 4.2-2, 4.2-3 | delete the main file; (a) `registry.poll()` → listener → copies gone; (b) start a session → gate throws not-signed-in **and** copies gone. **Claude**: delete or strip `claudeAiOauth`; tick and `linkCredentials` |
| The person's folders, named accounts and keys are byte-identical | 4.1 path safety, 4.4 | seed `~/.codex`, `~/.gemini`, `~/.claude`, `codex-acct-k`, `gemini-acct-k`, `claude-acct-k`, a named login folder, the provider key store; hash before and after each trigger; **Claude** included |
| Busy agent never writes back | 4.3 | prepare (gen g), sign out, Codex session own `auth.json` with a newer `last_refresh`, harvest → main not re-created, private copy absent; the same with re-sign-in in between → new main unchanged and the newer prepare's copy kept. Gemini: a CLI-written refreshed copy → removed, main untouched. **Claude**: canonical kept without `claudeAiOauth` → not re-signed-in (regression test for today's write-back) |
| Startup sweep only without a main | 4.2-5 | leftovers and no main → removed; leftovers and main present → nothing removed; **Claude** too |
| Re-sign-in works at once | 4.3 | after sign-out, write a new main; start → `prepareLogin` writes a copy equal to the new main, no throw; an old copy with a stale generation is overwritten |
| Claude decision stated | 2.3 | n/a (this report) |
| Path safety (test plan 7) | 4.1 | an agent `codex` dir that is a symlink to an outside dir with `auth.json` → the outside file is untouched; an `auth.json` symlink → only the link removed; an agent folder that is a symlink → skipped |
| No regression | 4.4 | existing GWP-821 tests (`not_owned`, a linked sign-in file refused), named-account `remove(k)`, api_key mode (`prepareLogin` still removes dest), the existing harvest tests all pass |

Idempotency: run each trigger twice with copies already gone, and expect no throw and 0 removed.

## 7. Follow-ups (outside this card)

- Removing a **named** account (`remove(instance)`) leaves `codex-acct-<key>` / `gemini-acct-<key>` / `claude-acct-<key>` agent copies behind. This is the same class of gap, but the card excludes named accounts.
- Claude `harvestAgentCredentials` has no account-identity check (compare `codexLoginProblem`).
- Codex and Gemini adapters keep a startup `cfg` snapshot of `loginDir`, which can drift from the registry.
