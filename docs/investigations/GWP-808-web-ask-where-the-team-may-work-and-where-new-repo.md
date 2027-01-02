# GWP-808: ask where the team may work and where new repositories go after every browser GitHub sign-in

Part 2 of 3 of UAT card 204 (GWP-789). Web only (`apps/web`). Builds on GWP-807 (the confirmed state).

## 1. Question

After every GitHub sign-in in the browser, the person must see both questions (where the team may work, where new
repositories go). They can skip; skipping keeps the safe default and leaves the connection unconfirmed. While
unconfirmed, the connection shows "Choose where the team may work", the setup page links to the questions, and
Settings > Code hosting lets the person change both answers at any time. Saving confirms the connection and the line
goes away.

## 2. Findings (code as of `development` 717ded846)

### 2.1 Where the questions live

`apps/web/src/components/github/GitHubAccessCard.tsx` is the only copy of the questions: the three limit radios
(`GITHUB_LIMIT_MODES`, labels from `GITHUB_LIMIT_LABELS`), the repository picker (`useRepoPicker`), the
"Create new repositories in" select (from `access.owners`, the first is personal), "Commits appear as", and **Finish**
(`github-access-save`). Finish calls `useSetGitHubAccess` (`api/queries/forges.ts:183`), a
`POST /workstations/:id/github-access` with `{ host, limit, defaultOwner }`. The runner applies it and the answer comes
with its next report. `useSetGitHubAccess` refreshes `['workstations']` at 1.5, 4 and 8 s. The card reads its initial
state from `access` once, on mount.

The wording already matches the 2.0 design screen fr-17 ("Where may the team work?", the three limits with their
lines, "Create new repositories in", "Finish"). s-06-code ("Settings: code hosting", `GW2-02-SCREENS.md:2560`)
shows the connected summary:

```text
GitHub · sam-okafor
Signed in on Sam’s PC with GitHub’s own sign-in tool. Checked 2 hours ago.
Connected
Guildwise keeps to
Only repositories Guildwise creates Change
New repositories
Private, in sam-okafor
Commits appear as
Sam Okafor
Keys
None.
Disconnect
```

### 2.2 Where the GitHub access facts come from

`GitConnection.access` (`packages/shared/src/forge/index.ts:253`, `GitHubAccessFactsSchema`) is reported per
workstation **and per host** (`apps/runner/src/forge/github-access.ts` `accessFacts(read, host)`; the runner record
keys hosts). The web reads it from `useWorkstations()` (`WorkstationDto.git.connections`, polled every 5 s).
`connectionOf(w, 'github')` (`components/GitConnections.tsx:42`) picks the connected one. `IntegrationStatus` (the
Integrations page data) does **not** carry the access facts.

The open point from planning (is "confirmed" per connection or per workstation?) has this answer: it is per
connection, meaning per (workstation, host). It belongs on `GitHubAccessFacts` next to `limit`.

### 2.3 Every browser GitHub sign-in path

All browser sign-ins go through two components:

| Path | Component that runs the sign-in | Success point |
|---|---|---|
| Workstations page, Git hosts row, "Connect" / "Manage" (`GitConnectionsPanel`) | `GitHubConnect` (device code) | `state === 'done' \|\| 'connected'` (`done`) |
| Integrations page, GitHub tile "Connect" / "Replace", device method | `ConnectDialog` → `SignInSession` | `SignInSession` `state === 'connected'` |
| Integrations page, GitHub tile, "Personal access token" method | `ConnectDialog` fields flow | `ConnectDialog` `rState === 'done'` |
| Project setup: `RepoProviderControl` / `AddRepoForm` → `ConnectHelper` "Connect on the Integrations page"; `LocalCodeStatus` "Connect GitHub"; `Projects.tsx:551`; setup hub code step (`/integrations?focus=github`); Desk links | deep links (`integrationsLink(..., 'github', { connect: true })`) into the Integrations page | as the Integrations rows above |
| Settings > Code hosting (`SettingsCode`) | link to `/integrations` (no sign-in of its own today) | as the Integrations rows above |

So two hook points cover every browser path: `GitHubConnect` and `ConnectDialog`/`SignInSession`.

### 2.4 `needsAttention` is the wrong place for the status

`lib/integrations.ts:86` `needsAttention(s: IntegrationStatus)` reads only the `IntegrationStatus.state` of the
Integrations page, which has no access facts. Its comment says the chooser counts the same ones server-side
(`WorkstationChooser`). Adding "unconfirmed" there would need server changes and would make the web and server counts
disagree. **Recommendation:** leave `needsAttention` unchanged. Add a separate pure helper next to it that works on
`GitConnection` (§4.1). This differs from the planner's brief ("use needsAttention"), on purpose.

### 2.5 E2E specs that touch these screens (must keep passing, no spec change needed)

* `e2e/tests/github-signin.spec.ts`: opens the GitHub row "Manage" and expects `github-access` visible straight away
  (`setLimit`, "pick the default owner and save", which saves **twice in a row** with the card staying on screen).
  After the device approval it expects `github-connected` → `github-access` with `github-limit-created` checked.
  → In `GitHubConnect` the card stays visible in the Manage panel and stays on screen after Finish. Only an explicit
  "Skip for now" hides it.
* `e2e/tests/settings-health.spec.ts:292-310`: with GitHub signed out, Settings > Code hosting shows
  "Sign in once. No keys to make." and a "Connect GitHub" link. → Keep the existing `Today` block when no
  connected GitHub connection exists.

## 3. Options compared

**A. Where the line opens the questions**

| Option | For | Against |
|---|---|---|
| A1. Every line opens the questions in place (inline dialog on each surface) | One click | Questions rendered on 4 to 5 surfaces; tile and setup page would need a dialog plus the workstation data |
| A2. Lines on surfaces that already hold the card (Workstations panel, Settings) open in place; the Integrations tile and the setup page **link to Settings > Code hosting** with the computer named (`/settings/code?github=<workstationId>`) | One home for "change it later" (req. 5); matches GWP-810 ("the one place to connect, change and disconnect code hosts") and GWP-813 (old setup places link to Code hosting); still one copy of the questions | One extra page load from the tile or setup page |

**Choice: A2.**

**B. What Skip does**

| Option | For | Against |
|---|---|---|
| B1. Skip sends nothing; it only closes the questions | Cannot widen access; never blocks; the runner already stored the safe default as unconfirmed at sign-in (GWP-807 req. 2) | Nothing |
| B2. Skip posts the default with `confirmed: false` | Explicit | A second write path; risks overwriting a confirmed choice on re-sign-in (GWP-807 req. 6) |

**Choice: B1.**

**C. Hiding the line after Finish**

The confirmed flag arrives with the runner's next report (seconds). Hide the line at once with a local `saved` flag
in the component that saved, and let the next report confirm it. If the runner refuses the change, the line comes
back the next time the component mounts. The toast already says "this updates in a moment".

## 4. Design

### 4.1 Helpers: `apps/web/src/lib/integrations.ts` (add; do not change `needsAttention`)

```ts
import type { GitConnection } from '@aom/shared';

/** The GitHub sign-in on a computer whose two answers (where the team may work, where new repositories go) were never
 *  confirmed: a skipped question, or a connection older than the confirmed state. Needs the access facts. */
export const githubAccessUnconfirmed = (c: GitConnection | undefined): boolean =>
  !!c && c.provider === 'github' && c.state === 'connected' && !!c.access && c.access.confirmed !== true;

/** Settings > Code hosting with one computer's GitHub questions open. */
export const githubAccessLink = (workstationId: string): string =>
  `/settings/code?github=${encodeURIComponent(workstationId)}`;
```

* Without access facts (an old runner without the private record), the questions cannot be shown, so there is no line.
* `access.confirmed` absent means "not confirmed" (GWP-807 req. 4).

Optional small hook (put it in `api/queries/workstations.ts` or next to `connectionOf`):

```ts
/** The GitHub connection one computer reports for a host (case-insensitive; '' or undefined = the connected one). */
export function githubConnectionOf(w: WorkstationDto | undefined, host?: string): GitConnection | undefined
```

### 4.2 Shared words: `components/github/words.ts` (new; or constants at the top of GitHubAccessCard.tsx)

```ts
export const GITHUB_ACCESS_WORDS = {
  confirmLine: 'Choose where the team may work',          // the line (card wording)
  confirmHint: 'Until you choose, Guildwise keeps to only repositories it creates, in your personal account.',
  skip: 'Skip for now',                                    // design uses "Skip for now" for optional steps
  waiting: (computer: string) => `Getting your GitHub accounts from ${computer}…`,
  keepsTo: 'Guildwise keeps to',                           // s-06-code
  newRepos: 'New repositories',                            // s-06-code
  newReposValue: (owner: string) => `Private, in ${owner}`,// s-06-code
  commitsAs: 'Commits appear as',                          // s-06-code
  keys: 'Keys', keysNone: 'None.',                         // s-06-code
  change: 'Change',                                        // s-06-code
  signedIn: (computer: string) => `Signed in on ${computer} with GitHub’s own sign-in tool.`, // s-06-code
} as const;
```

### 4.3 `GitHubAccessCard.tsx`: small additive change, still the only copy of the questions

New optional props, all off by default so today's callers and the E2E specs are unchanged:

```ts
{
  workstationId: string; host: string; access: GitHubAccessFacts;
  /** Shows "Skip for now" next to Finish (after a sign-in). Sends nothing: the safe default stays, unconfirmed. */
  onSkip?: () => void;
  /** Called after Finish was accepted (the request went to the computer). */
  onSaved?: () => void;
}
```

* Finish `onSuccess`: keep the toast, then call `onSaved?.()`.
* Finish sends both answers: `limit` always, and `defaultOwner` when there is an owner (as today). If GWP-807 adds
  an explicit confirm field to `GitHubAccessPayload` (for example `confirm: true`), send it here, the one save path.
  If GWP-807 confirms on any save of `limit` + `defaultOwner`, change nothing (see Assumptions).
* Skip button: `<Button size="sm" variant="ghost" data-testid="github-access-skip" onClick={onSkip}>Skip for now</Button>`.
  It never calls `set.mutate`.
* `id`/`ref` for scrolling: give the root `div` a `ref` or `id={`github-access-${workstationId}`}` so a line can
  `scrollIntoView` it.

### 4.4 `GitHubConfirmLine` (new, `components/github/GitHubConfirmLine.tsx`)

One look for the line everywhere: an amber badge-style marker and the words as a button **or** a link.

```tsx
export function GitHubConfirmLine(props: { onClick: () => void } | { to: string }) // data-testid="github-confirm-line"
```

Renders "Choose where the team may work" (plus `confirmHint` in small muted text where there is room).

### 4.5 After every sign-in: `GitHubAfterSignIn` (new, `components/github/GitHubAfterSignIn.tsx`)

The step shown straight after a sign-in succeeds. Used by the Integrations dialog (and its logic mirrored inline in
`GitHubConnect`, which already receives `c` from its parent):

```tsx
export function GitHubAfterSignIn({ workstationId, workstationName, host, onDone }: {...}) {
  const ws = useWorkstations();            // polled every 5 s
  const recheck = useRecheckGit();         // ask once so the access facts arrive quickly
  useEffect(() => { recheck.mutate(workstationId) }, [workstationId]); // biome-ignore exhaustive deps, as GitHubConnect
  const c = githubConnectionOf(ws.data?.find((w) => w.id === workstationId), host);
  if (!c?.access) return (<div data-testid="github-after-sign-in"> {waiting(workstationName)} <Skip onClick={onDone}/> </div>);
  return (
    <div data-testid="github-after-sign-in">
      <GitHubAccessCard workstationId={workstationId} host={c.host} access={c.access} onSkip={onDone} onSaved={onDone} />
    </div>
  );
}
```

* Shown **every** time a sign-in succeeds, also when the connection was already confirmed (re-sign-in). The card is
  prefilled with the current answers. Skip then changes nothing, so a confirmed choice stays confirmed (GWP-807 req. 6).
* Never blocks: Skip and the dialog's own Close both leave, and nothing is sent.

### 4.6 `GitHubConnect.tsx` (Workstations page → Git hosts → GitHub)

Connected view (`connected`):

* `const justSignedIn = done;` (the sign-in finished in this component).
* `const [asking, setAsking] = useState(true)`; `const [saved, setSaved] = useState(false)`.
* `const unconfirmed = githubAccessUnconfirmed(c) && !saved`.
* If `justSignedIn && !c?.access`: render the waiting line (`waiting(w.name)`) with "Skip for now" (sets
  `asking=false`).
* If `unconfirmed && !asking`: render `<GitHubConfirmLine onClick={() => setAsking(true)} />`.
* If `c?.access && asking`: render `GitHubAccessCard` as today, plus `onSkip={justSignedIn ? () => setAsking(false) : undefined}`
  and `onSaved={() => setSaved(true)}`. **The card does not close after Finish** (E2E saves twice in a row).
* If `unconfirmed && asking` and not just signed in (Manage on an old, unconfirmed connection): show the line as a
  heading-style notice above the card (no click needed; the questions are already there). This covers AC 3 on this
  surface.

`GitConnectionsPanel` (`components/GitConnections.tsx:352`), GitHub row: when `githubAccessUnconfirmed(c)`, render
`<GitHubConfirmLine onClick={() => setOpen('github')} />` beside the badge, so the line shows while the panel is
collapsed. Opening shows the card (as Manage does today).

### 4.7 Integrations page (`ConnectDialog.tsx`, `SignInSession.tsx`, `IntegrationTile.tsx`)

* `SignInSession`: new optional prop `connectedExtra?: React.ReactNode`, rendered under the "Connected" callout when
  `state === 'connected'`. The Close button stays (closing = skip).
* `ConnectDialog`: when `kind.id === 'github'`, pass
  `connectedExtra={<GitHubAfterSignIn workstationId={ctx.workstationId} workstationName={ctx.workstationName} host={instance || 'github.com'} onDone={() => onOpenChange(false)} />}`.
  In the token branch (`rState === 'done'`), render the same component under the success callout for GitHub.
* `IntegrationTile`: when `kind.id === 'github' && connected`, render a small child
  `<GitHubTileConfirm workstationId={ctx.workstationId} host={instance} />`. It reads `useWorkstations` and shows
  `<GitHubConfirmLine to={githubAccessLink(workstationId)} />` when unconfirmed. Keep the hook inside the child so the
  other tiles do not fetch.

### 4.8 Setup page: `RepoSetupStatus.tsx` (rendered by `pages/ProjectSettings.tsx:375`)

* New child `GitHubSetupLink({ repo })`. It runs for a GitHub repository only
  (`(repo.forge ?? detectForgeKind(repo.remoteUrl)) === 'github'`). It reads `useWorkstations()`. The candidate
  computers are those of `repo.setup` rows. When there are none, it uses the same rule as `RepoProviderControl`
  (`list.find((w) => w.connected) ?? list[0]`). For the first candidate with `githubAccessUnconfirmed(connectionOf(w, 'github'))`
  it renders
  `<GitHubConfirmLine to={githubAccessLink(w.id)} />` with `data-testid={`repo-setup-github-confirm-${repo.name}`}`
  (the line inside, `github-confirm-line`).
* `RepoSetupStatus` today returns `null` when `rows.length === 0`. Render the link **before** that early return (wrap
  in a fragment), so a repository that is not set up yet still gets the link.
* No `ProjectSettings.tsx` change is needed (it already renders `RepoSetupStatus` for `traits.usesRepos`).

### 4.9 Settings > Code hosting: `pages/settings/SettingsSections.tsx` `SettingsCode`

Data: `useWorkstations()`. For each workstation with a connected GitHub connection that has `access`, render
`<GitHubAccessSummary w={w} c={c} initialOpen={search.get('github') === w.id} />` (new,
`components/github/GitHubAccessSummary.tsx`), worded as s-06-code:

```text
GitHub · {account}                                   [Connected]
Signed in on {computer} with GitHub’s own sign-in tool.
(when unconfirmed) ▲ Choose where the team may work      ← GitHubConfirmLine, opens the questions
Guildwise keeps to   {GITHUB_LIMIT_LABELS[mode]}  Change ← opens the questions
New repositories     Private, in {defaultOwner ?? owners[0]}
Commits appear as    {commitAs.name}
Keys                 None.
[GitHubAccessCard, when open; onSaved: close + saved=true; onSkip not passed]
```

* `initialOpen` (from `?github=<workstationId>`) opens that computer's questions and scrolls them into view.
* Saving: `onSaved` → `setOpen(false); setSaved(true)`, so the line goes away at once (and stays away with the next report).
* If no computer has a connected GitHub sign-in, keep today's `Today` block ("Sign in once. No keys to make." +
  "Connect GitHub"); the settings-health E2E relies on it. Keep the `Frame` header as it is.
* Disconnect and the per-computer status for other hosts belong to GWP-810 (see Risks). Do not add them here.

### 4.10 Files

| File | Change |
|---|---|
| `apps/web/src/lib/integrations.ts` | add `githubAccessUnconfirmed`, `githubAccessLink` |
| `apps/web/src/components/github/words.ts` (new) | the words in §4.2 |
| `apps/web/src/components/github/GitHubAccessCard.tsx` | `onSkip`, `onSaved`, confirm field if GWP-807 needs one |
| `apps/web/src/components/github/GitHubConfirmLine.tsx` (new) | the line |
| `apps/web/src/components/github/GitHubAfterSignIn.tsx` (new) | the after-sign-in step (Integrations dialog) |
| `apps/web/src/components/github/GitHubAccessSummary.tsx` (new) | s-06-code summary + line + Change → card |
| `apps/web/src/components/github/GitHubConnect.tsx` | after-sign-in step, line, Skip |
| `apps/web/src/components/GitConnections.tsx` | line in the collapsed GitHub row |
| `apps/web/src/components/integrations/SignInSession.tsx` | `connectedExtra` prop |
| `apps/web/src/components/integrations/ConnectDialog.tsx` | pass `GitHubAfterSignIn` for GitHub (device and token) |
| `apps/web/src/components/integrations/IntegrationTile.tsx` | line (link) on the GitHub tile |
| `apps/web/src/components/RepoSetupStatus.tsx` | setup-page link |
| `apps/web/src/pages/settings/SettingsSections.tsx` | `SettingsCode` lists GitHub connections with `GitHubAccessSummary` |
| `apps/web/src/mocks/handlers.ts` | (optional) give the mock GitHub connection `access` so the dev mock shows the line |
| tests (below) | |

Not touched: the runner, the server, `packages/shared` (GWP-807 owns the schema), `needsAttention`, the E2E specs.

## 5. Tests (apps/web/src/test, vitest + Testing Library; run `pnpm --filter web test` style with a hang limit)

`github-connect.test.tsx` (extend; the fetch stub already exists, so add a `/workstations` answer where needed):

1. **Questions after sign-in (Workstations panel):** existing flow to `connected`, then re-render with `c` holding
   `access` (or render `GitHubConnect` with `c` and drive `done`). Expect `github-access` visible and
   `github-access-skip` present. (AC 1)
2. **Skip shows the line:** click `github-access-skip` → `github-access` gone, `github-confirm-line` has
   "Choose where the team may work". No POST to `/github-access` was made. (AC 2, "skip never widens")
3. **Old unconfirmed connection shows the line:** render `GitConnectionsPanel` (or `GitHubConnect`) with a connected
   `c` whose `access` has no `confirmed` → `github-confirm-line` visible. With `confirmed: true` → absent. (AC 3)
4. **Questions after sign-in (Integrations dialog):** render `ConnectDialog` for the `github` kind with a
   `resumeSessionId` whose request is `connected`, and `/workstations` answering a GitHub connection with `access`.
   Expect `github-after-sign-in` with `github-access`, and closing via Skip calls `onOpenChange(false)`. Also the
   waiting text while `/workstations` has no access yet. (AC 1)
5. **Existing test** "sends the limit and the default owner": keep it. Add the confirm field to the expected body
   only if GWP-807 adds one.

`repo-setup.test.tsx` (extend; wrap in `MemoryRouter`, stub `fetch` for `/workstations`):

6. **Setup link when unconfirmed:** a GitHub repo whose setup row's workstation reports an unconfirmed GitHub
   connection → `repo-setup-github-confirm-app` with a link to `/settings/code?github=<id>`. (AC 4)
7. **No link when confirmed** (and no link for a non-GitHub remote). Keep the "nothing when there is no setup"
   assertion true for a confirmed or absent connection. (AC 4)

`settings-code.test.tsx` (new) or extend an existing settings test:

8. **Settings shows current answers and saving removes the line:** `/workstations` returns an unconfirmed
   connection (mode `created`, owners `[sam, org]`). Expect the s-06 rows ("Guildwise keeps to", "Only repositories
   Guildwise creates", "Private, in sam") and `github-confirm-line`. Click it → `github-access` shows the current
   answers (radio `created` checked, owner `sam`). Change both, click `github-access-save` → POST body has both
   answers. `github-confirm-line` is gone. (AC 5, "line gone after saving")
9. **Deep link** `?github=<id>` opens the questions on arrival.

AC 6 (component tests cover the points) is met by tests 1 to 8.

## 6. Acceptance criteria → design

| AC | Where |
|---|---|
| After every browser sign-in both questions show before the flow ends | §2.3 table; §4.5 (Integrations dialog, device + token); §4.6 (Workstations panel). Project setup and the hub reach the Integrations dialog. |
| Skip keeps the safe default and shows the line | §3 B1 (no request); §4.3 `onSkip`; §4.6 line after skip |
| Old unconfirmed connection shows the line | §4.1 (`confirmed` absent = unconfirmed); lines in §4.6, §4.7, §4.9 |
| Setup page links to the questions while unconfirmed | §4.8 |
| Settings > Code hosting shows both questions with current answers, can change, saving removes the line | §4.9 |
| Component tests | §5 |

## 7. Assumptions about unlanded dependencies (GWP-807)

1. `GitHubAccessFactsSchema` gains an optional boolean, named `confirmed` here. When it is absent, the connection reads
   as not confirmed. It reaches the web on `WorkstationDto.git.connections[].access` (the data the web already reads).
   *If the name or place differs,* change only `githubAccessUnconfirmed` (§4.1) and the test fixtures.
2. Confirmed is per (workstation, host) connection, not per workstation. *If it is per workstation,* the helper reads
   it from the workstation instead; the UI is unchanged.
3. Saving through the existing `POST /workstations/:id/github-access` with both `limit` and `defaultOwner` confirms,
   also when the answers are the same (GWP-807 req. 3). *If GWP-807 needs an explicit flag* (for example
   `confirm: true`), add it in `GitHubAccessCard`'s Finish only (one save path).
4. A sign-in that does not ask stores the safe default as unconfirmed on the runner, and a re-sign-in keeps a confirmed
   choice (GWP-807 req. 2 and 6). This is why Skip sends nothing. *If a re-sign-in reset the flag,* the line would
   come back after every re-sign-in (a GWP-807 bug, not a GWP-808 change).

## 8. Risks and overlaps

* **GWP-810** (Settings > Code hosting, per-computer status, Disconnect) rewrites `SettingsCode`. Keep this card's
  Settings work inside the self-contained `GitHubAccessSummary` and a thin `SettingsCode` loop, so whichever lands
  second only moves the `<GitHubAccessSummary>` element into the other card's GitHub block. Do not add Disconnect
  here.
* **GWP-813** may take GitHub off the Integrations page later. The tile line and the dialog step then go with it, and
  Settings stays the home.
* **E2E**: the Manage panel must keep showing `github-access` without a click and keep it after Finish (§2.5).
  New E2E coverage (sign in → skip → line → confirm from Settings) is the tester's work. The stand-in in
  `github-signin.spec.ts` `githubConnection()` would then pass the record's confirmed flag through, once GWP-807 names it.
* **Not in this card:** terminal and installer (GWP-809); counting unconfirmed connections in the Integrations
  chooser or the setup hub (server side). A follow-up can add a hub line if the owner wants it.
* Size: about 250 to 350 changed lines across 12 files plus tests. It is recorded as large.
