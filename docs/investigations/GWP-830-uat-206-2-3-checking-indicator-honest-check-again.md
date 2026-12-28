# GWP-830 — "Checking" indicator, honest "Check again" and a time-out (Overview and Computers)

Design for UAT card 206, part 2 of 3. Scope: `apps/web` only. First written on `development` at `360eca71d`;
revised after part 1/3 (GWP-829) landed, at `37be6fda4` (see §7 for what changed).

## 1. Question

"Check again" on Settings > Overview says "Checked N things just now" as soon as the POST is accepted, before any
computer has answered, and nothing on the page shows that a check is running. How do we:

1. show one shared, accessible "Checking" indicator from the click until the report that answers the request arrives;
2. only then say "Checked … just now" (or show the failed result);
3. after one named time-out (60 s) say the computer has not answered yet and offer "Try again", while a late report
   still updates the page;
4. do the same on Settings > Computers and the computer checklist;
5. keep the component generic so GWP-831 can reuse it on the other waiting screens?

## 2. Findings (code as it is at `37be6fda4`)

### 2.1 Server knows which report answers which request

- `POST /api/org/health/check` (`apps/server/src/routes/health.ts`, `requestPreflightCheck` in
  `apps/server/src/commands/preflight.ts`) sets `workstations.preflight_requested_at = now` for each connected computer
  that can report and that the caller may manage, and queues `preflight.check`. A computer asked within the last
  minute is **skipped** (`PREFLIGHT_CHECK_MIN_INTERVAL_MS = 60_000`), and its earlier request stays the open one.
  The response is still only counts: `{ requested, skipped }` (`OrgHealthCheckResponseSchema`).
- Since GWP-829, a runner that announces `PREFLIGHT_REQUEST_CAPABILITY` (`preflight-request:1`) gets a fresh
  `requestId` (uuid) with each request (`preflight_request_id`) and echoes it on the **full** report that answers it;
  the server stores it in `preflight_answered_id` (COALESCE: a report without an id keeps the old one). Older runners
  get no id (`preflight_request_id = null`).
- `applyPreflightReport` stores `preflight_checked_at = server receive time` for **every** report, including the
  partial re-check reports GWP-829 sends after a sign-in (`rechecked: [...]`, no `requestId`).
- `checkStateOf(requestedAt, checkedAt, now, { requestId, answeredId })` in `apps/server/src/queries/org-health.ts`:
  - with a request id: `idle` only when `answeredId === requestId` (a partial re-check or a scheduled report that
    arrives meanwhile does **not** end it);
  - without one (older runner): `idle` when `checkedAt >= requestedAt`;
  - else `checking` for 2 minutes (`PREFLIGHT_CHECK_TIMEOUT_MS`), then `timed_out`.
- `GET /api/org/health` returns per computer `check: { state, requestedAt, requestId? }`,
  `preflight: { checkedAt, checks, answersRequestId? } | null` and `checksExpectedAt` (new fields are
  `.nullable().optional()` in `packages/shared/src/api/health.ts`).
- The server tells open pages: `BrowserGateway.preflightChanged(workstationId)` sends `preflight.changed` on every
  report **and** right after a request is queued; `apps/web/src/ws/socket.ts` invalidates `['org-health']` on it.

So the web can match "the report answering this request" **by id** when the computer has one, and by the server
times otherwise — exactly the server's own rule. Both are on the server clock; nothing compares with `Date.now()`.

### 2.2 Web

- `useCheckAgain` (`apps/web/src/api/queries/health.ts`) is a plain mutation; `onSuccess` only invalidates
  `['org-health']`. Only caller: `SettingsOverview`.
- `SettingsOverview.checkAgain` calls `toast.success(W.checked(lines.length))` in the mutation's `onSuccess`: **this
  is the bug**. The header button and the `HealthLines` "Check again" fix use `loading={check.isPending}`, so the
  button is busy only for the POST round trip, then free again.
- `useOrgHealth` (unchanged by GWP-829) polls every 10 s while any computer is `checking`, else every 60 s; new reports
  also arrive by the `preflight.changed` push.
- `buildHealthLines` (`components/health/lines.ts`) already writes the detail `'Checking…'` in four places (computer
  without report, sections while a computer checks, a waiting record while its computer checks, passkey) and a
  `timed_out` line "<name> did not answer. Check again." with a "Check again" fix (tested in
  `settings-health.test.tsx`). `HealthLines` renders the detail as plain text: no indicator, no `aria-busy`.
- Computers: `ChecksBlock`, `HealthRows`, `noChecksLine` live in `components/health/ComputerHealth.tsx` (not in
  `SettingsComputers.tsx`); used by `ComputerCard` (other members' computers, `SettingsComputers.tsx`) and by
  `WorkstationCard` (own computers, `components/workstations/WorkstationCard.tsx`). `noChecksLine` already says
  "…is running them now; expected by …" for `checking` and "…did not answer when asked at …" for `timed_out`, but only
  when there is **no** report yet; a computer with an older report shows nothing while it re-checks.
- `ComputerChecklist` (`components/setup/ComputerChecklist.tsx`, used in `AddWorkstationWizard`) is driven by the
  installer status (`InstallerCheck.state === 'running'`), not by org health. The running row renders
  `<Spinner inline label="Checking…">` (a `role="status"` per row, with no reduced-motion handling) **and** the text
  "· Checking…", so a screen reader hears it twice.
- `Spinner` (`components/ui.tsx`): inline variant `role="status"` without `aria-live`, `animate-spin` with no
  `motion-reduce:` class. The global CSS rule in `index.css` shortens animations under reduced motion to one 0.01 ms
  iteration, which stops the spin but is invisible to jsdom tests. Precedent for a testable class:
  `BootstrapStepList.tsx` uses `animate-spin … motion-reduce:animate-none` (asserted in `bootstrap-setup.test.tsx`).
  `lib/useMediaQuery.ts` gives a JS hook over `matchMedia` (jsdom fallback `false`; tests stub `window.matchMedia`).
- Toasts (`components/ui/Toast.tsx`) are `role="status" aria-live="polite"`; `settings-health.test.tsx` renders
  without a `ToastProvider`, so toasts are not assertable there; on-page text is.
- Mocks: GWP-829 added `apps/web/src/mocks/handlers-health.ts` (registered in `handlers.ts`): one computer
  (`db.workstations[0]`), `POST /org/health/check` sets `requestedAt`/`requestId` and answers after 2 s with a report
  carrying `answersRequestId` and a `preflight.changed` on the mock socket. It always answers; there is no
  never-answers path and no `timed_out`.
- Tests: `settings-health.test.tsx` stubs `fetch` with a mutable `reply`; GWP-829 added a `renderAt(path, qc)`
  parameter and a `LiveSocket(qc)` helper (`live()`) whose `socket.handle({ type: 'preflight.changed', … })` refetches.
- E2E `e2e/tests/settings-health.spec.ts` "Check again answers with a toast…" clicks "Check again" and expects
  `/Checked \d+ things just now|No computer is online to check\./` at once. Its computers are paired by API and set
  `connected=true` by SQL; no runner process answers. With the new behaviour that assertion no longer holds when a
  check is really asked (see §6, recorded as an E2E change for the tester).

## 3. Options

### 3.1 How the web knows "the report answering this request has arrived"

| Option | How | Verdict |
|---|---|---|
| A. Mutation success | Today's behaviour | Wrong: that is the bug. |
| B. Browser clock | Compare `preflight.checkedAt` with `Date.now()` at click | Breaks with clock skew between browser and server. |
| C. Server times only | `preflight.checkedAt >= check.requestedAt` | Was the first design. Since GWP-829 it is **wrong for id runners**: a partial re-check after a sign-in moves `checkedAt` but does not answer the request, so the page would say "Checked just now" while the server still says `checking`. |
| D. Request id, times as fallback (**chosen**) | With `check.requestId`: answered when `preflight.answersRequestId === check.requestId`. Without (older runner): rule C. | Same rule as the server's `checkStateOf`, skew-free, works with old and new runners. Lives in one function. |

### 3.2 Where the time-out is measured

The server times out at 2 min; the card wants 60 s in the web. Measuring on `Date.now() - requestedAt` mixes clocks.
**Chosen:** measure on the browser clock from the moment the web started waiting (the click on Overview; on Computers
the first time the page saw that request in `checking`). One constant `CHECK_ANSWER_TIMEOUT_MS = 60_000`.
Server `timed_out` also counts as "not answered" (whichever comes first).

### 3.3 Indicator: extend `Spinner` or new component

`Spinner` is a loading placeholder (skeleton after 150 ms, label + "..."); changing it ripples into every page.
**Chosen:** a new `CheckingIndicator` next to it in `components/ui.tsx`, generic (label, whether it announces,
inline or mark-only), so GWP-831 reuses it as is.

## 4. Recommendation and design

### 4.1 `CheckingIndicator` (components/ui.tsx, next to `Spinner`)

```tsx
/** A check that is still running: a moving mark and the word (default "Checking…"). It stays still under
 *  prefers-reduced-motion; the word always shows. `announce`: it is its own polite live region (role=status);
 *  false where a surrounding live region already speaks. `mark`: the icon only (the row text says it). */
export function CheckingIndicator({
  label = 'Checking…', announce = true, mark = false, className, 'data-testid': testId = 'checking-indicator',
}: { label?: string; announce?: boolean; mark?: boolean; className?: string; 'data-testid'?: string }) {
  const still = useMediaQuery('(prefers-reduced-motion: reduce)', false);
  const icon = (
    <Loader2 aria-hidden="true" data-motion={still ? 'off' : 'on'}
      className={cx('size-4 shrink-0', still ? 'opacity-70' : 'animate-spin motion-reduce:animate-none')} />
  );
  if (mark) return <span aria-hidden="true" data-testid={testId} className={className}>{icon}</span>;
  return (
    <span role={announce ? 'status' : undefined} aria-live={announce ? 'polite' : undefined}
      data-testid={testId} className={cx('inline-flex items-center gap-2 text-sm text-subtle', className)}>
      {icon}<span>{label}</span>
    </span>
  );
}
```

- Reduced motion: JS (`useMediaQuery`) drops `animate-spin` (testable in jsdom) and the `motion-reduce:` class plus the
  global CSS rule cover the paint before hydration. The word stays. WCAG 2.3.3.
- Screen readers: `role="status"` + `aria-live="polite"` (WCAG 4.1.3). The region being checked gets `aria-busy`.
- The label default comes from the existing words (`HEALTH_WORDS.checking` = "Checking…"; keep the ellipsis house
  style; tests match `/Checking/`). `ui.tsx` must not import health words: pass the label, default the literal.

### 4.2 Check run model (new file `components/health/checkRun.ts`, pure, unit-tested)

```ts
/** How long the web waits for a computer's answer to "Check again" before it says it has not answered yet. */
export const CHECK_ANSWER_TIMEOUT_MS = 60_000;
/** How often the open page reads the report while it waits (a fallback: `preflight.changed` normally brings it). */
export const CHECK_POLL_MS = 2_000;

/** The request a computer shows: its id when its runner takes one, else its time. */
export const requestKey = (c: HealthComputer): string | null => c.check.requestId ?? c.check.requestedAt;

/** The report of `c` answers the request it shows. Same rule as the server's checkStateOf; only place that decides it.
 *  With a request id only the report echoing that id counts (a re-check after a sign-in does not); without one (older
 *  runner) any report the server received after the request. Both times are the server's. */
export function answered(c: HealthComputer): boolean {
  if (!c.check.requestedAt || !c.preflight) return false;
  if (c.check.requestId) return c.preflight.answersRequestId === c.check.requestId;
  return Date.parse(c.preflight.checkedAt) >= Date.parse(c.check.requestedAt);
}
/** The computers a "Check again" waits for: asked by this POST (request key changed) or still checking (skipped). */
export function askedBy(before: Map<string, string | null>, after: HealthComputer[]): HealthComputer[] {
  return after.filter((c) => requestKey(c) && (requestKey(c) !== before.get(c.id) || c.check.state === 'checking'));
}
export type CheckPhase = 'idle' | 'checking' | 'no_answer';
/** One computer: checking while the server says so and the web has not waited CHECK_ANSWER_TIMEOUT_MS since it first saw it. */
export function phaseOf(c: HealthComputer, seenAt: number | undefined, now: number): CheckPhase {
  if (!c.check.requestedAt || answered(c)) return 'idle';
  if (c.check.state === 'timed_out') return 'no_answer';
  if (c.check.state !== 'checking') return 'idle';
  return seenAt !== undefined && now - seenAt >= CHECK_ANSWER_TIMEOUT_MS ? 'no_answer' : 'checking';
}
```

`before` holds `requestKey(c)` per computer id (snapshot before the POST).

A small "first seen" store, keyed `${computerId}@${requestKey(c)}` → browser ms, shared by Overview and Computers so a
check started on Overview times out at the same moment on Computers. Recommended: a module-level `Map` behind
`useCheckPhases(computers): Map<id, CheckPhase>` (records first-seen during render via a ref-safe effect, re-renders
with a `setTimeout` at the earliest pending deadline), with an exported `resetCheckWatch()` for tests (call it in the
test files' `beforeEach`). Do not key on the browser time alone.

### 4.3 `useCheckAgainRun` (api/queries/health.ts)

Keep `useCheckAgain` (the POST mutation) and add a run hook used by Overview:

```ts
type Run =
  | { status: 'idle' }
  | { status: 'checking'; startedAt: number; before: Map<string, string | null>; asked?: string[] }
  | { status: 'answered'; count: number }            // count of lines checked, for W.checked(n)
  | { status: 'no_answer'; asked: string[] }          // keeps watching: a late report moves it to 'answered'
  | { status: 'none' }                                // nothing could be asked (requested + skipped = 0, or none online)
  | { status: 'failed'; error: unknown };             // the POST failed
```

- `start()`: ignored while `status === 'checking'` (AC "a second click starts no second request"). Snapshot
  `before` (`requestKey` per computer) from the current `['org-health']` data, set `checking` **before** the POST
  (indicator at once).
- POST success: `requested + skipped === 0` → `none`. Else `await qc.refetchQueries({ queryKey: ['org-health'] })`,
  compute `asked = askedBy(before, data.computers)` and store it; if every asked computer is `answered` →
  `answered`.
- On every new `org-health` data while `checking` or `no_answer` with `asked` set: all asked `answered` → `answered`
  (works for a late report after the time-out). Count = `buildHealthLines(...).length` as today. New data arrives by
  the `preflight.changed` push (GWP-829) or the poll.
- A `setTimeout(CHECK_ANSWER_TIMEOUT_MS)` from `startedAt`: still `checking` → `no_answer`. Clear on unmount/restart.
- Poll (fallback for a dropped socket): keep **one** `refetchInterval` in `useOrgHealth`, extended with an optional
  `{ waiting }`: `CHECK_POLL_MS` while the run is `checking`, else today's rule (10 s while any computer is server-
  `checking`, 60 s otherwise); `refetchIntervalInBackground: false`. No second interval elsewhere.
- POST error → `failed`; show `ErrorBox`-style text with Try again (no success text).
- "Try again" = `start()` again. Note: the server skips a computer asked < 60 s ago; at the time-out the old request
  is ~60 s old, so it may be skipped. That is fine and honest: `askedBy` keeps it (still `checking` on the server) and
  the page waits again for the same request (server gives up at 2 min, then shows `timed_out`).

### 4.4 Settings > Overview (pages/settings/SettingsOverview.tsx)

- Replace `check.mutate(... onSuccess: toast.success(...))` with `run.start()`. Remove the success toast.
- Under the header, one always-mounted status area (`data-testid="check-status"`, `role="status"`,
  `aria-live="polite"`), so it speaks once at start and once at the end:
  - `checking`: `<CheckingIndicator announce={false} />` (the area itself speaks).
  - `answered`: `W.checked(n)` ("Checked N things just now"). Failing lines show as usual below.
  - `no_answer`: `W.notAnswered` ("The computer has not answered yet.") + `<Button>{W.tryAgain}</Button>`.
  - `none`: `W.noneOnline` (keeps today's wording; also used for the existing "no computer connected" early return,
    which now goes through the same area instead of a toast).
  - `failed`: `W.couldNotCheck` + Try again.
- Header "Check again": `disabled`/`loading` while `status === 'checking'`; same for the `HealthLines` fix button
  (`checking` prop now = run is checking).
- `aria-busy={status === 'checking'}` on `health-lines`.
- `buildHealthLines(data, now, { noAnswer })`: new optional set of computer ids whose `phaseOf` is `no_answer`; those
  take the existing `timed_out` branch (line "<name> did not answer. Check again." with the fix), and `checking(c)` is
  false for them, so the lines stop saying "Checking…" after the web time-out. Default `{}` keeps every existing
  `buildHealthLines` test green.

### 4.5 `HealthLines` and `lines.ts`

- Add `checking?: true` to `HealthLine`, set it at the four places that write `'Checking…'` (do not match the string
  in the component). `HealthLines` renders `<CheckingIndicator announce={false} label={l.detail} />` for such a line
  instead of plain text (the page area speaks; lines must not each announce).

### 4.6 Settings > Computers (`components/health/ComputerHealth.tsx`)

- `ChecksBlock({ c, phase })` (phase from `useCheckPhases` in the parent): wrap in an element with
  `aria-busy={phase === 'checking'}`.
  - With a report and `phase === 'checking'`: show `<CheckingIndicator />` (announces; one per checking computer)
    next to the "Checks on this computer" summary / above the list, `data-testid="checks-checking-<id>"`.
  - With a report and `phase === 'no_answer'`: `W.notAnswered` plus the existing link "Check again from the Settings
    overview." (Computers has no per-computer check endpoint; adding one is out of scope).
  - Without a report: keep `noChecksLine`; for `checking` render the indicator before the "is running them now" text;
    for the web time-out use the `checksNoAnswer` text (extend `noChecksLine(c, now, phase?)`).
- `HealthRows`: the "private space" row shows `W.checking` while unknown; render it with `CheckingIndicator mark`
  only when the computer is `checking` (else keep the text): optional, small.
- Callers to update: `ComputerCard` (`SettingsComputers.tsx`) and `WorkstationCard.tsx`; call
  `useCheckPhases(health.data?.computers ?? [])` once in `SettingsComputers` and pass the phase down (WorkstationCard
  gets an optional `checkPhase` prop; default `'idle'` keeps other callers/tests unchanged).
- `SettingsComputers` uses `useOrgHealth({ waiting: any phase === 'checking' })` for the short poll.
- The re-checks GWP-829 runs after a sign-in do not set `requestedAt` (server state stays `idle`), so they show no
  indicator here; that is GWP-831's to decide if wanted.

### 4.7 Computer checklist (`components/setup/ComputerChecklist.tsx`)

- `StateIcon` for `running`: `<CheckingIndicator mark />` (no role; the row text "· Checking…" already says it).
- The `<ul>` gets `aria-busy={checks.some(c => c.state === 'running')}`; add one sr-only `role="status"
  aria-live="polite"` line above it that reads "Checking…" while any row runs and is empty otherwise (one
  announcement at start; the row results are read when the user reaches them). Keep `CHECK_STATE_WORDS`.

### 4.8 Words (`components/health/words.ts`, HEALTH_WORDS)

Add: `notAnswered: 'The computer has not answered yet.'`, `tryAgain: 'Try again'`. Reuse `checking`, `checked(n)`,
`noneOnline`, `couldNotCheck`. Mark new ones "not drawn" like their neighbours.

### 4.9 Mocks (`apps/web/src/mocks/handlers-health.ts`, exists since GWP-829)

Extend the existing handler, do not add a second one: it already answers after 2 s with a matching
`answersRequestId` and a `preflight.changed`. Add a never-answers path so the time-out can be seen in the dev mock,
e.g. every third "Check again" sets `requestedAt`/`requestId` but schedules no answer (a module counter, said in the
header comment), and report `check.state: 'timed_out'` once the request is older than 2 min. Unit tests keep their
`fetch` stubs (they do not use the mocks).

## 5. Acceptance criteria → design → tests

All web tests in `apps/web/src/test/settings-health.test.tsx` (screen tests use `vi.useFakeTimers({ shouldAdvanceTime:
true })` or advance timers explicitly, the existing `fetch` stub with a mutable `reply` and a POST counter, and the
GWP-829 `live()` helper to push `preflight.changed`), the indicator tests in a new
`apps/web/src/test/checking-indicator.test.tsx`, `checkRun.ts` tests next to them.

| AC | Design | Test |
|---|---|---|
| Click shows indicator + "Checking" at once | §4.3 `start()` sets `checking` before the POST; §4.4 status area | click → `within(check-status)` has `role=status` text /Checking/ before the POST resolves |
| "Checked just now" only after the answering report | §4.2 `answered`, §4.3 | after POST, `reply` has `check.requestId: R` and a report with `answersRequestId` ≠ R (e.g. a re-check with a newer `checkedAt`) → no /Checked .* just now/; then `reply` with `answersRequestId: R`, `socket.handle({type:'preflight.changed'})` (or advance `CHECK_POLL_MS`) → text appears |
| Time-out 60 s → not-answered + Try again; late report still updates | §4.2 constant, §4.3 timer + keep watching | advance 60 s → "The computer has not answered yet." + button "Try again"; then deliver the answering report → "Checked … just now"; click Try again → one more POST and a result |
| Computers shows the same indicator | §4.6 | `/settings/computers` with `check.state: 'checking'` → `checks-checking-<id>` with role=status /Checking/; advance 60 s → not-answered text |
| Reduced motion: still, word stays | §4.1 | stub `matchMedia` `(prefers-reduced-motion: reduce)` → icon has no `animate-spin`, `data-motion="off"`, text "Checking…" present; without stub → `animate-spin` + `motion-reduce:animate-none` |
| Screen readers announce start and result (polite) | §4.1, §4.4 always-mounted area, §4.7 | status area has `aria-live="polite"`; its text goes Checking → result; `health-lines` has `aria-busy="true"` while checking |
| Button disabled / ignores clicks while running | §4.3 guard, §4.4 `disabled` | click twice (and the line fix button) → POST counter is 1 |
| Tests cover UAT point 3 | rows above | — |

Unit tests for `checkRun.ts`: `answered` — with id: matching `answersRequestId` true, other/none false even when
`checkedAt` is newer (a partial re-check); without id: equal times true, older report false, no report false.
`askedBy` — changed `requestId`, changed `requestedAt` (no id), skipped-but-checking kept, untouched idle computer
excluded. `phaseOf` — before/after time-out, server `timed_out`, answered by id → idle.
Regression: existing `buildHealthLines`, the GWP-829 "new check report reaches the open page" tests,
`computers-page.test.tsx` (`noChecksLine` texts), `computer-checklist.test.tsx` must stay green without edits;
`noChecksLine`'s new parameter and `useOrgHealth`'s option are optional.

## 6. E2E

`e2e/tests/settings-health.spec.ts` "Check again answers with a toast…" expects the final text at once. Recorded for
the tester: accept the new honest outcomes — the `check-status` area shows "Checking…" or one of
"Checked N things just now" / "No computer is online to check." / "The computer has not answered yet." — and drop
"with a toast" from the title. Builders do not edit it.

## 7. Assumptions about GWP-829, checked against the landed code (`37be6fda4`)

1. **Changed.** `GET /api/org/health` keeps `check.{state, requestedAt}` and `preflight.checkedAt` (server receive
   time); `POST` keeps `{ requested, skipped }`. GWP-829 only added fields, but one of them is a request id:
   `check.requestId` and `preflight.answersRequestId`. As planned, only `checkRun.ts` changes: `answered()` matches by
   id when there is one (times only for older runners) and `askedBy()` compares `requestKey` (id, else time).
2. **Changed.** A partial re-check after a sign-in does move `preflight_checked_at`, but it carries no request id and
   deliberately does **not** answer an open "Check again" (server `checkStateOf` stays `checking`). `answered()` reads
   `answersRequestId` (see 1); the time rule alone would have shown success too early.
3. **Holds.** New reports reach open pages by `preflight.changed` → `invalidateQueries(['org-health'])`
   (`ws/socket.ts`); `useOrgHealth`'s poll is unchanged (10 s / 60 s). The 2 s poll while the run waits stays a
   fallback inside the same single `refetchInterval`. The mock handler GWP-829 added is extended, not duplicated (§4.9).
4. **Holds.** Event-triggered re-checks do not set `requestedAt`/`checking`, so they show no indicator (§4.6 note).
5. **Holds.** `PREFLIGHT_CHECK_TIMEOUT_MS` is still 2 min and `PREFLIGHT_CHECK_MIN_INTERVAL_MS` still 60 s.

## 8. Risks

- Clock: avoided by using only the request id or server times for "answered" and only browser times for the web
  time-out.
- Mixed runners: a computer whose runner predates `preflight-request:1` has `requestId: null`; the time rule covers it
  (same as the server).
- Double announcements: only the Overview status area and per-computer `ChecksBlock` indicators announce; line and
  checklist row indicators are `announce={false}`/`mark`.
- Stale run across navigation: the run state lives in Overview; leaving the page drops it (acceptable). The first-seen
  store keeps Computers' time-out aligned.
- Size: about 250-350 changed lines including tests, several modules in one app; flagged large for a senior first
  build.
