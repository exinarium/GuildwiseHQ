# GWP-826: a GitHub sign-in with a different account goes back to the safe limit

## Question

If a different GitHub account signs in on a host and nothing was disconnected first, the runner keeps the earlier
account's limit ("All my repositories" or "Repositories I choose") and the chosen repositories. Only `confirmed` is
reset. A skip after that sign-in (in the terminal or the browser) leaves the wider limit in place. The owner has
decided that a sign-in by another account goes back to the safe state:

- the limit becomes *Only repositories Guildwise creates*
- the chosen repositories are removed
- the default owner becomes the new account
- the choice is not confirmed

A sign-in by the same account keeps everything as it is today.

## Findings

### Where the stored access is written

All GitHub sign-ins that keep a record go through one function: `recordSignIn` in
`apps/runner/src/forge/github-access.ts:213`.

```ts
return updateHost(store, host, (h) => {
  const keepOwner = !!h.defaultOwner && owners.some((o) => o.toLowerCase() === h.defaultOwner?.toLowerCase());
  const sameAccount = h.account?.id === account.id;
  return {
    ...h,                                   // keeps h.limit (mode + repos) and h.created, whatever the account
    connected: true, account, owners,
    defaultOwner: keepOwner ? h.defaultOwner : account.login,
    confirmed: h.confirmed === true && keepOwner && sameAccount,
    ...(h.commitAs ? {} : commitAs ? { commitAs: { ...commitAs, source: 'profile' } } : {}),
  };
});
```

The bug is the `...h` spread. It carries `limit` across an account change.

There is one caller: `GitHubIntegration.beginPrivate` → `finish` (`apps/runner/src/integrations/github.ts:222`).
Both flows reach it:

- **Browser:** the web *Connect GitHub* dialog and the Workstations page start the adapter's `begin(host,'device')`,
  which runs `beginPrivate` for `github.com`.
- **Terminal:** `connect github --terminal` (`apps/runner/src/cli.ts` ~1605) calls the same `adapter.begin(instance,
  'device', {})` and only afterwards runs `githubAfterSignIn` (`apps/runner/src/setup/github-choice.ts`).

So a fix in `recordSignIn` covers both flows without duplicating the rule, as the card's constraint requires. Hosts
other than `github.com` use the shared gh and keep no record, so they are not affected.

### The skip paths already write nothing

- **Terminal:** in `askGitHubAccess` (`github-choice.ts:182`), Enter, *Decide later*, three unknown answers or no
  keyboard all return `'later'` without a write. The skip then prints `laterLine(h)`, which takes "for now: …" from the
  stored limit. Today, after a different-account sign-in, that line says "for now: all your repositories" (this is
  asserted in `github-choice.test.ts:260`). Once the record is reset it says "for now: only repositories Guildwise
  creates; new repositories go to <new login>". **No code change is needed in `github-choice.ts`.**
- **Browser:** *Skip for now* in `GitHubAccessCard` / `GitHubAfterSignIn` sends nothing (as its comment says, and as
  the web test `github-confirm.test.tsx` "… Skip closes it and sends nothing" checks). The runner's record therefore
  decides, and after the fix it holds the safe limit.

### The settings page already shows "choice still needed" when the record is not confirmed

`accessFacts()` (`github-access.ts:272`) reports `confirmed: h.confirmed === true`. `githubAccessUnconfirmed`
(`apps/web/src/lib/integrations.ts:96`) is true for a connected GitHub connection whose `confirmed !== true`.
`GitHubAccessSummary` then shows `GitHubConfirmLine` ("Choose where the team may work"). The limit row shows
`GITHUB_LIMIT_LABELS[access.limit.mode]`, so after the reset it shows *Only repositories Guildwise creates*.
**No web change is needed for these criteria.**

### Enforcement reads the record fresh

| Consumer | How it reads | Sees the reset immediately |
|---|---|---|
| `forge/repo-limit.ts` (`checkGitHubRepo`, guard section) | `bound.store.read()` on each check (l. 179, 189, 222, 255) | yes |
| `forge/git-credential.ts` | `fileAccessStore(dataDir).read()` per credential request (l. 33) | yes |
| `forge/private-gh.ts` | via repo-limit | yes |
| `devops/guard.ts` (hook) | `readGuardLimit`: reads the file fresh; uses the session-start snapshot only when the hook cannot read the file | yes when the file is readable (see risk R3) |
| `doctor/probes.ts` | `fileAccessStore(paths.root).read()` (l. 192) | yes |

In `created` mode the limit allows only the repositories in `h.created`. The reset only narrows the limit, so it
never widens access (`widensLimit(old, DEFAULT_LIMIT)` is always false).

### Tests that encode the current behaviour

- `apps/runner/test/github-choice.test.ts:260`, "a new sign-in by a different account on a confirmed record is not
  confirmed: the later line". It expects `(for now: all your repositories; new repositories go to alex-m)`. **This
  test must change.**
- `apps/runner/test/github-identity.test.ts:263`, "a re-sign-in for another account, or when the default owner is no
  longer visible, is not confirmed". Its `other` half checks only `defaultOwner` and `confirmed`, so it still passes,
  but it should also assert the reset limit. Its `lost` half (same account, owner no longer visible: the limit is kept
  as `all`, the owner falls back to the login, not confirmed) is **same-account behaviour and must stay exactly as it
  is**.
- `apps/runner/test/repo-limit.test.ts:143` ("the access record") and `connect-terminal.test.ts`,
  `integrations-service.test.ts:957` and `git-credential.test.ts:13` all use one account. They are not affected.

### Stale prefill in the browser right after a re-sign-in

This is not a criterion on the card, but it is relevant to it. `GitHubConnect.tsx:187` and `GitHubAfterSignIn.tsx`
render `GitHubAccessCard` as soon as the connection has `access`. In a re-sign-in without a disconnect, the
connection already holds account A's facts (for example `all`) until the computer reports the new record.
`GitHubAccessCard` seeds `mode`, `chosen` and `owner` with `useState(initial)`, so the stale `all` stays selected even
after the fresh facts (`created`, not confirmed, account B) arrive.

*Skip* is still safe because it sends nothing. *Finish* would store the stale `all` and account A's owner. This is an
explicit choice by the person, but the screen prefilled it from the earlier account. The fix is one `key` on the card,
described under change 4 below.

## Options

| | Option | Pros | Cons |
|---|---|---|---|
| A | **Reset inside `recordSignIn` when the stored account id differs from the new one** (recommended) | One place, shared by browser and terminal. Narrow-only. No format change. | none |
| B | Call `recordDisconnect` before `recordSignIn` from `beginPrivate` when the account differs | Reuses the disconnect rule | Disconnect also drops the profile *Commit as* and briefly writes `connected:false`, which the card says not to touch. The caller has to read the record first. Two writes. |
| C | Reset in each flow (terminal `askGitHubAccess`, web skip) | none | Duplicates the rule (against the constraint). The web skip sends nothing by design. The reset would happen only if someone reaches the question. |

## Recommendation and design

### 1. `apps/runner/src/forge/github-access.ts`, `recordSignIn`

The account is compared by **GitHub id** (`account.id`), not by login: a renamed login is still the same account. The
host key is already normalised by `updateHost` (`normHost`), so the comparison is per host.

```ts
/**
 * Sign-in finished: connected, account, the default limit when new, the default owner when none. A new host is not
 * confirmed. A sign-in by another account than the one stored for the host (no disconnect in between) starts again
 * from the safe default: the limit back to "Only repositories Guildwise creates" without chosen repositories, the new
 * account as default owner, not confirmed. A re-sign-in by the same account keeps its limit, and keeps a confirmed
 * choice while the default owner is still one the sign-in can see.
 */
export function recordSignIn(store, host, account, owners, commitAs?): HostAccess {
  return updateHost(store, host, (h) => {
    const profile = h.commitAs ? {} : commitAs ? { commitAs: { ...commitAs, source: 'profile' as const } } : {};
    if (h.account && h.account.id !== account.id)
      return {
        ...h,
        connected: true,
        account,
        owners,
        limit: { ...DEFAULT_LIMIT, repos: [] },
        defaultOwner: account.login,
        confirmed: false,
        ...profile,
      };
    // unchanged from today for the same account and for a record with no account (first sign-in, after disconnect)
    const keepOwner = !!h.defaultOwner && owners.some((o) => o.toLowerCase() === h.defaultOwner?.toLowerCase());
    const sameAccount = h.account?.id === account.id;
    return {
      ...h,
      connected: true,
      account,
      owners,
      defaultOwner: keepOwner ? h.defaultOwner : account.login,
      confirmed: h.confirmed === true && keepOwner && sameAccount,
      ...profile,
    };
  });
}
```

Decisions:

- **No earlier account** (`h.account` missing): this covers a new host, a record after `recordDisconnect` (which
  removes `account`) and an older record without the field. The current path is unchanged. A new host and a record
  after disconnect already hold `DEFAULT_LIMIT`, so the first-sign-in behaviour does not change.
- **`created` list kept.** `recordDisconnect` keeps it ("kept across disconnect"), and the card says not to change
  the disconnect path. Disconnect followed by a sign-in from account B keeps it too, so a direct switch to B behaves
  the same.
- **Profile *Commit as* kept as today** (`h.commitAs ? {} : …`). The owner's decision does not cover it. This is
  filed as a follow-up suggestion (see "Out of scope").
- **File format:** the same fields are written, so nothing needs migrating.
- **Never widens:** the reset target is the narrowest mode with no repositories.

### 2. `apps/runner/src/setup/github-choice.ts`: no code change

The module comment (l. 15-21) already says "after a new sign-in the safe default". The `askGitHubAccess` comment
"A new sign-in always asks" still holds. Builder: check both still read correctly and change nothing else.

### 3. `apps/runner/src/integrations/github.ts`: no code change

It already calls `recordSignIn` and then `touchRecheck()`, so a running runner reports the reset facts.

### 4. Web: recommended small fix for the stale prefill, otherwise verify only

In `GitHubAfterSignIn.tsx` and `GitHubConnect.tsx:187`, add a `key` to `GitHubAccessCard` so the card resets when
another account's facts arrive:

```tsx
<GitHubAccessCard key={c.account ?? ''} … />
```

With this key, A's facts render the card with `all`. When B's report arrives the card remounts with `created` and
owner B. A same-account re-sign-in does not remount (same key), so it changes nothing there.

The card already belongs to group *code-hosting*. GWP-810 touches the same components, so the builder should apply
the key in whichever version of those files is current. If the builder or a reviewer sees a conflict with GWP-810,
the key can move to a follow-up without affecting any acceptance criterion.

### 5. Tests

**`apps/runner/test/github-choice.test.ts`**

- **(replace l. 260)** "a new sign-in by a different account on a confirmed record goes back to the safe limit: the
  later line". Steps: `signedIn()`, answer `'3','1'` (`all`, owner sam-k, confirmed), then
  `recordSignIn(store,'github.com',{login:'alex-m',id:9},['alex-m'])`, then Enter. Expect `'later'`,
  `entry.limit` = `{mode:'created',repos:[]}`, `defaultOwner` `'alex-m'`, `confirmed` false, and the last line
  `'Connect your code … Choose where the team may work later in Settings > Code hosting (for now: only repositories Guildwise creates; new repositories go to alex-m)'`.
- **(new)** "a different account removes the chosen repositories of the earlier one". Steps: answer `'2'`, repos
  `'1 2'`, owner `'1'` (chosen, confirmed), then a sign-in by alex-m. Expect `limit` = `{mode:'created',repos:[]}` and
  `confirmed` false.
- **(new)** "no keyboard after a different-account sign-in: nothing asked, the safe limit stays" (`interactive:false`).
- **(keep)** l. 246 already covers the same account (Enter keeps the record via `answers()` equality). Add a variant
  with `chosen` repos so that the kept `limit.repos` is asserted too.

**`apps/runner/test/github-identity.test.ts`**: extend the `other` half of l. 263 with
`limit: { mode: 'created', repos: [] }`. Keep the `lost` half unchanged; it documents the same-account rule.

**`apps/runner/test/repo-limit.test.ts`** ("the access record"):

- Account A with `all` (and a variant with `chosen` `['sam/app']`, confirmed), then a sign-in by B: `recordSignIn`
  returns `{limit:{mode:'created',repos:[]}, defaultOwner:'b', confirmed:false}`, and
  `accessFacts(s.current)` matches. Then `checkGitHubRepo(s.read(), 'clone', 'sam/app', …)` (whichever helper the file
  already uses for limit checks) is refused, while a repository in `created` is still allowed.
- Same account again with `chosen`: limit, repos, owner and confirmed are unchanged.
- First sign-in (no record) and sign-in after `recordDisconnect`: unchanged (the existing tests cover this).

**`apps/runner/test/git-credential.test.ts`** (optional, cheap): the record says A with `all`, then a sign-in by B,
then a credential for a repository outside `created` is refused. This covers the "git credential uses the reset limit
immediately" criterion end to end.

**`apps/web/src/test/github-confirm.test.tsx`**:

- **(new)** On the Workstations page, after a sign-in, the connection first reports account A's facts
  (`confirmed:true, limit all, account 'sam'`) and then B's (`confirmed:false, limit created, account 'alex'`).
  `github-limit-created` must be checked after the second report. *Skip* sends nothing and the confirm line shows.
  This test covers change 4; if the key is left out, leave the test out too.
- **(new, cheap)** Settings > Code hosting with B's facts (`created`, not confirmed): the summary shows the confirm
  line and `github-summary-limit` reads *Only repositories Guildwise creates*.

### 6. Docs: `docs/RUNNER.md`

- In the section "GitHub sign-in with the runner's own gh" (after the paragraph about the limit, ~l. 533), add: "A
  sign-in by **another GitHub account** than the one stored for the host (with no disconnect in between) starts again
  from the safe default: the limit goes back to *Only repositories Guildwise creates*, the chosen repositories of the
  earlier account are removed, new repositories go to the new account, and the choice is not confirmed, so you are
  asked again. A sign-in by the **same** account keeps its limit and chosen repositories, and keeps a confirmed choice
  while its default owner is still visible. A skip after any sign-in stores nothing, so it never widens the limit."
- In the terminal paragraph (~l. 537), replace "a new sign-in always asks, and Enter keeps an earlier confirmed choice
  only for the same account while its default owner is still visible" with "a new sign-in always asks. Enter keeps an
  earlier confirmed choice only for the same account while its default owner is still visible. After a sign-in by
  another account, Enter keeps the safe default (*Only repositories Guildwise creates*, unconfirmed)."
- `docs/security/github-settings.md` covers repository settings (DCO and similar), not this behaviour. No change.

## Acceptance criteria → design

| Criterion | Where | Test |
|---|---|---|
| A with `all` and confirmed, then B: `created`, no repos, owner B, not confirmed | `recordSignIn` reset branch | repo-limit "the access record" (new); github-choice l. 260 (replaced) |
| A with chosen repos, then B: repos removed, `created` | same | github-choice (new); repo-limit `chosen` variant |
| Terminal skip after B leaves `created` | `askGitHubAccess` writes nothing; the record is reset | github-choice l. 260 (replaced, Enter) and the no-keyboard test |
| Browser skip after B leaves `created` | Skip sends nothing; the runner record is reset (+ optional key for the prefill) | web: re-sign-in test (new); runner: `accessFacts` after reset |
| Settings shows a choice is still needed | `accessFacts.confirmed=false` → `githubAccessUnconfirmed` → `GitHubConfirmLine` | web: Settings summary test (new); existing confirm-line tests |
| Same account keeps limit, repos, owner, confirmed | unchanged branch | github-choice l. 246 (+ `chosen` variant); repo-limit same-account test; github-identity `lost` and l. 250 kept |
| The old test changed; a same-account test exists | `github-choice.test.ts` | as above |
| `docs/RUNNER.md` agrees | section 6 | docs review |
| Enforcement uses the reset limit immediately; suites pass | consumers read the record fresh (table above) | repo-limit and git-credential refusals after reset; run `apps/runner` and `apps/web` unit suites |

## Risks

- **R1 Same-account regression.** The reset branch must check `h.account && h.account.id !== account.id`. A missing
  account must not count as a different one. The kept `lost` test and the l. 246 test guard this.
- **R2 GWP-810 overlap** (same group): the web key touches `GitHubConnect.tsx` and `GitHubAfterSignIn.tsx`, which
  GWP-810 also changes. It is one prop, so the builder applies it on top of whatever GWP-810 left.
- **R3 Guard snapshot (existing behaviour).** A DevOps session that started before the reset and whose hook cannot
  read `github-access.json` falls back to the snapshot taken at session start, which may still be `all`. Any limit
  change and disconnect have the same gap; this card does not make it worse. Not changed here.
- **R4** Nothing needs migrating: older records without `confirmed` or `account` load and follow the unchanged path.

## Out of scope (suggested follow-up)

When another account signs in, the profile *Commit as* of the earlier account is kept today (only an empty
`commitAs` takes the new profile), so account B's pushes are authored as A. The `created` list of A also stays (the
same as after a disconnect). The owner's decision covers neither point. Both are filed as a backlog suggestion for an
owner decision.
