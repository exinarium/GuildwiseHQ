# Live setup progress screen (2.0 B5 follow-up): design

## 1. Question

Bring the "Setting up {project}" page (`/new/:jobId`, `apps/web/src/pages/new-project/SettingUp.tsx`) up to boards np-06 (running), np-07 (failed) and np-08 (ready), with the words from GW2-01-SPEC 5.6. The page must show the eight-step bootstrap job live, draw five step states (empty, waiting, running, failed, done), show a failed step's reason with Try again, stop polling when the job is done or the page is left, and stay consistent with the Home progress card.

## 2. Findings

### 2.1 What exists

| Piece | Where | State today |
|---|---|---|
| Job query with polling | `apps/web/src/api/queries/bootstrap.ts` `useBootstrapJob` | Polls every 2 s while running and every 10 s while failed. Stops when done. React Query stops it on unmount and pauses it in background tabs (`refetchIntervalInBackground` is false by default). |
| Retry / skip | `useRetryStep`, `useSkipStep` (`useStepAction`) | POST `/bootstrap-jobs/:id/steps/:key/{retry,skip}`. On success it writes the returned job into `bootstrapKey(id)` and invalidates the open-jobs list. A refused action reloads the job. |
| Page | `SettingUp`, `SettingUpView`, `SetupReady` | Lists `job.steps` through `BootstrapStepList`. Shows `SetupReady` when `job.state === 'done'`. |
| Step list | `components/bootstrap/BootstrapStepList.tsx` | Each step is its own bordered card. Markers: check, `AlertCircle`, or a dot. The failed callout has `role="alert"`, a plain red border, and the buttons inside it. There is no live region, and the state is shown by icon and colour only. |
| Home card | `components/bootstrap/BootstrapProgressCard.tsx` | `useOpenBootstrapJobs` (5 s). Shows the failed step title ("… needs you") or `doneCount` ("n of 8 steps done"). |
| DTO | `packages/shared/src/bootstrap/api.ts`, built in `apps/server/src/bootstrap/dto.ts` | Each step has `state` (waiting, running, done, failed, skipped), `error {code,title,body}` while failed, `canRetry`, `canSkip`, `skipLabel`, `note`, `needsYou`. `doneCount` counts done plus skipped. Every sentence comes from `BOOTSTRAP_WORDS` / `failureText` in `packages/shared/src/bootstrap/words.ts`. |

**The DTO is not missing anything.** The failure reason (`error.title`/`error.body`) and every server state are already there, so no server or DTO change is needed.

### 2.2 The boards (PNG in `docs/design/v2/GW2-boards-png.zip`: np-06-running.png, np-07-failed.png, np-08-ready.png)

np-06 and np-07 draw:

- **Header:** "Save and close" at the **top right**. Today it is a ghost link at the bottom.
- **Title** "Setting up Pawsome Booking", then the lead sentence.
- **One white panel** (rounded, thin border). Inside it: a thin progress bar at the top (brand fill on a light track, width = done/8), then the eight rows, each separated by a hairline rule. The first row also has a rule above it. The rows are **not** separate cards.
- **Row markers** (24 px circles):
  - **done:** light green filled circle with a green check. Title dark, medium weight.
  - **running:** a ring with a brand-coloured arc (a spinner). Title dark, medium weight. The starter subtitle is monospace.
  - **waiting:** an empty grey ring. Title and subtitle muted, regular weight.
  - **failed:** light red filled circle with a red **X**. Title dark, medium weight.
- **Failed callout** (np-07), below the failed row's subtitle: a light red box with a red border. It holds a warning **triangle** icon, a bold red title ("The browser for tests did not download.") and a red body. **The buttons sit below the box, not inside it:** Try again (primary, refresh icon), "Skip, install it later" (outlined), and "Ask Atlas to look" (text button). The failed row itself has no red border.
- np-08 is the ready page. The card says it stays "as today" (`SetupReady`), so it is out of scope here apart from being reached when the job is done.
- The boards also draw a focused flow chrome (Guildwise logo plus a four-dash step indicator). `/new` and `/new/:jobId` live inside the app shell today, like `NewProject`. Adding that chrome is out of scope: it touches the router and layout of the whole new-project flow. The owner may want it noted.

### 2.3 Words audit (GW2-01-SPEC 5.6 B1r–B4r and the boards versus `BOOTSTRAP_WORDS`)

| Screen word | Source | Code | Verdict |
|---|---|---|---|
| Setting up {name} | np-06 | `pageTitle` | matches |
| Each line is something you used to do by hand. Leave this page if you like; Home shows the progress. | np-06 | `lead` | matches |
| Save and close | np-06/07 | `saveAndClose` | matches; **move to top right** |
| Eight step titles | np-06, B1r | `stepTitle` | match |
| Subtitles | np-06 | `stepSubtitle` | match, except handover (see below) |
| Try again / Skip, install it later / Ask Atlas to look | np-07, B2r | `tryAgain` / `skipTools` / `askAtlas` | match |
| Failure title/body | np-07 | `failureText` (server) | match the np-07 example |
| Skip, start it later; Skipped. …; Not needed for this project.; Waiting for {computer} …; Waiting for your answer on the Desk (n) / Open Desk; Atlas is looking … | not drawn | words.ts | keep (card: "keep current behaviour" for things the boards do not show) |
| State words for screen readers | B2r: "waiting, running, done or failed" | none | **gap: add** (see 3.3) |
| Progress bar `aria-label="Setup"` | none | hard-coded | replace with words-file text (see 3.2) |

**Handover subtitle.** The board says "She writes the first four cards". The server says "{analyst name} writes the first four cards". We have no pronoun data for agents, and guessing one from a name would be wrong, so the name is the deliberate and safer choice. It is also server text, which this card should not change. **Keep it, and note it for the owner.**

### 2.4 Problems found in the live path

1. **A failed refetch blanks the page.** `SettingUp` checks `job.isError` before it looks at `job.data`. A poll that fails after its retries (a network blip) sets `isError` while the last good data is still there, and the whole page is replaced by an `ErrorBox`. Fix: show the `ErrorBox` only when there is no data.
2. **A wrong job id keeps polling.** With no data (a 404, for example), `refetchInterval` returns 2 s forever. Fix: no interval while the query is in error with no data.
3. **Failed jobs poll every 10 s.** The card asks for changes "within a few seconds". While a job is failed, it changes only when someone presses Try again or Skip elsewhere (on Home, in another tab or on another device), or when the engine records something for the step. 5 s matches the Home card and meets "a few seconds". The cost is one small GET every 5 s, only while a visible tab sits on a failed job. Recommendation: **5 s**.
4. The failed callout uses `role="alert"`, which is assertive. The card asks for polite announcements. Replace it with the polite live region (3.3).

### 2.5 "Empty" state

The DTO has no empty step state, and the boards do not draw one. The card defines it as "job not started / no data yet". The only time the page has no step data is **before the first job response arrives** (or, defensively, if a job comes back with fewer than eight steps). Today that moment shows the generic `PageSkeleton`.

**Decision:** draw "empty" with the elements the boards already use, and add no words. The page shows the same frame: the panel, the progress bar at 0, and eight rows. Each row has the empty ring marker (the drawn waiting ring) and two muted skeleton bars where the title and subtitle go. The list has `aria-busy="true"` and the existing sr-only "Loading" label. Once data arrives, each row takes its real look. A row whose step is missing from the DTO stays empty. No server change is needed. The report flags this for the owner as an interpretation, because the boards do not draw it.

## 3. Design

### 3.1 One view model: the step "look"

Add a pure helper in `BootstrapStepList.tsx` (exported for tests):

```ts
export type StepLook = 'empty' | 'waiting' | 'running' | 'failed' | 'done';
export const stepLook = (s?: BootstrapStepDto): StepLook =>
  !s ? 'empty'
  : s.state === 'skipped' ? 'done'          // drawn as done, muted (today's behaviour)
  : s.state;                                 // waiting | running | failed | done
```

The list renders **in job order from `BOOTSTRAP_STEPS`**, not in the order of the array:

```ts
const rows = BOOTSTRAP_STEPS.map((key) => ({ key, step: job?.steps.find((s) => s.key === key) }));
```

`BootstrapStepList` takes `job: BootstrapJobDto | undefined`. With `undefined` it draws eight empty rows.

Each `<li>` keeps `data-testid="bootstrap-step-{key}"` and `data-state`: the DTO state, or `not-applicable`, or **`empty`** for a missing step. The E2E spec `e2e/tests/bootstrap.spec.ts` depends on these values, so they must not change. Add **`data-look={look}`** for the unit tests.

### 3.2 Drawing (layout follows the boards; use existing tokens)

`SettingUpView`:

```tsx
<div className="mx-auto flex max-w-2xl flex-col gap-4 p-4" data-testid="setting-up">
  <div className="flex justify-end">  {/* np-06: top right, same pattern as NewProject */}
    <ButtonLink to="/" variant="ghost" size="sm" data-testid="setup-save-close">{BOOTSTRAP_WORDS.saveAndClose}</ButtonLink>
  </div>
  <h1 id="setup-title" className="text-2xl font-semibold">{pageTitle(name)}</h1>
  <p className="text-muted">{lead}</p>
  <section className="rounded-card border border-line bg-surface p-4">
    <div role="progressbar" aria-labelledby="setup-title" aria-valuemin={0} aria-valuemax={8}
         aria-valuenow={doneCount} aria-valuetext={BOOTSTRAP_WORDS.homeProgress(doneCount)}
         className="h-1.5 rounded-full bg-sunken">
      <div className="h-1.5 rounded-full bg-brand" style={{ width: `${(doneCount / 8) * 100}%` }} />
    </div>
    <BootstrapStepList job={job} />
  </section>
</div>
```

Split it so the frame can render without a job: `SettingUpView({ job }: { job?: BootstrapJobDto })`. Without a job, the heading is a skeleton bar (`aria-hidden`), `doneCount` is 0, and `PageSkeleton`'s sr-only "Loading" text is used. `SettingUp` then renders `<SettingUpView />` while the query is pending, instead of `PageSkeleton`.

Rows (`<ol className="mt-3" data-testid="bootstrap-steps">`, each `<li className="flex items-start gap-3 border-t border-line py-3">`):

| Look | Marker (`size-6 rounded-full`, `aria-hidden`) | Title | Subtitle / extra |
|---|---|---|---|
| empty | `border border-line bg-surface` (empty ring) | skeleton bar `h-3 w-40 rounded bg-sunken` | skeleton bar `h-2.5 w-56` |
| waiting | same empty ring | `text-muted` regular | `text-sm text-muted` |
| running | `border-2 border-line border-t-brand animate-spin motion-reduce:animate-none` | `font-medium text-fg` | `text-sm text-muted` (`font-mono` when `mono`); needsYou lines as today |
| done | `grid place-items-center bg-success-soft text-success` + `<Check size={14}/>` | `font-medium text-fg` | as today |
| done (skipped / not-applicable) | `bg-sunken text-muted` + `<Check size={14}/>` | `font-medium text-fg` | `note` as today |
| failed | `grid place-items-center bg-danger-soft text-danger` + `<X size={14}/>` | `font-medium text-fg` | callout + buttons, below |

Failed (np-07). The callout keeps `data-testid="bootstrap-error"` **and stays inside the `<li>`** (the E2E spec looks up the buttons inside the row):

```tsx
<div data-testid="bootstrap-error"
     className="mt-2 flex gap-2 rounded-card border border-danger-fill/40 bg-danger-soft p-3 text-danger-text">
  <TriangleAlert size={16} aria-hidden className="mt-0.5 shrink-0" />
  <div><p className="font-semibold">{s.error.title}</p><p className="text-sm">{s.error.body}</p></div>
</div>
<div className="mt-3 flex flex-wrap gap-2">   {/* buttons below the box, as drawn */}
  <Button variant="primary" size="sm" …>Try again (RefreshCw)</Button>
  {s.canSkip && <Button variant="secondary" size="sm" …>{s.skipLabel}</Button>}
  <Button variant="ghost" size="sm" …>{askAtlas}</Button>
</div>
```

Further rules:

- Drop `role="alert"` (see 3.3) and the red border on the `<li>`.
- Keep the test ids `bootstrap-retry-{key}` and `bootstrap-skip-{key}`, the disabled-while-busy behaviour, the Atlas toast and the `ErrorBox` for refused actions.
- Show Try again only when `s.canRetry`. Today it always shows; the server sets `canRetry` true for every failed step.
- Check the real variant names in `components/ui.tsx` (`secondary` may be the default).

### 3.3 Text as well as colour, and polite announcements

- **State words:** add them to `BOOTSTRAP_WORDS` in `packages/shared/src/bootstrap/words.ts`, the one words file for this job. This is additive only: no DTO or server change.

  ```ts
  stepState: { waiting: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed', skipped: 'Skipped' },
  ```

  The first four come from B2r ("waiting, running, done or failed"). "Skipped" comes from the existing skipped note.
- In each non-empty row, render `<span className="sr-only">{stepState[s.state]}</span>` as a **sibling** of the title `<p>`, not inside it, so `getByText(title)` and the Home-card title stay exact. Shape also carries the state (check, X, spinner, empty ring), so colour is never the only cue.
- **Live region:** add it in `BootstrapStepList`. It is always mounted, outside the `<ol>`, and placed before the content can change:

  ```tsx
  <p className="sr-only" role="status" aria-live="polite" data-testid="bootstrap-live">{announcement}</p>
  ```

  A `useRef<Map<key, state>>` holds the previous step states. On each new `job`, it collects the steps whose state changed and sets the announcement to `"{title}: {stepState[state]}"`, joined by ". ". A failed step adds `". {error.title}"`. The first render with data only fills the map and announces nothing. Pure helper for tests: `export function stepChanges(prev, steps): string`.
- The Atlas toast keeps its own `role="status"`.

### 3.4 Live updates (`apps/web/src/api/queries/bootstrap.ts`)

```ts
/** 2 s while running, 5 s while a step waits on the person (failed), none once done or when the job cannot be read. */
export const bootstrapPollMs = (state: BootstrapJobState | undefined, hasError: boolean): number | false =>
  state === 'done' ? false : hasError && !state ? false : state === 'failed' ? 5_000 : 2_000;

refetchInterval: (q) => bootstrapPollMs(q.state.data?.state, q.state.status === 'error'),
```

- This stays polling of the job query. GWP-235 4.3 and GWP-239 section 3 use polling, and no setup event exists in `ws/invalidate.ts`, so no new transport is needed.
- Polling stops when the job is done (interval false), when the page unmounts (React Query removes the observer), and when the tab is hidden (the default).
- `SettingUp`: `if (job.isError && !job.data) return <ErrorBox …/>`. A failed poll with data keeps showing the last good job, and the next poll recovers.
- Retry: `useRetryStep` already writes the returned job into the cache, so the row leaves `failed` (to waiting or running) at once, with no reload. Polling then switches back to 2 s because the job state is running.
- Done: `SettingUp` already switches to `SetupReady` when `job.state === 'done'`. Keep that.

### 3.5 Home card consistency

Both views read the same DTO fields from the server: `doneCount` (done + skipped), `state`, and the failed step's `title`. The Home card's segment colours (done/skipped = brand, failed = danger, else track) match the page's looks. No code change is needed in `BootstrapProgressCard.tsx`.

The two queries are separate caches. `useStepAction` already invalidates the open-jobs list, and the setup page never shows the Home card, so the two cannot disagree on one screen. Add a test that renders both from one fixture (3.6).

### 3.6 Tests (extend `apps/web/src/test/bootstrap-setup.test.tsx`; no new files)

1. **Five looks.** Render `<SettingUpView />` with no job: eight rows with `data-look="empty"` and `data-state="empty"`, `aria-busy`, no step words. Then render a job with project done, repository skipped, tools failed (with error), starter running and the rest waiting. Assert `data-look` per row, the sr-only state words ("Done", "Failed", "Running", "Waiting"), the marker classes for running and failed, the subtitle `font-mono`, and Save and close coming before the heading in the DOM.
2. **Words.** Title, lead, Save and close, Try again, Skip label and Ask Atlas, all taken from `BOOTSTRAP_WORDS` constants, not literals. Also check that no `role="alert"` is left.
3. **Retry without reload.** Mount `SettingUp` under `MemoryRouter initialEntries={['/new/ID']}` with a `/new/:jobId` route. The GET returns a failed job; the POST retry returns the job with tools `running`. Click `bootstrap-retry-tools` and assert the POST URL. Then assert the row's `data-state` is `running` and `bootstrap-error` is gone, and that `getByTestId('setting-up')` is the **same node** as before the click (no remount).
4. **Live and stop.** Use `vi.useFakeTimers({ shouldAdvanceTime: true })`. The GET returns running (tools running), then running (tools done, starter running), then done. Advance 2 s at a time and assert the rows change, then `setup-ready` shows. Count the fetch calls, advance 10 s, and assert there are no new calls. Mount again on a running job, unmount, advance, and assert there are no new calls. Unit-test `bootstrapPollMs` for all branches: running 2000, failed 5000, done false, error without data false. If the fake timers fight React Query, the `bootstrapPollMs` unit test plus a real-timer `waitFor` (timeout 5 s) is the fallback.
5. **Announcements.** Render the list, then rerender with tools going running → failed. `bootstrap-live` has the text "title tools: Failed. {error title}". The first render announces nothing.
6. **Home consistency.** Render `BootstrapProgressCardView` and `SettingUpView` from one fixture. Both progress bars have the same `aria-valuenow`. The card's "… needs you" names the title of the page's failed row.
7. Keep the existing cases (the not-applicable row, no Skip when it cannot be skipped, the Desk line, ready page, Home card). Run `home.test.tsx`, `setup-hub`, automations, help and releases tests, `pnpm typecheck` and lint.

E2E: `e2e/tests/bootstrap.spec.ts` keeps working unchanged: test ids, `data-state` values, buttons inside the row, and "Try again" as the accessible name. No E2E change is recorded.

## 4. Options considered

| Topic | Options | Choice |
|---|---|---|
| Live transport | (a) keep polling; (b) a new WS event `BootstrapJobChanged` | (a). The card and GWP-235/239 use polling, and (b) needs server events and protocol work. |
| Failed-job interval | 10 s (today) / 5 s / 2 s | 5 s. Meets "a few seconds" and matches Home; 2 s adds load for a state that changes only through people. |
| Empty state | (a) keep `PageSkeleton`; (b) a server "empty" state; (c) frame with empty rows | (c). No server change, no new words, and it reuses the drawn empty ring. |
| State text | (a) visible label per row; (b) sr-only words plus distinct shapes | (b). The boards draw no visible state labels, and the spec forbids invented visible words. |
| Where the words go | web-local constant / shared `BOOTSTRAP_WORDS` | shared. That file is "every sentence of the bootstrap job"; the change is additive and does not touch the DTO. |

## 5. Files to change

- `apps/web/src/components/bootstrap/BootstrapStepList.tsx`: `stepLook`, `stepChanges`, BOOTSTRAP_STEPS order, empty rows, the drawn markers and callout, buttons below the callout, sr-only state words, the polite live region, `job?` prop.
- `apps/web/src/pages/new-project/SettingUp.tsx`: Save and close at the top, the panel around the progress bar and list, progress bar label and value text, optional `job` (empty frame while pending), `isError && !data`.
- `apps/web/src/api/queries/bootstrap.ts`: `bootstrapPollMs` (failed 5 s, no interval when in error without data).
- `packages/shared/src/bootstrap/words.ts`: `BOOTSTRAP_WORDS.stepState` (additive).
- `apps/web/src/test/bootstrap-setup.test.tsx`: the cases in 3.6.
- Not changed: server, DTO, engine, `BootstrapProgressCard.tsx`, `SetupReady`, E2E specs.

## 6. Acceptance criteria mapped to the design

| Acceptance criterion | Design |
|---|---|
| Eight steps in job order, look as on np-06/07/08 | 3.1 order from `BOOTSTRAP_STEPS`; 3.2 table drawn from the board PNGs |
| Every screen word from GW2-01-SPEC 5.6 | 2.3 audit; no new visible words; sr-only state words from B2r |
| Five states renderable, component test each | 3.1 `stepLook`; 2.5 empty; test 3.6-1 |
| Failed: reason plus Try again, back to waiting/running without reload | 3.2 callout from `error`; `useRetryStep` cache write; test 3.6-3 |
| Live without reload; stops when finished or left | 3.4; test 3.6-4 |
| All done shows ready | `SettingUp` as today; test 3.6-4 |
| Home card same progress | 3.5; test 3.6-6 |
| Existing tests, typecheck, lint | 3.6-7; E2E selectors kept |
| Accessible: text plus colour, polite announcements | 3.3 |

## 7. Risks and points for the owner

- **Empty state** is our reading of an undrawn state: the frame with empty-ring rows while loading. The owner may want something else.
- **Handover subtitle:** the board says "She writes…", but the server writes the analyst's name. Kept on purpose, because there is no pronoun data and this is server text.
- **Flow chrome** on the boards (logo plus the four-dash step indicator) is not built. `/new` lives in the app shell. That would be a separate change to the whole new-project flow.
- **Fake timers with React Query** can be fiddly. The fallback is given in 3.6-4.
- Moving Save and close changes no test id the E2E spec uses (it does not click it).
