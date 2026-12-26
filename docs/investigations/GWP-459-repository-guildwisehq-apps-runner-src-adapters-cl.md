# Main Claude account stays paused after a new login (design)

## Question

When the runner's main Claude account is usage-limited and the owner signs `~/.claude` in to another Claude account
(`claude`, `/login` as the runner user), the runner keeps main paused until the old reset time. How should the runner
notice the new login and clear (or replace) the limit, without ever clearing a limit on its own?

## Findings

- `ClaudeAccount.credentialFile()` (`apps/runner/src/adapters/claude-accounts.ts:165`) returns `undefined` for main, so:
  - the constructor (`:161`) and `swapStates()` (`:477-478`) set main's `watchedMtime` to 0;
  - `ClaudeAccountRegistry.poll()` (`:517`) skips main entirely.
- `poll()` only reports an extra account when its file changed while its login is `none`/`expired`; a change while the
  account is usage-limited triggers nothing, for extras too. So there is no existing "probe usage on change" path to
  reuse; extras keep their behaviour (no change to them is in scope).
- `canonicalFile()` for main is `~/.claude/.credentials.json`: the file `/login` writes for a machine (`authMode:
  'default'`) main. With a token or API key main (`secrets/claude.json` or `config.json`) the file is irrelevant.
- The runner's minute timer (`runner.ts:2385`) runs `probeAccountLogins()` (calls `claudeAccounts.poll()`), `probeAuth()`
  and `probeUsage()`. `probeUsage()` (`runner.ts:2905`) only probes once `limitedUntil` has passed. That gate lives in the
  runner only.
- `ClaudeCodeAdapter.probeUsage(accountKey)` (`claude-code.ts:3056`) has no reset-time gate: it probes whenever the
  account is `limited`, uses `host.usageProbe` for main (test seam), and calls `markOk()` on `ok`, `markLimited(until)`
  on `limited`, nothing on `unknown`. It does not catch a throwing probe (`probeClaudeUsage` itself never throws; a
  test stub can).
- `markOk()`/`markLimited()` emit; the registry listener (`claude-accounts.ts:415`) calls `persist()` (main drops out of
  `claude-accounts-state.json` when ok; gets the new `limitedUntil` when limited) and the runner's listener
  (`runner.ts:1217`) logs and calls `reportRuntimes()`. The server and the web table already show what the runner
  reports (`ClaudeAccountInfo.usage/limitedUntil`). **No server, shared-type or web change is needed.**
- `swapClaudeMain()` (`claude-main-swap.ts:129-132`) renames the new files into place and calls `swapStates()`
  synchronously, with no `await` in between, so no poll can run between the rename and the re-baseline.
  `recoverClaudeMainSwap()` runs before the registry is built (`runner.ts:1102`), so the startup baseline is taken after
  any recovered rename.
- The main usage probe runs `claude -p` with the real `HOME`, so it may itself refresh the OAuth token and rewrite
  `~/.claude/.credentials.json`. Agent sessions on main also write refreshed tokens back to that file. An mtime watch
  therefore also fires on token refreshes, not only on `/login`.
- Constructing a `ClaudeAccount` must not call `credential()` for main: in `ClaudeCodeAdapter` the registry is built in
  the constructor with `mainCredential: () => this.live`. (It is safe today because `host` is a parameter property, but
  the baseline does not need it, so keep the constructor free of it.)

## Options

| Option | Summary | Verdict |
| --- | --- | --- |
| A. Make `credentialFile()` return the canonical file for main | Main enters the existing `poll()` loop | Rejected: changes `poll()` semantics for main (login probes, presence), `swapStates` and every caller; the card forbids it without auditing all callers |
| B. Separate main watch: `watchedFile()` for the baseline + `pollMainUsage()` in the registry, probe from the runner | Main's baseline taken from `canonicalFile()`; a new method reports "main changed while limited" once per change; the runner probes through the adapter | **Recommended**: small, keeps `credentialFile()` and `poll()` untouched, reuses the adapter's probe and the existing persist/report path |
| C. Fingerprint the account identity (`~/.claude.json` `oauthAccount`) instead of mtime | Probe only when the signed-in account changes | Rejected for now: a re-login to the *same* account after a plan upgrade would not be seen, and reading another file adds parsing; mtime is enough and the extra probe on a token refresh is cheap |

## Recommendation and design

### 1. `apps/runner/src/adapters/claude-accounts.ts`

**`ClaudeAccount.watchedFile()`** (new; `credentialFile()` unchanged):

```ts
/** The file whose mtime the registry watches: the credentials file, or for main the machine login's canonical file. */
watchedFile(): string | undefined {
  return this.main ? this.canonicalFile() : this.credentialFile();
}
```

- Constructor: `this.watchedMtime = mtimeOf(this.watchedFile());` (for extras identical to today; for main the baseline
  is now the real file's mtime, so a restart alone is never a change).
- `swapStates()`: `a.watchedMtime = mtimeOf(a.watchedFile()); b.watchedMtime = mtimeOf(b.watchedFile());` so the
  runner's own "Make main" swap re-baselines main and is never treated as an owner login.
- `poll()`: unchanged (it keeps using `credentialFile()`, so main stays out of the login loop; requirement 6).

**`ClaudeAccountRegistry.pollMainUsage(): boolean`** (new), called in the same tick as `poll()`:

```ts
/**
 * Checked in the runner's tick next to poll(): the main machine login's credentials file changed (the owner signed main in
 * again, maybe to another Claude account) while main is usage-limited. True once per change: the caller probes usage at
 * once instead of waiting for the reset time. Compares mtimes only; never reads the file.
 */
pollMainUsage(): boolean {
  const a = this.main;
  const m = mtimeOf(a.watchedFile());
  if (m === a.watchedMtime) return false;
  a.watchedMtime = m;           // baseline first: one probe per change, even if the probe is slow or fails
  if (m === 0) return false;    // file gone: nothing to probe; its return is a change
  let shared = false;
  try { shared = a.usesSharedLogin(); } catch { /* unreadable config: treat as no machine login */ }
  return shared && a.usage.state === 'limited';
}
```

**`ClaudeAccountRegistry.rebaselineMain(): void`** (new, one line): `this.main.watchedMtime = mtimeOf(this.main.watchedFile());`
Used after the change-triggered probe, because that probe may refresh the token and rewrite the file itself; without
it the next tick would probe again.

State file: nothing new is stored. `markOk()`/`markLimited()` already persist through the registry listener, so the
`claude-accounts-state.json` format stays exactly as it is (`{ <key>: { limitedUntil?, login? } }`).

### 2. `apps/runner/src/runner.ts`, `probeAccountLogins()` (`:2874`)

After the existing loop over `this.claudeAccounts.poll()`:

```ts
if (this.claudeAccounts.pollMainUsage() && !this.mainRecheck) {
  this.mainRecheck = true;
  const before = this.claudeAccounts.main.usage.limitedUntil;
  this.lastUsageProbe.set(MAIN_ACCOUNT, Date.now());
  let r: 'ok' | 'limited' | 'unknown' = 'unknown';
  try {
    r = await a.probeUsage(MAIN_ACCOUNT);   // the adapter has no reset-time gate; it marks ok / limited
  } catch (err) {
    this.log.warn(`the Claude usage check after a new sign-in failed: ${String(err)}`);   // no token, no path content
  } finally {
    this.claudeAccounts.rebaselineMain();
    this.mainRecheck = false;
  }
  if (r === 'unknown') this.log.warn('the Claude login changed but its usage could not be checked: the pause until <before> stays; it is checked again at the next sign-in or at the reset time');
  else this.log.info(`the Claude login changed: usage checked (${r})`);
}
```

- `mainRecheck` is a private boolean field (in-flight guard: the minute timer fires `void probeAccountLogins()` and a
  probe can take up to 120 s).
- Never `markOk()` here: only `ClaudeCodeAdapter.probeUsage()` clears, and only on an `ok` probe (requirement 5).
- `ok` → `markOk()` → state file entry for main removed, listener logs "works again" and `reportRuntimes()` →
  the server sees the runtime available and the next scheduling tick dispatches.
- `limited` → `markLimited(newUntil)` → stored and reported reset time is the new login's.
- `unknown`/throw → nothing changes; the existing gate in `probeUsage()` still re-checks at the old reset time; a further
  credentials change probes again.
- `a.probeUsage()` returns `'unknown'` when `realClaudeBlocked()` (tests without `AOM_CLAUDE_SMOKE=1`), so a plain test
  run never spawns a real `claude`.

Optional hardening (builder's choice, not required): wrap the existing `a.probeUsage(account.key)` in `probeUsage()`
in the same try/catch.

### 3. No change

`claude-code.ts` (the adapter probe is reused as is), `claude-usage-limit.ts`, `claude-main-swap.ts`,
`login-accounts.ts`, `apps/server`, `apps/web`, `packages/shared`.

Docs: add one sentence to `docs/design/claude-accounts.md` near line 146: main's `~/.claude/.credentials.json` is
watched too (machine login only); a change while main is usage-limited runs one usage probe at once.

## Acceptance criteria mapping

| Criterion | Design element | Test |
| --- | --- | --- |
| Limited main + new login with usage → cleared within one tick, state file cleared, shift starts | `pollMainUsage()` true → `probeUsage(MAIN)` → `markOk()` → persist + `reportRuntimes()` | (1) |
| New login also limited → stays paused with the new reset time | adapter `markLimited(hit.until)` → persist | (2) |
| Probe fails/no answer → limit kept, failure logged | `unknown` leaves state; try/catch + warn | (3) |
| Change while not limited → no probe, no state change | `pollMainUsage()` returns false when `usage.state !== 'limited'` (baseline still moves) | (5) |
| One probe per change | baseline set before probing; `rebaselineMain()` after; in-flight guard | (4) |
| Extras unchanged; existing tests pass | `credentialFile()` and `poll()` untouched; `watchedFile()` equals `credentialFile()` for extras | existing suites |
| Survives restart | constructor baseline from `canonicalFile()`; nothing new persisted | (6) |
| Runner swap is not a login | `swapStates()` re-baselines with `watchedFile()` | (7) |

## Tests (builder)

In `apps/runner/test/claude-accounts.test.ts` (registry level; temp home; `setup()` there uses an `oauth` main, so the
new tests need `mainCredential: () => ({ authMode: 'default' })` and a written `<home>/.claude/.credentials.json`;
bump mtimes with `utimesSync` as the existing watch test does):

1. Main limited (state file with future `limitedUntil`), unchanged file: `pollMainUsage()` false on several calls (no probe), limit kept. Also covers restart: a fresh registry over the same state file and file returns false.
2. Change the file: `pollMainUsage()` true once, then false.
3. Main not limited, change the file: false; state unchanged.
4. Token/API-key main (`authMode: 'oauth'`): change the file while limited → false.
5. File deleted then recreated while limited: false on delete, true on reappearance.
6. `swapStates('main','work')` with `work` limited after the files are rewritten: `pollMainUsage()` false (main now holds the limit, no probe).

In `apps/runner/test/claude-usage-limit.test.ts` (adapter + registry; `withSmoke`; `ClaudeCodeAdapter` with
`accounts: <registry with temp home and stateFile>` and a stubbed `usageProbe`): drive the same sequence the runner runs
(`pollMainUsage()` → `probeUsage(MAIN_ACCOUNT)` → `rebaselineMain()`), or extract it into a small helper the runner
calls so it can be tested directly:

- stub `ok` → probe called once, main usable, `claude-accounts-state.json` has no `main` entry;
- stub `limited` with a new `until` → main limited, `limitedUntil` and the state file equal the new time;
- stub `unknown` and a stub that throws → limit and old `limitedUntil` unchanged (the throwing case needs the try/catch
  to sit where the test reaches it; a helper makes that simple).

Then `apps/runner/test/claude-main-swap.test.ts` and the full `apps/runner` unit suite unchanged.

Runner-level (`Runner` with `minuteMs: 50`) tests use `homedir()` for the registry, so do not add a runner-level test
that writes the real `~/.claude`; the helper/adapter tests cover the glue.

## Risks

- **Token refresh counts as a change.** A refresh write-back (an agent session on main, a `probeLogin`, the gate-path
  usage probe) while main is limited triggers one extra usage probe (one minimal haiku call). The result is at worst a
  no-op `markLimited` with the same time, or a correct clear if the limit has really gone. Bounded by the token lifetime;
  no loop because of `rebaselineMain()` after the change-triggered probe.
- **Login while the runner is stopped** is not detected after the restart (the baseline is taken at startup, as AC 7
  requires); the account resumes at the old reset time as today. A follow-up could persist the mtime in the state file
  (an additive, backward compatible field). Not in scope.
- **Owner signs in during a running probe** (up to 120 s): `rebaselineMain()` absorbs that change. Rare; the next
  sign-in or the reset-time probe still recovers.
- Nothing reads, logs or stores credential contents: only `statSync().mtimeMs`.
