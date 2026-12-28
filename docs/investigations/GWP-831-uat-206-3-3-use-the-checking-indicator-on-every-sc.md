# GWP-831: the "Checking" indicator on every screen that waits for the computer

Design for UAT card 206, part 3 of 3. Scope: `apps/web` only. Base: `development` at `360eca71d`. Builds on GWP-830
(the shared `CheckingIndicator`, wording file and time-out constant), which has not landed yet. See §8.

## 1. Question

Several screens send a request to a computer (or, through it, to a code host or AI provider) and then show either nothing
or a success toast ("Asked the workstation; this updates in a moment") before the computer has answered. How do we:

1. show the shared indicator ("Checking…" or a fitting verb) on each listed screen from the click until the answer;
2. show the success text only after the answer;
3. after the shared time-out say that the computer has not answered yet and offer "Try again" (a late answer still
   updates the page);
4. remove each screen's own spinner;
5. keep reduced motion and screen-reader announcements correct everywhere;

without changing the runner or the server, and with steady layouts?

## 2. Findings: what each listed screen waits for and how the answer can be seen

Every listed wait can already be observed from the web. No screen needs a server or runner change. Two kinds of answer
exist:

- **Request answers.** The POST returns a request id, and a GET returns its state until it reaches an end state. This
  applies to integration requests (`useIntegrationRequest`, end states `done|connected|failed|cancelled|expired`; the
  server expires them after 10 min, `REQUEST_TTL_MS`) and to the repository picker (`forge_repo_lists`, states
  `pending|done|failed`, **no expiry**).
- **Report answers.** The POST returns only `{ ok: true }` (202). The answer is the computer's next report, and the web
  sees it when a stored report stamp changes:
  - `workstation.git.checkedAt`: **server** receive time, written by `applyGitReport` (`apps/server/src/commands/forges.ts:45`)
    on every `git.report`. The runner sends a **forced** git report after `git.status` (recheck), after `git.ssh` (also when
    the action throws) and after a successful `github.access` (`apps/runner/src/runner.ts:7690-7727`).
  - `repo sync.checkedAt`: runner time, stored with the `repo.sync` result. It is compared only for *change* (`!==`), never
    for order, so clock skew does not matter.

| # | Screen (file) | Action | Answer today seen by | What it shows today |
|---|---|---|---|---|
| A | Git hosts "Check again" (`components/GitConnections.tsx` `ConnectHelper`, l.144; also in `RepoProviderControl`) | POST `/workstations/:id/git/recheck` | `git.checkedAt` changes | Button busy for the POST only, then "Asked the workstation; this updates in a moment." No indicator. |
| B | GitHub access "Finish" (`components/github/GitHubAccessCard.tsx` l.119; used in `GitHubConnect`, `GitHubAfterSignIn`, `GitHubAccessSummary`) | POST `/workstations/:id/github-access` | `git.checkedAt` changes; `connection.access` holds the new facts | Toast "Asked the workstation; this updates in a moment" at POST success. |
| C | GitHub "Disconnect" (`GitHubConnect.tsx` l.197) | POST `.../integrations/remove`, which returns a request id | request reaches an end state, then `git` report | Toast at POST success. The request id is thrown away. |
| D | GitHub access "after sign-in" waits (`GitHubConnect.tsx` l.163 `github-access-waiting`; `GitHubAfterSignIn.tsx` `github-after-sign-in-waiting`) | recheck after sign-in | `connection.access` appears | Plain text "Getting your GitHub accounts from X…", which waits for ever. |
| E | SSH (`GitConnections.tsx` `SshPanel`: "Save and create key"/"Save", "Check SSH"; `components/settings/CodeHosting.tsx` `SshBody`: "Stop using SSH") | POST `/workstations/:id/git/ssh` | `git.checkedAt` changes; `ssh.check` / `ssh.publicKey` | Toast at POST success; the badge changes later without any sign of activity. |
| F | Repository sync "Sync now" (`components/RepoSync.tsx` `RepoSyncLine`; used in `ProjectSettings.tsx:399`, `WorkstationCard.tsx:393`) | POST `/workstations/:id/repos/:repoId/sync` | the line's `sync.checkedAt` changes | Toast "Asked the runner to sync". |
| G | Repository list (`api/queries/forges.ts` `useRepoPicker`; `AddRepoForm.tsx` "List repositories", `GitHubAccessCard.tsx` "Repositories I choose") | POST `/git/repos`, which returns a requestId; poll every 1.5 s | `state !== 'pending'` | AddRepoForm: Button `loading` spinner. Access card: plain "Asking GitHub…". It polls for ever (no expiry). |
| H | GitHub sign-in: `GitHubConnect.tsx` waiting block; Integrations `ConnectDialog.tsx` + `SignInSession.tsx` (all hosts, incl. GitHub); `ConnectDialog` sealed token connect | sessions / connect | request states `starting/pending` (computer), `awaiting_user/awaiting_code` (the person), `completing` (computer) | Plain texts "Preparing the sign-in on X...", "Waiting for GitHub…", "Sent. Waiting for the workstation...", "Checking with X...". Token connect: Button `loading` + "Checking with X...". |
| I | Integration test (`components/integrations/IntegrationTile.tsx` "Test"/"Remove") | POST `.../test` (`useTestIntegration`) or `.../remove`, which return a request id | request end state | Nothing between click and POST response (`actionBusy` needs the id). Then plain "Checking with X...". The result line is `role=status`. |
| J | Making a main account (`pages/ai-signin/AiSignIn.tsx`: `Installing`, `Browser`, `KeyDialog`; `components/ai-capacity/AccountCapacity.tsx` "not reported yet") | install / session / sealed key | request states; capacity account appears | Three own `Loader2 animate-spin` marks with no reduced-motion class. Capacity: a `Skeleton` for ever. |

Other facts:

- `useWorkstations()` already refetches every 5 s, and `useWorkstationIntegrations` every 15 s. The mutations add
  staggered invalidations (1.5/4/8 s). While a wait is open, the hook below adds a 2 s poll so the answer shows
  "within a few seconds".
- The integration session server refuses a second session for the same kind and instance while one is live
  (`session_busy`). Cancel sets `cancelled` on the server at once (`integrations.ts:839`). So a "Try again" on a stuck
  sign-in must **cancel, then begin**.
- A refused `github.access` (bad owner) throws in the runner **before** the forced report
  (`runner.ts:7703`). The web then sees no answer and shows the time-out. That is honest ("has not answered") but not
  precise. See §7 and the follow-up.
- `Button loading` draws its own `Loader2 animate-spin` (`components/ui/Button.tsx:46`). On a listed screen that would be a
  second moving mark next to the indicator.
- E2E texts that must survive: `github-signin.spec.ts:407` expects "Waiting for GitHub…" inside `github-waiting`.
  `ai-signin.spec.ts:143` expects `getByText('Waiting for Claude…')`, which must match exactly one element.
  `github-signin.spec.ts:262/477/507/516` click `github-access-save` twice in a row. Playwright waits for the button to be
  enabled, so disabling it while waiting is fine. `github-signin.spec.ts:760` uses the button name "Save and create key".
  The design keeps all of these, so **no E2E spec change is needed**.
- Tests: `github-connect.test.tsx`, `github-confirm.test.tsx` (asserts the "Getting your GitHub accounts from Desk…"
  text), `forge-hosts.test.tsx` (SSH, picker), `integrations.test.tsx` (tile, stepper), `ai-signin.test.tsx`,
  `shift-stop-sync.test.tsx`. All use `fetch` stubs, not the MSW mocks.
- Mocks: `mocks/handlers.ts:157-185` answer `git/recheck` and `git/repos` at once. There are no integrations handlers.

## 3. Options

| Option | Verdict |
|---|---|
| A. Patch each screen by hand (local timers and texts) | Eight copies of the same timer and race logic. The 2/3 rules ("success only after the answer", time-out, a late answer still counts) would drift. Rejected. |
| B. A server "command status" endpoint (POST returns the runner command id, GET its status) | Cleanest single rule for all report waits and precise for refusals. But it changes the server, and the card is web only. Kept as a follow-up suggestion (§7). |
| **C. Two small generic hooks on top of GWP-830's indicator and constant, plus one shared status component (chosen)** | `useWaitTimeout(key)` for multi-phase flows, `useAnswerWait({ stamp \| done, poll })` for click-started waits, and `<WaitStatus>` renders the indicator, the no-answer text and Try again the same way everywhere. Web only. Each screen supplies just "what is the answer" and "what does Try again do". |

## 4. Design

### 4.1 Shared pieces

**Constants (one definition).** GWP-830 defines `CHECK_ANSWER_TIMEOUT_MS = 60_000` and `CHECK_POLL_MS = 2_000` in
`components/health/checkRun.ts`. Move both into the new `lib/useAnswerWait.ts` and re-export them from `checkRun.ts`
(`export { CHECK_ANSWER_TIMEOUT_MS, CHECK_POLL_MS } from '../../lib/useAnswerWait.ts'`). That keeps one constant and
keeps `lib` from importing `components`. If GWP-830 landed them elsewhere, keep its place and import from there. The rule
is one definition.

**`lib/useAnswerWait.ts` (new):**

```ts
export const CHECK_ANSWER_TIMEOUT_MS = 60_000; // moved from components/health/checkRun.ts (GWP-830)
export const CHECK_POLL_MS = 2_000;

/** True once `key` has stayed the same non-null value for `ms` (browser clock). A new key (another phase, a retry
 *  counter) starts a new wait; null stops waiting. For flows whose phases come from the server (sign-in sessions). */
export function useWaitTimeout(key: string | null, ms = CHECK_ANSWER_TIMEOUT_MS): boolean {
  const [late, setLate] = useState<string | null>(null);
  useEffect(() => {
    if (key === null) return;
    const t = setTimeout(() => setLate(key), ms);
    return () => clearTimeout(t);
  }, [key, ms]);
  return key !== null && late === key;
}

export type WaitPhase = 'idle' | 'waiting' | 'answered' | 'no_answer';

/**
 * A wait the user started with a click. The answer is either a report stamp that changed since start() (`stamp`: server
 * or runner time string; compared with !==, never ordered) or an end state of the request this wait owns (`done`).
 * After CHECK_ANSWER_TIMEOUT_MS it turns 'no_answer' but keeps watching: a late answer still turns it 'answered'.
 * `poll` is called every CHECK_POLL_MS while 'waiting' (refetch whatever carries the answer).
 */
export function useAnswerWait(opts: { stamp?: string | null; done?: boolean; poll?: () => void }): {
  phase: WaitPhase;
  start(): void;   // ignored while 'waiting' (no second request); snapshots `stamp`
  cancel(): void;  // the POST failed: back to 'idle' (the caller shows the error)
};
```

Implementation notes for the builder:

- `start()` stores `before = latest stamp` (read it through a ref, not the render closure) and a run counter `n`. Then it
  sets `waiting`. The time-out is `useWaitTimeout(phase === 'waiting' ? \`run:${n}\` : null)`, and a `true` result moves
  `waiting` to `no_answer`.
- Answered: `(opts.stamp !== undefined && opts.stamp !== before) || opts.done === true`, checked in an effect while
  `waiting` or `no_answer`.
- **Trap (request waits):** `done` must belong to *this* wait's request. The caller clears its request id in the same
  click that calls `start()`, so `done` from the previous request cannot end the new wait at once. A test covers this.
- `poll` uses `setInterval(CHECK_POLL_MS)` only while `waiting` and only while the document is visible. After
  `no_answer` the page's normal polling (5 s workstations, 1–1.5 s requests) keeps watching.
- "Try again" calls `start()` again. That is allowed from `no_answer`, `answered` and `idle`.

**`components/ui/WaitStatus.tsx` (new, next to `Button.tsx`):** the one way a listed screen renders a wait.

```tsx
/** Always mounted where a wait can happen, so screen readers hear the start and the end once (role=status, polite). */
export function WaitStatus({ phase, label, computer, answered, onTryAgain, className, 'data-testid': id }: {
  phase: WaitPhase | 'idle';        // from useAnswerWait, or derived (waiting/no_answer) in session flows
  label: string;                    // "Checking…", "Syncing…", "Waiting for GitHub…" …
  computer?: string;                // names who did not answer; falls back to HEALTH_WORDS.notAnswered
  answered?: string | null;         // success text, rendered only in 'answered'
  onTryAgain?: () => void;
  className?: string; 'data-testid'?: string;
}) {
  return (
    <span role="status" aria-live="polite" data-testid={id} data-phase={phase}
      className={cx('inline-flex min-h-6 flex-wrap items-center gap-2 text-sm', className)}>
      {phase === 'waiting' && <CheckingIndicator announce={false} label={label} />}
      {phase === 'no_answer' && (<>
        <span className="text-warning-soft-fg">{computer ? WAIT_WORDS.notAnsweredBy(computer) : HEALTH_WORDS.notAnswered}</span>
        {onTryAgain && <Button size="sm" variant="secondary" onClick={onTryAgain}>{HEALTH_WORDS.tryAgain}</Button>}
      </>)}
      {phase === 'answered' && answered && <span className="text-muted">{answered}</span>}
    </span>
  );
}
```

- `CheckingIndicator` (GWP-830) gives the moving mark, the word, and stillness under `prefers-reduced-motion`. Here it is
  `announce={false}` because the `WaitStatus` span is the live region. Put `aria-busy={phase === 'waiting'}` on the region
  being updated (the card or row), as GWP-830 does.
- Steady layout: `min-h-6` and inline placement in the action row, so the button row does not jump. Where a screen
  already had a waiting line (sign-in blocks), the `WaitStatus` takes that line's place.
- The label is rendered **once** (no sr-only copy), so `getByText('Waiting for Claude…')` still finds one element.

**Words.** GWP-830 uses `components/health/words.ts`. Add one more object there, `WAIT_WORDS` ("not drawn", like its
neighbours). Reuse `HEALTH_WORDS.checking`, `notAnswered`, `tryAgain` from 2/3.

```ts
export const WAIT_WORDS = {
  notAnsweredBy: (computer: string) => `${computer} has not answered yet.`,
  checkedNow: 'Checked just now.',
  savedOn: (computer: string) => `Saved on ${computer}.`,
  notTaken: (computer: string) => `${computer} did not take the change.`,
  saving: 'Saving…',
  syncing: 'Syncing…',
  signingOut: 'Signing out…',
  signingIn: 'Signing in…',
  testing: (what: string) => `Testing with ${what}…`,
  removing: 'Removing…',
  asking: (host: string) => `Asking ${host}…`,
} as const;
```

Existing screen words stay where they are and become indicator labels: "Preparing the sign-in on X…", "Waiting for
GitHub…", `G.waiting(name)`, `DRAWN.waitingFor(p)`, `UNDRAWN.installing(...)`. That leaves no churn in the drawn words and
no E2E change.

**Buttons on listed screens.** The button that started a wait gets `disabled={phase === 'waiting'}` instead of
`loading=`, so the only moving mark is the indicator and a second click cannot send a second request. Remove the
"Asked the workstation / Asked the computer / Asked the runner to sync" toasts on the listed screens. They are success
messages sent before the answer.

### 4.2 Per screen

Throughout: *label* is what the indicator says; *answer* is the rule that ends the wait; *success* is the text shown
only after the answer; *Try again* is the retry action. The time-out is always `CHECK_ANSWER_TIMEOUT_MS` from the click
(or from the start of a computer phase), except for the two person-or-long waits named in 4.2.H/J.

**A. Git "Check again" (`ConnectHelper`).**
`stamp = w.git?.checkedAt` of `workstationId` (read with `useWorkstations()`. Add a tiny helper
`gitStampOf(list, id)` in `GitConnections.tsx`). `poll = () => qc.invalidateQueries({ queryKey: ['workstations'] })`.
Click: `wait.start(); recheck.mutate(id, { onError: wait.cancel })`.
Label `HEALTH_WORDS.checking`. Success `WAIT_WORDS.checkedNow`. The badge (`ConnectionBadge`) shows the result. Try
again = the same click. Replace the "Asked the workstation…" span with `<WaitStatus data-testid={\`git-check-status-${provider}\`}>`.
The workstation name for "has not answered": `ConnectHelper` gets an optional `workstationName` prop (callers
`GitConnectionsPanel` and `RepoProviderControl` pass it). Without it, the generic sentence is used.

**B. GitHub access "Finish" (`GitHubAccessCard`).**
Stamp = `git.checkedAt` of `workstationId` (same helper). Poll as A. Keep `onSaved` at POST success as today. It only
hides the "Choose where the team may work" prompt and claims nothing; the E2E at `github-signin.spec.ts:482` relies on it.
On answer, compare the reported `access` with what was sent (`limit.mode`, chosen repos, `defaultOwner`):
- equal: success `WAIT_WORDS.savedOn(computerName)`;
- different: `WAIT_WORDS.notTaken(computerName)` + Try again (no success text).
The card needs the computer name: add an optional `workstationName` prop (all three callers have it: `GitHubConnect` `w.name`,
`GitHubAfterSignIn` `workstationName`, `GitHubAccessSummary` `w.name`). Label `WAIT_WORDS.saving`.
`data-testid="github-access-status"`. Finish is disabled while waiting.
**Trap:** `GitHubAccessSummary` closes the card in `onSaved` (`setOpen(false)`), which would unmount the indicator
before the answer arrives. `GitHubAfterSignIn` also calls `onDone` from `onSaved`, which closes the dialog. Add an
`onAnswered?: () => void` prop that the card calls once the answer matched. The summary keeps `setSaved(true)` in
`onSaved` and moves `setOpen(false)` to `onAnswered`. `GitHubAfterSignIn` passes `onDone` as `onAnswered`, not as
`onSaved`. Check `github-confirm.test.tsx` and the `/settings/code` E2E steps (`github-signin.spec.ts:470-490`): the
confirm line still goes at `onSaved`.

**C. GitHub "Disconnect" (`GitHubConnect` connected block).**
Keep the remove request id: `remove.mutate(..., { onSuccess: r => setRemoveId(r.id) })`, and watch it with
`useIntegrationRequest(w.id, removeId)`. `done = isRequestTerminal(state)`. Clear `removeId` in the click that calls
`start()`. On `done`: `recheck.mutate(w.id)` as today. The card turns to `github-empty` when the report says
not connected. A `failed`/`expired` end shows the request error (red) instead of success. Label `WAIT_WORDS.signingOut`.
Drop the toast.

**D. "Getting your GitHub accounts from X…" (`GitHubConnect` l.163, `GitHubAfterSignIn`).**
This wait starts by itself (no click). Use `useWaitTimeout(waiting ? \`access:${w.id}:${retry}\` : null)`, where
`waiting = done && !c?.access`. Render `<WaitStatus phase={late ? 'no_answer' : 'waiting'} label={G.waiting(name)} …>`.
The label keeps the existing words, so `github-confirm.test.tsx` text assertions still hold; keep the test ids on the wrapper.
Try again = `recheck.mutate(id)` and `retry++`. Skip stays.

**E. SSH (`SshPanel`, `CodeHosting` `SshBody` stop).**
One `useAnswerWait` per panel with stamp = `git.checkedAt`, plus a `what` state (`'save' | 'check'`) so the label and
the success text fit: save/prepare uses `WAIT_WORDS.saving` and `WAIT_WORDS.savedOn(w.name)` (the public key or the badge
appears); check uses `HEALTH_WORDS.checking` and `WAIT_WORDS.checkedNow` (the `SSH_CHECK_LABELS` badge is the result). Both
buttons are disabled while waiting. The runner reports even when the SSH action throws, so a failed check is still an
answer (the badge shows the reason). `SshBody` "Stop using SSH": the same hook in `SshBody`. Drop the
`pending` prop of the confirm dialog (it closes on confirm) and the toast.
`data-testid={\`ssh-status-${provider}\`}`.

**F. Repository sync (`RepoSyncLine`).**
`stamp = sync?.checkedAt`. Poll = invalidate `['workstations']` and `['project']` (the same keys `useSyncNow` uses).
Label `WAIT_WORDS.syncing`. Success `WAIT_WORDS.checkedNow`: the badges say whether it moved, so "synced" would be wrong
for a skip. Try again = the same click. The server reuses a pending `repo.sync` for the same repository
(`repo-sync.ts:118`), so a Try again never queues a second sync. Drop the toast; "Sync now" is disabled while waiting.
`data-testid="repo-sync-status"`. Note: `RepoSyncLine` returns `null` before the first check. That is unchanged.

**G. Repository list (`useRepoPicker`).**
Extend the hook (one place for both callers). Return `{ start, result, phase, retry }`:
`waiting = start.isPending || result?.state === 'pending'`, and the time-out is
`useWaitTimeout(waiting ? (requestId ?? \`post:${clicks}\`) : null)`. Then the phase is
`waiting | no_answer | answered (state done|failed) | idle`. `retry()` = `start.mutate(lastSearch)`, which gives a new
requestId and a new wait. Keep polling the old request after the time-out (a late list still shows) by leaving
`refetchInterval` as is.
- `AddRepoForm`: "List repositories" button `disabled` (not `loading`) while waiting; `<WaitStatus label={WAIT_WORDS.asking(FORGE_LABELS[pickProvider])} computer={ws.name} …>` under the button row, `data-testid="repo-picker-status"`. The list itself is the success; no extra text.
- `GitHubAccessCard` "Repositories I choose": replace the plain "Asking GitHub…" with `<WaitStatus label={WAIT_WORDS.asking('GitHub')}>`, which keeps the same visible words. Try again = `picker.retry()`.

**H. Sign-ins (`GitHubConnect` waiting block, `SignInSession`, `ConnectDialog` token connect).**
Split the session states into two kinds:

```ts
/** States where the computer must act; the web time-out applies only here. */
export const COMPUTER_WAIT_STATES = new Set(['pending', 'starting', 'completing']);
```

(It goes in `api/queries/integrations.ts` next to `REQUEST_TERMINAL`.) In `awaiting_user` / `awaiting_code` the
**person** acts. The indicator still shows ("Waiting for GitHub…"), but there is no 60 s time-out: the session's own
10-minute expiry, the countdown and the existing `expired` failure with its retry cover that wait. The timer key is
`COMPUTER_WAIT_STATES.has(state) ? \`${sessionId}:${state}\` : null`. For "sent a pasted code" it is
`\`${sessionId}:sent:${attempt}\`` (the existing `sentState`).
- `GitHubConnect` waiting block: `starting/pending` uses the label "Preparing the sign-in on {w.name}…"; `awaiting_user`
  uses "Waiting for GitHub…" (keep the exact text for the E2E); `completing` uses `WAIT_WORDS.signingIn`. All are
  rendered by one `<WaitStatus data-testid="github-wait-status">`. Try again on time-out = `cancel.mutateAsync()` then
  `start()`. The server refuses a second live session, so cancel comes first.
- `SignInSession`: replace the plain texts "Preparing the sign-in on the workstation...", "Sent. Waiting for the
  workstation...", "Checking with X..." with `WaitStatus` in place (same words, "…" style). On the computer time-out show
  the no-answer text and Try again. `SignInSession` gets an optional `onRetry` prop. `ConnectDialog` passes
  `() => cancel the live session, then startSession()`. Without `onRetry`, Try again is hidden and only "Cancel
  sign-in" stays.
- `ConnectDialog` sealed token connect (code-host access change): while `checking`, the submit button is `disabled` (not
  `loading`) and keeps its text. Add a `WaitStatus` with label `` `Checking with ${kind.label}…` `` next to it. Use
  `useWaitTimeout(checking ? requestId : null)`. On time-out, "X has not answered yet." and Try again = back to
  `stage 'form'` (the sealed values were cleared on purpose; the person types them again). A late end state still shows
  the result.

**I. Integration test / remove (`IntegrationTile`).**
`useAnswerWait({ done: !!actionId && isRequestTerminal(action.data?.state) })`. Click: `setActionId(null); wait.start();
m.mutate(body, { onSuccess: r => setActionId(r.id), onError: wait.cancel })`. That shows the indicator **from the click**,
not from the POST answer. Label `WAIT_WORDS.testing(kind.label)` or `WAIT_WORDS.removing`. The existing
`tile-action-result` (role=status) is the success or failure text and shows only once the request ended. Disable
Test/Remove/Connect while waiting (`actionBusy` becomes `wait.phase === 'waiting'`). Try again = `run(actionKind)`.
`data-testid="tile-action-status"`. Move `useTestIntegration` unchanged. The wait lives in the tile because the request id
belongs to the tile.

**J. Making a main account (`AiSignIn.tsx`, `AccountCapacity.tsx`).**
- Remove the three `Loader2 animate-spin` marks and render `WaitStatus` with the same labels.
- `Browser`: the label is always `DRAWN.waitingFor(p)` (E2E). The time-out applies only while `d?.state` is in
  `COMPUTER_WAIT_STATES` (key `${sessionId}:${state}`). Try again = a new `onRetry` prop from `AiSignInScreen`:
  cancel the session (`useCancelIntegrationSession`), then `startSignIn(provider)`.
- `KeyDialog` (`saving_key`): this is a computer wait, so key = `requestId`. On time-out, "X has not answered yet." and
  Try again = `onCancel()`, which goes back to the key form (the key was cleared on purpose and must be typed again).
- `Installing`: indicator with `UNDRAWN.installing(...)`. **Exception:** no 60 s web time-out. A runtime download
  takes minutes, and a Try again would start a second install. The request's server expiry (10 min) already ends it as
  `expired` → the existing `failed/install` phase with its reason and "Try again". Name this in the handoff.
- `AccountCapacity`: the "not reported yet" `Skeleton` becomes `WaitStatus` (label `HEALTH_WORDS.checking`) with
  `useWaitTimeout(!account ? \`${scope}:${accountKey}:${workstationId ?? ''}:${retry}\` : null)`. On time-out the generic
  `HEALTH_WORDS.notAnswered` (the block has no computer name) and Try again = `cap.refetch()` and `retry++`. The first-load
  `cap.isPending` skeleton stays (that is loading the page, not waiting for the computer).

### 4.3 Mocks (`apps/web/src/mocks`)

Add `handlers-waits.ts` (registered like the other `handlers-*.ts`) so slow and missing answers can be seen in the mock
app:
- `POST git/recheck`, `git/ssh`, `github-access`: after 3 s set the mocked workstation's `git.checkedAt = now` (and for
  `github-access` apply the sent limit/owner to `access`). A workstation named "Slow box" never answers.
- `POST repos/:repoId/sync`: after 3 s bump that sync's `checkedAt`. "Slow box" never.
- `git/repos`: search `slow` answers after 5 s; search `never` stays `pending`. Replace the fixed handler in `handlers.ts:158-185`.
- Integrations `test`/`remove` requests: `pending` for 3 s, then `done`. "Slow box" stays `pending`.
Unit tests keep their `fetch` stubs.

## 5. Tests (unit, `apps/web/src/test`)

Use fake timers (`vi.useFakeTimers({ shouldAdvanceTime: true })`) and advance `CHECK_ANSWER_TIMEOUT_MS`. Each screen
test asserts with `getByRole('status')` scoped to the screen's `WaitStatus` test id.

| File | Cases |
|---|---|
| new `answer-wait.test.tsx` | `useAnswerWait`: start → waiting; stamp change → answered; no change + 60 s → no_answer; then stamp change → answered (late answer); a second `start()` while waiting is ignored; `cancel()` → idle; **a `done` left over from the previous request does not end a new wait**. `useWaitTimeout`: same key 60 s → true; key change resets; null → false. `WaitStatus`: role=status + aria-live=polite always present; the label shows once; reduced motion (stub `matchMedia('(prefers-reduced-motion: reduce)')`) → no `animate-spin`, word still there. |
| `forge-hosts.test.tsx` | A: Check again → status shows /Checking/ at once, POST counter 1, no "Checked just now"; reply with a new `git.checkedAt`, advance `CHECK_POLL_MS` → "Checked just now."; second run without a new stamp, advance 60 s → "<name> has not answered yet." + Try again → second POST. E: Check SSH the same (indicator, badge only after the report, time-out). G: List repositories → indicator; `pending` for 60 s → not answered + Try again (new POST); then `done` → list. |
| `github-connect.test.tsx` | B: Finish → "Saving…"; report with matching access → "Saved on Sam’s PC."; report with other access → "did not take the change"; 60 s → not answered. C: Disconnect → "Signing out…" until the remove request is `done`. H: `starting` for 60 s → not answered + Try again sends cancel then a new session; `awaiting_user` for 60 s → **still** "Waiting for GitHub…" (no time-out). |
| `github-confirm.test.tsx` | D: the "Getting your GitHub accounts from Desk…" text is now inside a role=status region; after 60 s → not answered + Try again posts `git/recheck` again. |
| `integrations.test.tsx` | I: Test → indicator from the click (before the POST resolves); `tile-action-result` only after `done`; 60 s pending → not answered + Try again posts `/test` again. H: SignInSession `starting` 60 s → not answered; ConnectDialog token connect pending 60 s → not answered, Try again shows the empty form. |
| `ai-signin.test.tsx` | J: Browser `starting` 60 s → not answered + Try again (cancel + new session); `awaiting_user` 60 s → still waiting; KeyDialog pending 60 s → not answered, Try again returns to the key form; Installing → indicator, no time-out at 60 s. Capacity: no account for 60 s → not answered; Try again refetches. |
| `shift-stop-sync.test.tsx` (or a new `repo-sync-wait.test.tsx`) | F: Sync now → "Syncing…", no toast; new `checkedAt` → "Checked just now."; 60 s → not answered + Try again. |
| new `no-own-spinner.test.ts` | Reads the listed source files (`GitConnections.tsx`, `github/GitHubConnect.tsx`, `github/GitHubAccessCard.tsx`, `github/GitHubAfterSignIn.tsx`, `RepoSync.tsx`, `integrations/IntegrationTile.tsx`, `integrations/SignInSession.tsx`, `pages/ai-signin/AiSignIn.tsx`, `ai-capacity/AccountCapacity.tsx`) and fails on `Loader2`, `animate-spin` or `<Spinner`. The existing `readFileSync` tests show how (`test-env.test.ts`). The per-screen waiting tests also assert that every `.animate-spin` in the container sits inside a `checking-indicator`. |

Regression: every existing test in the files above must stay green. Where a test asserted a removed toast or the
`loading` button, change it to assert the new status.

## 6. Acceptance criteria → design → tests

| AC | Design | Tests |
|---|---|---|
| Each listed screen shows the shared indicator from the start until the answer | §4.1 `WaitStatus` + `useAnswerWait`/`useWaitTimeout`; §4.2 A–J (I starts at the click) | per-screen "indicator at once" cases (§5) |
| Success only after the answer | toasts removed; success texts rendered only in `answered` (A, B, E, F) or by the request end state (C, I, H, J) | "no success text before the report/end state" cases |
| Time-out → message + "Try again" | `CHECK_ANSWER_TIMEOUT_MS` on every computer wait; Try again per screen (§4.2); exceptions: person waits and runtime install use the server expiry (§4.2 H, J) | 60 s cases on every screen; late-answer case in `answer-wait.test.tsx` |
| No listed screen uses its own spinner | `Loader2`/`animate-spin`/`Spinner`/`loading=` removed from the listed waits; one indicator component | `no-own-spinner.test.ts` + one-spinner assertions |
| Reduced motion and screen readers on every listed screen | `CheckingIndicator` (GWP-830) still under reduced motion; `WaitStatus` is the one polite live region; label once; `aria-busy` on the updated region | `answer-wait.test.tsx` reduced-motion and role cases; manual walk-through by the tester |

## 7. Risks, limits, out of scope

- **A refused GitHub access change** (`github.access` throws before reporting) shows the time-out text, not the reason.
  Not a false success, but less precise. Follow-up suggestion: the runner reports git also on refusal, or option B (a
  command-status endpoint). This card does not change the runner or the server.
- **Report-stamp answers** accept any report that arrives after the click as the answer, the same rule GWP-830 uses.
  Unforced reports are skipped when nothing changed (`lastGit`), so a stray report is rare and carries current facts anyway.
- **Deploy-server SSH** (`components/delivery/connect/ConnectServer.tsx`, `PrepareServer.tsx`, `KeysList.tsx`,
  `AddDedicatedKey.tsx`) is a different feature (deploy targets). It already has a "takes longer than usual" note and is
  not one of the UAT's screens ("SSH checks" next to "git checks" means the git host SSH). Left out; suggested as a
  backlog follow-up so the same indicator reaches it later.
- **Person waits** (approve on GitHub / Claude / paste a code) get the indicator but no 60 s time-out. A time-out there
  would tell the user the computer failed while they are still typing.
- Size: about 9 components, 2 new hooks, 1 new component, mocks and 8 test files. Roughly 600–900 changed lines. Flagged
  large.

## 8. Assumptions about unlanded dependencies (GWP-830)

1. GWP-830 provides `CheckingIndicator({ label, announce, mark, className, 'data-testid' })` in `components/ui.tsx`
   (moving mark + word, still under reduced motion, `role=status`/polite unless `announce={false}`, default test id
   `checking-indicator`). If its props differ, only `WaitStatus` changes.
2. GWP-830 defines `CHECK_ANSWER_TIMEOUT_MS = 60_000` and `CHECK_POLL_MS = 2_000` once (planned in
   `components/health/checkRun.ts`). This card moves them to `lib/useAnswerWait.ts` with a re-export. If 830 already put
   them in `lib`, import from there.
3. GWP-830 adds `HEALTH_WORDS.notAnswered` ('The computer has not answered yet.') and `HEALTH_WORDS.tryAgain`
   ('Try again') in `components/health/words.ts`. If the names differ, `WaitStatus` and `WAIT_WORDS` follow them.
4. GWP-830 does not touch the listed screens (GitConnections, GitHub, RepoSync, integrations, AI sign-in). If it moved
   shared code such as `useMediaQuery` or the `Button` busy state, only imports change.
5. GWP-829 (runner re-checks after a sign-in) adds runner reports but no change to the `git.report`, `repo.sync` and
   integration request shapes used here. If it adds a request id to git reports, `useAnswerWait`'s stamp rule can switch
   to it in one place.
