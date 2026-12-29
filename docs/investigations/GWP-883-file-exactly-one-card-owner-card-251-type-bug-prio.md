# Code hosting: plain words where it is not connected, a refused sign-in says so, an unreachable host says so

Design for one bug fix in GuildwiseHQ (branch `development`, on top of GWP-882, which has landed). It covers three
backlog items: R1 (c8df0fc6, web), R2 (148a6c4f, runner) and, added by the owner on 2026-12-29, b5156386 (runner:
network errors are reported as unreachable). In this report that last item is **R3**.

## 0. Revision note (2026-12-29, after GWP-882 landed)

The first version of this design was written without the web code. I have now read the landed `development` code.
What changed:

- **R1 targets were wrong.** The doctor's `git-host-sign-in` detail does not reach the screen through `codeSetupFacts` /
  `SetupLivesIn` (those carry only a label and a state, with no text from the runner). It reaches the screen in two
  other places:
  1. **Settings overview** ("Is everything working?"): `apps/web/src/components/health/lines.ts:349-361`, the
     `sectionLine('code', …)` call. Its `badDetail` is `(r) => (r.state === 'needs_you' ? 'Not connected' : r.detail)`,
     so a `failed`, `waiting` or `warning` record shows the doctor text as is. For a web-connected GitHub that text is
     the runner gh line, which can hold a backquoted command.
  2. **Another member's computer** on Settings > Code hosting: `OtherComputer` in
     `apps/web/src/components/settings/CodeHosting.tsx:410-459` renders `{record.detail}` (line 445) for every state.
  `WorkstationCard`'s `CodeHostingStatus` (`WorkstationCard.tsx:119-125`) already shows only `setupLine(state, names)`
  and an "Open Code hosting" link: no doctor text and no Connect action. **It needs no change.** `codeSetupFacts`,
  `SetupLivesIn` and `pages/Integrations.tsx` need no change either.
- **R3 added** (owner, b5156386): GitLab, Azure DevOps and GitHub report a network error as `unavailable` +
  `problem: 'unreachable'`, like Bitbucket does. A 404 stays `not_connected`.
- **Assumptions about GWP-882:** 1, 2 and 4 hold. 3 holds as stated (GWP-882 did not touch `lib/code-hosting.ts`,
  `setup-facts.ts`, `SetupLivesIn.tsx` or `CodeHostingStatus`). But the R1 design that depended on it pointed at the
  wrong components, so section 4.2 is rewritten.
  - 1: `CODE_WORDS.notSignedIn = 'Not signed in. Click Connect to sign in here.'` (`code-hosting-words.ts:21`), used by
    `CodeHostRow` (`CodeHosting.tsx:298-301`) for a forge that is `not_connected`. Keep it byte-identical and keep its
    key name.
  - 2: `github.ts` `status()` (lines 131-148) has the same branch structure. Only its detail now says "on this
    computer".
  - 4: `CodeHostState` is `'connected' | 'not_connected' | 'attention' | 'unknown'`. `fromStatuses` maps `refused`,
    `unreachable` and `unavailable` to `attention`. `fromGit` maps `unavailable`, `token_refused` and `unreachable` to
    `attention`.

## 1. The question

R1. Two places show the doctor's code-hosting text as is: the Code hosting line on the Settings overview and the card
of another member's computer on Settings > Code hosting. That text can hold `` `gh auth login --web` `` or
`` `guildwise-runner git-connect …` ``. Both must show a plain sentence from the code-hosting words. On another member's
computer, the sentence must say who can sign in (the owner, by name), with no Connect action.

R2. GitLab and Azure DevOps report a refused saved sign-in as a plain `not_connected` with no `problem`. Since GWP-882
the own row then says "Not signed in. Click Connect to sign in here.", so the refusal is hidden. They must set
`problem: 'token_refused'` the way Bitbucket does. GitHub must be checked.

R3. GitLab, Azure DevOps and GitHub report a network failure (no answer, name not found, timeout) as `not_connected`,
so the web says "Not signed in". They must report `unavailable` + `problem: 'unreachable'` the way Bitbucket does. An
HTTP answer such as 404 stays `not_connected`.

## 2. Findings

### 2.1 Runner today

| Forge | No sign-in | Refused (401/403) | Network error (fetch throws / timeout) | Other HTTP answer (404, 5xx) |
|---|---|---|---|---|
| Bitbucket (`bitbucket.ts:53-110`, reference) | `not_connected`, `no_token` | `not_connected`, `token_refused` (`isRefusal`, line 222) | `unavailable`, `unreachable` (`unreachable()`, line 225) | `unavailable`, `unreachable` |
| GitLab (`gitlab.ts:76-94`) | `not_connected`, no problem | **`not_connected`, no problem**, "The saved token was refused (…)" | **same branch**, also says "refused" | same branch |
| Azure DevOps (`azure.ts:165-201`) | `not_connected`, no problem | **same as GitLab** (a bad PAT's 203/302 sign-in page is already `ForgeHttpError(401)`, `http.ts:33-35`) | **same branch** | same branch |
| GitHub (`github.ts:131-148`) | `gh api user` exit ≠ 0 → `not_connected`, no problem | **same branch** | **same branch** | n/a |

So GitHub does **not** report a refused sign-in today (R2.3). It is fixed here, and the PR description must say so.

`gh` behaviour (from `gh help exit-codes` and its error output): exit **4** = authentication required (no login at
all). A stored or `GH_TOKEN` token that the host refuses gives exit 1 with `gh: Bad credentials (HTTP 401)` or
`HTTP 401: Bad credentials (…)`. A rate limit gives `… API rate limit exceeded … (HTTP 403)`. With no network, gh prints
`error connecting to api.github.com` (plus "check your internet connection …"). A DNS or timeout failure can also show
`dial tcp …`, `no such host`, `i/o timeout` or `TLS handshake timeout`.

### 2.2 Runner: the values already exist end to end

- `GitConnectionSchema.problem` is `z.enum(['no_token', 'token_refused', 'unreachable']).optional()` and the state
  already allows `unavailable` (`packages/shared/src/forge/index.ts`). **No shared change.**
- `fromGitConnection` (`apps/runner/src/integrations/types.ts:130-162`) maps `unavailable` → `unavailable`,
  `token_refused` → `refused`, `unreachable` → `unreachable`. The integrations of the three forges pass the
  `GitConnection` on unchanged. **No caller change.**
- `saveAndVerify` (`forge/connect.ts:65-81`) drops a just-saved token when `state !== 'connected'`. That is unchanged:
  a token that could not be checked because of the network is still not kept, as today and as for Bitbucket.
- Doctor `gitHostCheck` (`doctor/checks/git-host.ts`) already turns "every bad host is unreachable" into `waiting`
  ("… could not be reached; check again."). It is not changed.

### 2.3 Web today

- `lib/code-hosting.ts`: `fromStatuses` / `fromGit` map refused and unreachable (and unavailable) to `attention` and
  copy the runner `detail`. `CodeHostRow` (`CodeHosting.tsx:298-304`) shows `W.notSignedIn` for a forge that is
  `not_connected`, otherwise `fact.detail` when the state is not connected. So a refused row shows the runner's
  sentence. For Bitbucket that sentence holds a hint and sometimes a command. Nothing tells the row that the problem
  is a *refusal*.
- R3 needs no web change: `unavailable` / `unreachable` already map to `attention` (Needs attention badge), and the
  row then shows the runner's unreachable sentence. That sentence must be plain (section 4.1).
- Overview line: `lines.ts:349-361` (see 0). Existing tests pin the `needs_you` text: `settings-health.test.tsx:97-111`
  expects `'Not connected'`, and the E2E spec `e2e/tests/settings-health.spec.ts:246` expects `toContainText('Not
  connected')`.
- Other member's card: `CodeHosting.tsx:445`. `settings-code-hosting.test.tsx:482-489` expects `'GitHub connected.'`
  for an `ok` record and **no buttons and no links** in the card.

## 3. Options

**R2/R3: how far to copy Bitbucket.** Bitbucket treats *every* non-refusal error as unreachable. The owner asked for
network errors only, and for a 404 to stay `not_connected` (`forge.test.ts:557-571` saves a GitLab token on a host
where `fakeFetch` has no handler, so it gets a 404, and expects `not_connected`).

1. *Refusal → `token_refused`; no answer (fetch threw, timeout) → `unavailable` + `unreachable`; any other HTTP answer
   → `not_connected`, no problem.* **Chosen.** It matches the owner's words exactly and keeps every existing test.
2. *Also treat 5xx as unreachable.* More truthful for a proxy 502/503, but the owner listed "no answer, name not
   found, timeout" and said "keep it small". Left as a follow-up.

**R1 overview: which words for `needs_you`.** It shows `'Not connected'` today. That text is already plain and is the
own row's state label (`CODE_WORDS.stateLabel.not_connected`). An E2E spec pins it. Switching to GWP-882's
"Not signed in. Click Connect to sign in here." would be wrong on the overview: the line is org-wide and can be about
another member's computer, and "here" does not point at that line's Connect link. **Keep `'Not connected'`, taken from
`CODE_WORDS.stateLabel.not_connected`.** Only the `failed` / `waiting` / `warning` states lose the doctor text.

**R1: stripping backquotes vs. words.** Stripping keeps the commands and the doctor jargon. Rejected. All text comes
from `code-hosting-words.ts`.

## 4. Design

### 4.1 Runner (R2, R3)

**`apps/runner/src/forge/http.ts`**: add two shared tests.

```ts
/** The host answered and refused the credential (401/403; Azure's sign-in page is already a 401 here). */
export const isRefusal = (e: unknown): e is ForgeHttpError =>
  e instanceof ForgeHttpError && (e.status === 401 || e.status === 403);

/** The host gave no answer: fetch threw (name not found, connection refused, TLS) or timed out. Any HTTP answer is not this. */
export const isNoAnswer = (e: unknown): boolean =>
  e instanceof Error && !(e instanceof ForgeHttpError) && !(e instanceof SyntaxError);
```

(`fetch` throws `TypeError('fetch failed')` with the cause. `AbortSignal.timeout` throws a `DOMException` named
`TimeoutError`, which is an `Error` in Node. A `SyntaxError` is a 2xx answer with a bad body: that is an answer, so it
is not unreachable.)

**`bitbucket.ts`**: delete the local `isRefusal` (line 222-223) and import it from `./http.ts`. Nothing else changes.
The Bitbucket status tests (`forge.test.ts` "Bitbucket … status" block, around 420-490) must pass untouched.

**`gitlab.ts` `status()` catch (line 91-93)**:

```ts
} catch (err) {
  if (isRefusal(err))
    return { ...base, state: 'not_connected', problem: 'token_refused', detail: `The saved token was refused (${errText(err)}).` };
  if (isNoAnswer(err))
    return {
      ...base,
      state: 'unavailable',
      problem: 'unreachable',
      detail: `Could not reach ${this.host} to check the saved token (${errText(err)}). Git itself may still work.`.slice(0, 400),
    };
  return { ...base, state: 'not_connected', detail: `Could not check the saved token with ${this.host} (${errText(err)}).` };
}
```

The no-token branch (line 80-87) is unchanged: no `problem`, and no `no_token` is added (R2.5).

**`azure.ts` `status()` catch (line 194-200)**: same three branches.

- refusal → `not_connected`, `token_refused`, ``detail: `Azure DevOps refused the credential for ${org} (${errText(err)}).` ``
  (covers a PAT, a service principal token and an `az` token).
- no answer → `unavailable`, `unreachable`,
  ``detail: `Could not reach Azure DevOps to check the credential for ${org} (${errText(err)}). Git itself may still work.` ``
- otherwise → `not_connected`, no problem,
  ``detail: `Could not check the credential for ${org} with Azure DevOps (${errText(err)}).` ``

The no-credential branch (169-176) and the "no organization chosen" branch are unchanged.

**`github.ts` `status()` (131-148)**: keep `127` (gh missing → `unavailable`, no problem) first and unchanged. Keep
`exitCode === 0` → connected. Split the `exitCode !== 0` branch:

```ts
const out = `${who.stderr}\n${who.stdout}`;     // FakeExec / exec result fields as used in this file
const first = out.split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 200) ?? `exit ${who.exitCode}`;
if (who.exitCode !== 0 && who.exitCode !== 4) {
  if (/HTTP 40[13]\b|bad credentials/i.test(out) && !/rate limit/i.test(out))
    return { ...base, state: 'not_connected', problem: 'token_refused',
      detail: `GitHub refused the saved sign-in (${first}). ${signInHint}`.slice(0, 400) };
  if (/error connecting to|dial tcp|no such host|i\/o timeout|tls handshake timeout|connection refused|network is unreachable/i.test(out))
    return { ...base, state: 'unavailable', problem: 'unreachable',
      detail: `Could not reach ${this.host} to check the GitHub sign-in (${first}). Git itself may still work.`.slice(0, 400) };
}
if (who.exitCode !== 0) return { ...base, state: 'not_connected', detail: signInHint };   // today's text, unchanged
```

`signInHint` is today's detail, byte for byte (GWP-882: "Run `gh auth login --web…` (or `…git-connect github`) on this
computer."), pulled into a local const so that both branches use it. This is runner/terminal text, and the web no
longer shows it on the overview or on another member's card (4.2).

- Exit 4 is never refused or unreachable, whatever its text.
- A 403 for a rate limit is not a refusal. It falls to today's branch.
- gh error output never holds the token.

**No change** to `forge-tokens.ts`, `integrations/github.ts`, `integrations/types.ts`, `forge/index.ts`, `connect.ts`,
`private-gh.ts`, `packages/shared`, the doctor checks, or the connect/disconnect flows.

### 4.2 Web (R1, R2.4)

**`components/settings/code-hosting-words.ts`**: the only place for the new words. Do not change any existing value.
Add:

```ts
// in CODE_WORDS
refused: 'The saved sign-in was refused. Click Connect to sign in again.',   // own row, refused (R2.4)
hostAttention: 'A code host needs attention. Open Code hosting to see which one.',  // overview + other card, failed/warning
hostUnreachable: 'A code host could not be reached. It is checked again later.',    // overview + other card, waiting

/** Who can sign in on someone else's computer: by name when known. */
export const ownerCanSignIn = (owner?: string | null): string => {
  const name = owner?.trim();
  return name ? `${name} can sign in on this computer.` : 'The owner of this computer can sign in.';
};

/** The Code hosting line of the Settings overview for a git-host record that is not ok. Never the record's detail. */
export function codeOverviewLine(state: PreflightState): string {
  if (state === 'needs_you') return CODE_WORDS.stateLabel.not_connected;   // 'Not connected', as today
  if (state === 'waiting' || state === 'running') return CODE_WORDS.hostUnreachable;
  return CODE_WORDS.hostAttention;
}

/** The sentence on another member's computer for a git-host record that is not ok. Never the record's detail, never a Connect step. */
export function otherComputerLine(state: PreflightState, owner?: string | null): string {
  if (state === 'needs_you') return `Not signed in. ${ownerCanSignIn(owner)}`;
  if (state === 'waiting' || state === 'running') return CODE_WORDS.hostUnreachable;
  return `${CODE_WORDS.needsAttention}. ${ownerCanSignIn(owner)}`;
}
```

The names are only a guide: follow the file's style. Import `PreflightState` from `@aom/shared`. The
`'Not signed in.'` start of the other-member sentence is the first sentence of GWP-882's own-row text. If the builder
prefers, add `notSignedInShort: 'Not signed in.'` to `CODE_WORDS` and use it in both places. **Do not** split or rename
`CODE_WORDS.notSignedIn`.

Resulting texts:

| Where | Not signed in (`needs_you`) | Failed / warning | Waiting (unreachable) | ok |
|---|---|---|---|---|
| Own row, Settings > Code hosting (GWP-882) | "Not signed in. Click Connect to sign in here." (unchanged) | refused: "The saved sign-in was refused. Click Connect to sign in again." + Needs attention badge; anything else unchanged | unchanged (badge Needs attention + the runner's plain unreachable sentence from 4.1) | unchanged |
| Settings overview line | "Not connected" (unchanged) | "A code host needs attention. Open Code hosting to see which one." | "A code host could not be reached. It is checked again later." | unchanged ("GitHub connected as …, checked …") |
| Another member's computer (Code hosting) | "Not signed in. Ben can sign in on this computer." / "… The owner of this computer can sign in." | "Needs attention. Ben can sign in on this computer." | "A code host could not be reached. It is checked again later." | unchanged ("GitHub connected.") |

**`components/health/lines.ts:359`**: replace the code line's `badDetail`
`(r) => (r.state === 'needs_you' ? 'Not connected' : r.detail)` with `(r) => codeOverviewLine(r.state)`. Nothing else
in `lines.ts` changes: the AI and Tools lines, `okDetail`, the fix, the tone and `emptyDetail` stay as they are.

**`components/settings/CodeHosting.tsx` `OtherComputer` (line 445)**: render
`record.state === 'ok' ? record.detail : otherComputerLine(record.state, c.ownerName)`. The badge, the
"Checked … ago" stamp and the `setUpBy` line stay. No button and no link are added. (The existing rights tests check
that the card has none.)

**`lib/code-hosting.ts`**: add `refused?: true` to `CodeHostFact`. `fromStatuses` sets it when
`best.state === 'refused'`. `fromGit` sets it when `best.problem === 'token_refused'`. The state stays `attention` and
`detail` is kept. `forgeFact` passes the chosen fact through as it is.

**`CodeHosting.tsx` `CodeHostRow` (298-304)**: add one case before the `fact.detail` fallback. For a forge with
`fact.state === 'attention' && fact.refused`, show `W.refused` in the same `<p>` style. Give it
`data-testid={`code-${ctx.workstationId}-${fact.host}-detail`}` like the not-signed-in line. The Needs attention badge
and the Manage button stay as they are. `not_connected` keeps `W.notSignedIn`, and every other state keeps
`fact.detail`.

Not changed: `setup-facts.ts`, `SetupLivesIn.tsx`, `setup-lives-in-words.ts`, `pages/Integrations.tsx`,
`WorkstationCard.tsx` (its `CodeHostingStatus` already shows only state words and an "Open Code hosting" link).

### 4.3 Data model / API

No schema, API, server or migration change. One optional web-only field (`CodeHostFact.refused`). Two helpers in
`forge/http.ts` (one moved from Bitbucket).

## 5. Build notes

### 5.1 Traps

- `CODE_WORDS.notSignedIn` and its test (`settings-code-hosting.test.tsx:290-310`) must stay byte-identical and green.
- Overview `needs_you` stays `'Not connected'`. The E2E spec `settings-health.spec.ts:246` and
  `settings-health.test.tsx:97-111` pin it. No E2E change is needed.
- gh exit 4 is "not logged in". Never classify it as refused or unreachable.
- Do not turn a 404, a 5xx or a bad JSON body into `unreachable`. `forge.test.ts:557-571` (`saveAndVerify`, a GitLab
  404) expects `not_connected`.
- Azure's 203/302 sign-in page is already `ForgeHttpError(401)`, so it becomes `token_refused`. The existing test
  `forge.test.ts:333` ("a bad PAT (sign-in page) is not connected") still passes: extend it with
  `problem: 'token_refused'`.
- The existing GitHub test (`forge.test.ts:115-119`, exit 1 with no output) must still give `not_connected` and the
  "on this computer" detail. It does: empty output matches neither pattern.
- No backquote and no command in any new web string. Runner details may keep them (terminal and doctor).
- `lines.ts` importing `components/settings/code-hosting-words.ts` is fine: the words file imports only types from
  `lib/code-hosting.ts`, so there is no cycle.

### 5.2 Tests (unit only)

Runner, `apps/runner/test/forge.test.ts` (reuse `fakeFetch`, `FakeExec`, `env`, `MemoryTokenStore`; a handler that
returns `new Response('', { status: 401 })`, and a `fetch` that throws `new TypeError('fetch failed')` for no answer):

| Case | Expect |
|---|---|
| GitLab, saved token, `/api/v4/user` → 401, and → 403 | `{ state: 'not_connected', problem: 'token_refused' }` |
| GitLab, no token | `not_connected`, `problem` undefined |
| GitLab, saved token, fetch throws | `{ state: 'unavailable', problem: 'unreachable' }`, detail has no backquote |
| GitLab, saved token, 404 | `not_connected`, `problem` undefined, detail does not match `/refused/` |
| Azure, saved PAT, projects → 401, and → 203 sign-in page | `not_connected`, `token_refused` |
| Azure, nothing saved | `not_connected`, no problem |
| Azure, saved PAT, fetch throws | `unavailable`, `unreachable` |
| GitHub, `gh api user` exit 1, stderr `gh: Bad credentials (HTTP 401)` | `not_connected`, `token_refused` |
| GitHub, exit 4, "To get started with GitHub CLI, please run: gh auth login" | `not_connected`, no problem |
| GitHub, exit 1, `error connecting to api.github.com` | `unavailable`, `unreachable` |
| GitHub, exit 1, `API rate limit exceeded … (HTTP 403)` | `not_connected`, no problem |
| Bitbucket status block, `saveAndVerify` 404 test | unchanged, green |

Plus one integration-level case in `azure-tokens.test.ts` (or a GitLab one beside it): a refused saved token gives
`IntegrationStatus.state === 'refused'`. That proves R2 reaches the web path with no new code.

Web, unit (vitest):

- Words (new `apps/web/src/test/code-hosting-words.test.ts`): `ownerCanSignIn('Ben')`, `ownerCanSignIn('')`,
  `ownerCanSignIn(undefined)` (fallback). `codeOverviewLine` and `otherComputerLine` for `needs_you`, `failed`,
  `warning` and `waiting`. No output contains `` ` ``, `gh `, `git-connect` or `guildwise-runner`.
- `settings-health.test.tsx`: a `git-host-sign-in` record `failed` with detail
  "Run \`gh auth login --web\` (or \`guildwise-runner git-connect github\`) on this computer." gives a code line with
  no backquote and no command (the attention sentence). `waiting` gives the unreachable sentence. The existing
  `needs_you` → 'Not connected' test is unchanged.
- `settings-code-hosting.test.tsx` (rights block): another member's record `needs_you` (or `failed`) with that same
  detail shows "Ben can sign in on this computer." and no backquote, `gh ` or `git-connect`. It still has zero buttons
  and zero links. With `ownerName: ''` the card shows "The owner of this computer can sign in." The existing
  `ok` → 'GitHub connected.' test is unchanged.
- `settings-code-hosting.test.tsx` (states block): a GitLab status with state `refused` (and, through git
  connections, `problem: 'token_refused'`) shows Needs attention and "The saved sign-in was refused. Click Connect to
  sign in again.", and not "Not signed in. Click Connect to sign in here.". The existing not-connected test still
  shows the GWP-882 sentence. A status `unavailable` / `unreachable` shows Needs attention and not "Not signed in".
- `code-hosting-facts` test (existing file if there is one, else beside the words test): `fromStatuses` `refused` and
  `fromGit` `token_refused` give `attention` + `refused: true`. A plain `not_connected` and `unreachable` do not set
  `refused`.

Run the runner and web unit suites. No E2E change.

## 6. Acceptance criteria → design

| AC | Where |
|---|---|
| Overview line: plain sentence, no backquotes or commands | 4.2 `lines.ts` `codeOverviewLine`; settings-health test |
| Other member's computer: owner can sign in (by name), no command, no Connect | 4.2 `OtherComputer` + `otherComputerLine` / `ownerCanSignIn`; rights tests (zero buttons and links) |
| All three use the shared words; GWP-882 row text unchanged | 4.2 every new string in `code-hosting-words.ts`; `CODE_WORDS.notSignedIn` untouched, its test unchanged |
| GitLab refused → `not_connected` + `token_refused` | 4.1 gitlab catch; runner test |
| Azure refused → `not_connected` + `token_refused` | 4.1 azure catch; runner test |
| GitHub checked; PR says which | 2.1: it did **not** report it. 4.1 github fix. **PR description: "GitHub reported a refused sign-in as plain not_connected; it now sets token_refused."** |
| token_refused row → Needs attention + "saved sign-in was refused" | existing mapping to `attention` + 4.2 `refused` field + `W.refused` in `CodeHostRow`; web test |
| No saved sign-in → `not_connected` without problem, row unchanged | 4.1 unchanged branches; runner and existing web tests |
| Unreachable is not `token_refused` | 4.1 `isRefusal` / `isNoAnswer` gates, GitHub exit-4 / rate-limit guard; runner tests |
| (owner, b5156386) Network error → `unavailable` + `unreachable`; 404 stays `not_connected` | 4.1 `isNoAnswer` for GitLab and Azure, gh network patterns for GitHub; one test per host plus the unchanged 404 test |
| Existing tests pass, new tests per case | 5.2 |

## 7. Risks

- Low. Runner: three catch/branch edits and two small helpers. Web: three new word helpers, one optional field and
  three render sites.
- gh's error text may change in a future gh. The defaults fail safe: anything that does not match falls back to
  today's `not_connected` with the sign-in hint.
- R3 changes how a network failure shows in `describeConnection` (`connect.ts`, CLI): `unavailable` prints "tool
  missing". Bitbucket already does this today. It is not changed here (Bitbucket constraint). See the follow-ups.

## 8. Follow-ups (outside this card)

- `describeConnection` should print "could not be reached" for `problem: 'unreachable'` instead of "tool missing".
- 5xx answers from GitLab, Azure DevOps and GitHub could count as unreachable too (option 2 in section 3).
- The raw "Checks on this computer" list (`ChecksBlock`, `ComputerHealth.tsx`) still shows every doctor detail
  as is, including `git-host-sign-in`. It is a diagnostic list, not the Code hosting card, so it is out of scope.
