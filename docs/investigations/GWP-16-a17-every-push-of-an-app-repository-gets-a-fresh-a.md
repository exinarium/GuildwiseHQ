# A17: every push of an app repository gets a valid app token, also when finalizes run at the same time

## Question

On 2026-12-02 (08:17-08:19 SAST) several finalizes of `github.com/exinarium/guildwisehq` ran within two minutes. The
repository posts as the GitHub App `Guildwise-Bot`. One finalize (GWP-1) failed with:

> pushing development failed: refusing to push: github.com/exinarium/guildwisehq posts as the app 'Guildwise-Bot'; this
> push had no app credential, so nothing was pushed with another identity

Why did that push have no app credential? What has to change so that every push to an app repository has a valid app
token, also when pushes run at the same time? The change must not loosen the guard.

## How a push gets its credential today

1. `runner.ts` `finalize.execute` builds `scope = this.scopeFor(p.postAs)` (`forge/app-actor.ts` `actorScope`) and hands
   `auth: scope.auth` to `executeCompletion`.
2. `scope.auth(url, forge)` calls `actorFor(url)`. That function looks up `normalizeRemoteUrl(url)` in the payload's
   plan. With an app entry it calls `gitAuthFor` -> `GitHubForge.gitAuth(url)` -> `actor.token()` ->
   `appAccessToken` -> `AppTokenBroker.getAccessToken(instance, { repositories: [name] })`. The result is an env-only
   credential helper (`tokenHelperEnv`, `AOM_GIT_TOKEN`) plus the marker `AOM_GIT_APP=<integrationId>`.
   If the token cannot be minted, `actor.token()` throws `AppIdentityError`. `completion.ts` turns that into
   `app_identity_failed: The app … could not be used: <reason> …`.
3. Each caller of `pushFrom` (`git/merge-repo.ts`) reads the origin URL first and only then asks for auth:
   ```ts
   const url = (await git(repoPath, ['remote', 'get-url', 'origin'])).stdout.trim();
   const a = input.auth && url ? await input.auth(url, p.forge) : { args: [], env: {} };
   const push = await pushFrom(mr, mergeCommit, `refs/heads/${base}`, a);
   ```
   The same pattern is in `completion.ts` `pushBranch` (l.395-396) and `mergeLocked` (l.515-517), `sync-main.ts`
   `pushWorking` (l.84-85) and `release-publish.ts` `publishLocked` (l.95-96, pushed at l.449).
4. `git()` (`git/git.ts` `pushTripwire`) refuses any `push` whose env has no `AOM_GIT_APP` when the target, read from the
   merge repository's own `origin`, is registered in the process-wide tripwire (`forge/app-repos.ts` `appRepos`, kept
   in `app-repos.json`). Only this tripwire produces the text "this push had no app credential".

## Findings

### F1. The failure was a credential that was never attached, not a failed or raced mint

The tripwire message appears only when the push env has no `AOM_GIT_APP`. A failed mint does not reach the push at all:
`actor.token()` throws, and the finalize answers with `app_identity_failed: …`. So in GWP-1 the push ran **without
asking the broker for app auth, or after getting auth that was not the app's**. The broker did not hand out an empty
or missing token: `appAccessToken` throws on an empty token, and `GitHubForge.gitAuth` always sets the marker when it
has an actor.

Two code paths can produce exactly this message for an app repository:

- **F1a. The URL read can fail and silently drop the credential (fail-open, then caught by the guard).** All four push
  sites use `input.auth && url ? … : { args: [], env: {} }`. When the `git remote get-url origin` read on the shared
  clone returns nothing, the push goes out with **no auth at all**. The read can return nothing when `git()` refuses
  (`gitPointerProblem`, `devopsWrittenFolderOf`), when spawning fails under load (EAGAIN/EMFILE: `execa` with
  `reject:false` gives exit 1 and empty stdout), or on any other transient error. The push itself then reads the
  *merge repository's* `origin` (set when `openMergeRepo` ran), and the tripwire refuses. The URL used for auth and the
  URL the push goes to are read separately, from two different repositories. Nothing checks that they agree.
- **F1b. No actor for the URL.** If the payload's plan has no `source: 'app'` entry for the normalized URL,
  `scope.auth` returns the gh-login helper without the marker. On its own that is a release: `tripwireGate` drops the
  entry and the push goes out as the owner, which is the intended "app deselected" behaviour. Under concurrency,
  though, the tripwire is last-writer-wins and process-wide. Every `scopeFor(plan)` call of another command (the other
  finalizes call it several times) registers the entry again through `actorScope`. A finalize whose own plan lacks the
  app can therefore be refused by an entry another command just wrote. This is "concurrent" in the sense the card
  suspects. The server builds the plan when the command is queued (`finalize.ts queueExecute` ->
  `identityFieldsFor`), and an entry falls back only for `not_covered`, `app_removed` or `no_app_for_forge`.

The runner logs on the prod workstation are not readable from the design sandbox, so I cannot say for sure which of the
two paths hit GWP-1. To tell them apart: if the server's stored `finalize.execute` payload for GWP-1 has
`postAs.repos[…].source === 'app'` for the repository, it was F1a; otherwise F1b. The design below fixes F1a. For F1b
it reports a distinct reason, so the next occurrence names its cause.

### F2. The token is fetched before the repo lock and can age while finalizes queue

`pushBranch` gets `a` **before** `withMergeRepo` (which waits on `withRepoLock`). `publishLocked` gets `a` at the
start of the release flow and pushes much later. The broker hands out a cached token while it has more than 10 minutes
left (`REFRESH_MARGIN_MS`). If three finalizes queue on one clone, and each merge does fetches, ingest and merge-tree
work, a token handed out with 11 minutes left can expire before the queued push runs. GitHub then answers with
`Invalid username or token` / `Authentication failed`. That is the "expired at push time" case in the card. Nothing
retries it.

### F3. Broker (`apps/broker.ts`): single-flight is sound, but there are four gaps

- `getAccessToken` single-flights per scope key and never returns an empty or missing token. N parallel callers share
  one mint.
- **Retire is about redaction, not validity, and it is too short.** When a token is replaced, `retire(old)` unregisters
  it from the secret redactor after 5 minutes (`UNREGISTER_DELAY_MS`). The old token can still be used by a push that
  got it a moment earlier, for up to its full remaining life (up to 50 min). A git error printed after 5 minutes could
  then carry it unmasked. This breaks the "never in logs" constraint.
- **A transient mint failure beats a still-valid cached token.** If the cached token has less than 10 minutes left and
  the refresh fails (5xx, network, or a `rate_limited` hold), the caller throws, even though the cached token is good
  for several more minutes.
- **No compare-and-renew.** A push that GitHub refused cannot ask for "a new token instead of *this* one". `withToken`
  has the logic inline but only for `fetch`-style callbacks.
- **`invalidate()` does not fence an in-flight mint.** A mint that started with the old key can finish after
  `invalidate` and put its token into the cache.

### F4. The failure message loses GitHub's reason

`actorOf` wraps every broker error as `new AppIdentityError(app, appReason(err))`. `appReason` maps the code to canned
text (`APP_ERROR_TEXT`), so the status and GitHub's message, which `classifyGitHubError` put in
`AppTokenError.message` (already passed through `redact()`), are dropped. The push failures also do not tell "mint
failed" apart from "not attached".

### F5. Why the repo lock did not help

`withRepoLock` serialises the merge and push of one clone. It does not cover how the URL/auth is read, it does not
cover the process-wide tripwire (F1b), and it is the reason a token can go stale while queued (F2). The fix must not
rely on more serialisation (constraint).

## Options

| Option | Fixes F1a | F1b | F2 | Keeps concurrency | Notes |
|---|---|---|---|---|---|
| A. Serialise all finalizes per repository | no | no | worse | no | Forbidden by the constraints; does not address the cause. |
| B. Mint a brand-new token for every push, no cache | partly | no | yes | yes | More installation-token calls; loses single-flight; the empty-URL fail-open stays. |
| C. **One push choke point that gets its own credential right before the push, checks it, renews once on refusal; broker hardening** | yes | reports it | yes | yes | Recommended. |

## Recommendation (design)

Make `pushFrom` the single place where an app push gets its credential. It reads the push target from the merge
repository, asks for auth for **that** URL **inside** the lock right before `git push`, and refuses to push when an app
repository's auth has no app marker. If GitHub refuses the credential, it renews the token once (compare-and-drop) and
retries the push once. On top of that, harden the broker. The tripwire in `git.ts` and its message do not change.

### 1. `apps/runner/src/apps/broker.ts` (AppTokenBroker)

- **`renew(instance, scope, rejected: string): Promise<AppAccessToken>`**: drop the cached entry only if it is still
  `rejected`, then `getAccessToken`. Concurrent renewers of the same refused token produce one mint: the first drops it
  and starts the mint; the others see a different (or no) cache entry and join `inflight`.
  ```ts
  async renew(instance: string, scope: AppAccessScope = {}, rejected: string) {
    const key = scopeKey(instance, scope);
    if (this.cache.get(key)?.token === rejected) this.drop(key);
    return this.getAccessToken(instance, scope);
  }
  ```
  `withToken` can reuse it (`if (refused) await this.renew(...)`). That is optional; keep its behaviour.
- **Fall back to a still-usable cached token.** Add `MIN_USABLE_MS = 5 * 60_000`. In `getAccessToken`, when the hold is
  active or the mint rejects, return the cached token if `expiresAt - now > MIN_USABLE_MS` (and it was not dropped by
  `renew`). Otherwise throw as today. Rate-limit health is still recorded.
- **Retire at expiry.** `retire(old)` keeps the token registered until
  `max(unregisterDelayMs, old.expiresAt - now) + unregisterDelayMs`. Change the signature to take the
  `AppAccessToken`. With `unregisterDelayMs <= 0` (tests) it unregisters at once, as today.
- **Fence `invalidate`.** Keep a per-instance generation counter. `mint` records the generation when it starts and
  caches the result only if the generation is unchanged. `invalidate` bumps it and deletes the instance's `inflight`
  keys.
- **Validate before caching.** If the provider returned an empty `token`, or `expiresAt <= now`, throw
  `AppTokenError('unexpected', 'GitHub did not return a usable access token.')`.

### 2. `apps/runner/src/apps/access-check.ts`, `forge/types.ts`, `forge/app-actor.ts`, `git/identity.ts`

- `AccessCheckBroker` gains `renew?(instance, scope, rejected): Promise<unknown>`. Optional, so test doubles stay
  valid. Add `appRenewToken(broker, app, repoName, rejected)` next to `appAccessToken`, with the same stored-copy checks
  and the same scope (`{ repositories: [name] }`).
- `AppActor` gains `renew?(rejected: string): Promise<void>`. `actorOf` implements it through `appRenewToken`. Errors
  are wrapped like `token()`.
- `AppIdentityError` gains an optional `mint?: { code: string; status?: number; message: string }`. Build it from the
  `AppTokenError` in `actorOf`. `reason`, `message` and `appIdentityWire` stay byte-identical, so the existing
  post-as tests do not change. Add a helper:
  ```ts
  export const mintFailureText = (e: AppIdentityError): string => {
    const m = e.mint;
    if (!m) return `minting the app token failed: ${e.reason}`;
    const status = m.status && !m.message.includes(String(m.status)) ? ` (HTTP ${m.status})` : '';
    return `minting the app token failed: ${m.message}${status}`;
  };
  ```
  `AppTokenError` messages carry only redacted GitHub text, never a token.
- `ActorScope` gains `renew(url: string, rejected: string): Promise<void>`: `actorFor(url)?.renew?.(rejected)`. Without
  a plan it is a no-op.

### 3. `apps/runner/src/git/merge-repo.ts`: `pushFrom` becomes the choke point

Replace the static `auth?: Auth` parameter with a credential source:

```ts
export interface PushCredentials {
  /** Auth for the push target URL. Throws AppIdentityError when an app token cannot be minted. */
  auth?: (url: string) => Promise<Auth>;
  /** Drops `rejected` from the token cache so the next auth() mints a fresh one (app repositories). */
  renew?: (url: string, rejected: string) => Promise<void>;
  /** The payload's plan: only used to say why no app credential was attached. */
  plan?: PostAsPlan | null;
}
export type PushResult = GitResult & { appFailure?: 'mint_failed' | 'not_attached' };

export async function pushFrom(mr: MergeRepo, sha: string, dst: string, creds: PushCredentials = {}): Promise<PushResult>
```

Algorithm (one function, at most 2 auth calls and at most 2 pushes):

1. `url = (await gitIn(mr, ['remote','get-url','origin'])).stdout.trim()`. This is the same remote the tripwire reads.
   If it is empty, return `{ exitCode: 1, stderr: 'the push target (origin of the merge repository) could not be read' }`
   and do not push.
2. `app = appPushEntry(mr.clone, url)`: a new export in `git.ts` that wraps `appRepos.find(scope, normalizeRemoteUrl(url))`.
   It is a read-only lookup with the same scope rule as `pushTripwire`.
3. `attempt(n)`:
   - `a = creds.auth ? await creds.auth(url) : { args: [], env: {} }`. If it throws `AppIdentityError`: on the first
     attempt, try `auth` once more (one extra mint, no push happened yet). On the second, rethrow as
     `new AppIdentityError(err.app, mintFailureText(err), err.ctx)`. The existing `catch` in `completion.ts`,
     `sync-main.ts` and `release-publish.ts` then turns it into `app_identity_failed: … minting the app token failed:
     <GitHub reason> …`.
   - If `app && !a.env[APP_GIT_MARKER]`: on the first attempt ask `auth` once more. On the second, return
     `{ exitCode: 128, appFailure: 'not_attached', stderr: notAttached(why) + '\n' + tripwireMessage(normalized, app.label) }`.
     Never push. `why` is `this request's plan does not put <repo> on the app` when
     `postAsFor(creds.plan, normalized)?.source !== 'app'` (F1b), else `no app credential came back for <repo>`.
   - `r = await gitIn(mr, [...a.args, 'push', 'origin', '--', `${sha}:${dst}`], { env: a.env })`.
   - If `r.exitCode !== 0 && a.env[APP_GIT_MARKER] && isCredentialRejection(r.stderr)`: on the first attempt,
     `await creds.renew?.(url, a.env[APP_TOKEN_ENV])` and run attempt 2. On the second, return `r` with
     `appFailure: 'not_attached'` and stderr
     `the app token was not attached to the push: GitHub did not accept it twice (<first git line>)`.
   - Otherwise return `r` unchanged. Protected-branch and permission refusals are handled by the callers as today.

```ts
const notAttached = (why: string) => `the app token was not attached to the push (${why})`;
/** git's words for a credential GitHub did not take (never a 403 permission or protected-branch refusal). */
export const isCredentialRejection = (s: string): boolean =>
  /Authentication failed|Invalid username or (token|password)|could not read (Username|Password)|returned error: 401|Repository not found/i.test(s);
```

Export `APP_TOKEN_ENV = 'AOM_GIT_TOKEN'` from `forge/http.ts` and use it in `tokenHelperEnv`, so the token name is not
spelled twice. The token is read from the env only to pass it to `renew`. It is never logged and never put in a
message. git does not print what a credential helper supplies. The runner log (`log.ts`) redacts registered secrets,
but command results are not run through the redactor, so pass any git line `pushFrom` quotes in its own messages
through `redact()` (`secrets/redact.ts`).
`Repository not found` is included because GitHub answers 404 to a private repository when the credential is bad. One
extra push is a bounded cost.

### 4. Callers (all four `pushFrom` sites)

Remove the `url`/`a` pre-computation at each push and pass the source instead. Auth is now fetched inside the lock,
right before the push, which fixes F2.

- `completion.ts`: `CompletionInput` gains `renew?: (url: string, rejected: string) => Promise<void>`. Add a helper:
  ```ts
  const pushCreds = (input: CompletionInput): PushCredentials => ({
    ...(input.auth ? { auth: (u: string) => input.auth!(u, input.payload.forge) } : {}),
    ...(input.renew ? { renew: input.renew } : {}),
    plan: input.payload.postAs ?? null,
  });
  ```
  `pushBranch` -> `pushFrom(mr, sha, ref, pushCreds(input))` (drop l.395-396). `mergeLocked` -> the same (drop
  l.515-516). `pushFailure` keeps its wording: `pushing ${base} failed: <stderr>`. `<stderr>` now starts with
  `the app token was not attached to the push (…)` followed by the unchanged tripwire text.
- `sync-main.ts` `pushWorking(mr, head, working, auth, renew, plan)`: use `pushFrom` with a source. Add `renew?` and
  `postAs?` to `SyncMainInput` (`postAs` only for the message).
- `release-publish.ts` `landByMerge`: `pushFrom(mr, sha, ref, { auth: (u) => input.auth(u, p.forge), renew: input.renew, plan: p.postAs })`.
  The early `a` (l.95-96) stays for the fetches it serves. Only the push stops using it.
- `runner.ts`: wherever `auth: scope.auth` (or `this.scopeFor(p.postAs).auth`) is passed to `executeCompletion`,
  `syncMainIntoWorking` or `publishRelease`, also pass `renew: scope.renew`. Use one `scope` per command; do not call
  `scopeFor` several times.

Out of scope (no change): the tripwire rules and message, `app-repos.json`, `devops-git.ts`/`guard.ts` (they get the
broker hardening for free), and server or web.

## Data and API summary

- `AppTokenBroker.renew(instance, scope, rejected)`, `MIN_USABLE_MS`, retire at expiry, generation fence.
- `AccessCheckBroker.renew?`, `appRenewToken`, `AppActor.renew?`, `ActorScope.renew`.
- `AppIdentityError.mint?` and `mintFailureText`.
- `pushFrom(mr, sha, dst, creds: PushCredentials): Promise<PushResult>`, `isCredentialRejection`, `appPushEntry` (git.ts),
  `APP_TOKEN_ENV` (http.ts).
- `CompletionInput.renew?`, `SyncMainInput.renew?/postAs?`, `ReleasePublishInput.renew?`.

No persisted data changes.

## Acceptance criteria -> design

| Criterion | Where | Test |
|---|---|---|
| Three finalizes of one app repository started at once all push with a valid token | Auth inside the lock right before each push (§3/§4); broker single-flight and usable-token fallback (§1) | `completion-app-push.test.ts`: three `executeCompletion` calls with `Promise.all` on one clone with a local bare origin, tripwire registered through `actorScope(plan('app', normalizeRemoteUrl(bare)), appRepos.forRoot(root))`, `auth` stub built on a real broker over a slow fake provider and returning `{ env: { AOM_GIT_APP, AOM_GIT_TOKEN } }`. Assert all three `ok`, the bare `development` contains all three merges, and every `push` call carried the marker (record the env in the stub, or log `$AOM_GIT_APP` from a `pre-receive` hook on the bare repo) |
| N >= 3 concurrent broker requests never get a missing, empty or retired token | §1 | `app-broker.test.ts`: 5 parallel `getAccessToken` against a deferred provider: 1 mint, same non-empty token. Then `renew(token1)` racing 3 `getAccessToken`: exactly 1 more mint, all get token2. token1 is still registered for redaction until its expiry (`redact(token1)` masks it; `unregisterDelayMs > 0` with fake timers). Mint failure while the cached token has >5 min left gives the cached token; <5 min left throws. `invalidate` during an in-flight mint does not cache its result |
| Token missing/expired, or first push refused as unauthenticated: one fresh mint, one retry, success | §3 `isCredentialRejection` -> `renew` -> attempt 2 | `merge-repo-app-push.test.ts`: `pushFrom` against a bare repo whose `pre-receive` hook prints `fatal: Authentication failed` and exits 1 while `$AOM_GIT_TOKEN` equals the first token. Real broker over a fake provider. Assert `mints === 2`, 2 push attempts, exit 0. Variant: the first `auth` returns no marker -> one more `auth`, then success |
| Retry fails too: no further retries; message names mint failure (with GitHub's reason) or not attached; no token | §3 second attempt returns or throws; `mintFailureText` | Same file: the hook always refuses -> exactly 2 pushes, stderr starts with `the app token was not attached to the push`, does not contain either token. Provider throws `classifyGitHubError({status:503,…})` twice -> `AppIdentityError` whose wire text contains `minting the app token failed: GitHub answered 503.` and no token. Plan without the app plus a tripwire entry -> `not_attached` naming the plan, nothing pushed (bare refs unchanged) |
| Guard still refuses a push without an app credential, existing message; existing tests unchanged | `pushTripwire` and `tripwireMessage` untouched; `pushFrom` never pushes an app repo without the marker | `post-as-credentials.test.ts`, `post-as-devops-ops.test.ts`, `devops-app-ops.test.ts`, `repo-create-post-as.test.ts` pass unchanged. The not-attached case asserts that `tripwireMessage(...)` text is in stderr |
| Every `pushFrom` path uses the same mechanism | `pushFrom` signature takes `PushCredentials` only (no static auth) | Type check (every caller must pass a source). One short test each for `pushWorking` and `landByMerge` showing a renew-and-retry |
| Prod: retry GWP-1's finalize pushes `development` as Guildwise-Bot | Deploy, then retry | Manual (QA/owner). Left for the prod workstation |

## Risks and traps

- **Never loosen the guard.** `pushFrom` must not push an app repository when its auth has no marker. Leave
  `pushTripwire` exactly as it is; it stays the backstop for every other path.
- **Retry bound.** At most 2 `auth` calls (each one at most one mint) and at most 2 pushes per `pushFrom` call. No
  loops; no retry on protected-branch or 403 permission refusals (`isProtectedBranchRejection` must still see the
  original stderr).
- **No token in text.** Messages use `AppTokenError.message` (already redacted) and git stderr (git never prints the
  helper's password; the quoted line also goes through `redact()`). Tests assert that neither token appears in any result.
- **Redaction lifetime.** With retire-at-expiry the redactor holds at most about two tokens per scope key at once.
  That is fine.
- **Overlap with GWP-14** (queued, waits on GWP-13). It moves more pushes (merge-back, ship, docs-prep, submodule-pin,
  hygiene, conflict-ff) into the merge repository through `pushFrom`. After this card those calls must pass a
  `PushCredentials` source, which is what they need anyway. No block either way; whichever card merges second adapts
  its call sites. This card is urgent and should go first.
- **Fetch/ls-remote fail-open.** Fetch and ls-remote calls with an empty URL (`baseSha`, `remoteBranchFor`,
  `originAuth`) also fall back to no auth. They are not pushes, so the tripwire does not apply and they only fail.
  Left as is; a follow-up can route them through the same source.
- **Tests run unit-only.** The bare-repo tests use local `file` remotes and a `pre-receive` hook inside a temp dir, as
  `post-as-credentials.test.ts` already does with bare remotes.

## Production check

After deploying: retry GWP-1's finalize. `development` on `github.com/exinarium/guildwisehq` must advance with the push
made by `Guildwise-Bot`. If it fails again, the message now says which case it was: `minting the app token failed:
<GitHub reason>`, or `the app token was not attached to the push (this request's plan does not put … on the app)` /
`(no app credential came back …)`.
