# GWP-800: start the first tour only on the normal menu, and offer to continue after a reload

## Question

A new customer clicks "Connect this computer" on `/start`, lands on `/workstations?add=1`, and the first-login
tour opens on top of the add-a-computer window. How do we make the tour:

1. wait while setup is still the next step, on any route;
2. wait while any window is open, and start when it closes;
3. start on its own exactly once, on the normal menu, and never again after finish or skip (reload, new sign-in);
4. stay restartable from Help;
5. offer "continue / stop" after a reload in the middle of the tour?

Out of scope: the add window and two-factor flow (GWP-801), tour texts, targets and videos (GWP-802).

## Findings

### How the tour starts today

`apps/web/src/components/tour/Tour.tsx`, `TourProvider`:

```ts
useEffect(() => {
  if (auto.current || hold || !saved || total === 0) return;
  if (saved.status === 'new') { auto.current = true; …; setActive(true); persist('in_progress', 0); }
}, [saved?.status, total, hold]);
```

- `saved` is `me.user.tour` (`{ status: 'new' | 'in_progress' | 'completed' | 'dismissed', step }`), served by
  `tourOf` in `apps/server/src/queries/me.ts` from `users.tour_status / tour_step`, written by `PUT /auth/tour`
  through `useSetTour` (`apps/web/src/api/queries/tour.ts`, serialised queue, optimistic cache update).
- Persisting `in_progress` at once is what already makes the auto start happen only once: after that the status is
  never `new` again. That part is correct and is kept.
- `hold` is `holdTourAt(pathname, setup)` (`apps/web/src/api/queries/setup.ts`) passed by `Shell`
  (`apps/web/src/components/shell/AppShell.tsx`). It returns `false` for every path except `/`. So on
  `/workstations?add=1`, `/integrations?focus=…`, `/new`, `/start/ai` … the tour starts while the organization
  still has `hub.landOnStart === true`. **This is the reported bug.**
- Nothing looks at open windows. The add window (`AddWorkstationWizard` → `Dialog` in `components/ui.tsx`) is a
  Radix Dialog; its `Content` renders `role="dialog"` with `data-state="open"`. `TourProvider` cannot see it.
- `/start` and `/start/involvement` are in the bare frame (`RequireAuth bare`, no `Shell`, no `TourProvider`), so no
  tour there. `/start/ai`, `/start/devices`, `/new`, `/new/:jobId`, `/workstations?add=1` and
  `/integrations?focus=…` are setup pages inside the shell.
- "Setup is next" already exists as a server value: `hub.landOnStart = !allRequiredDone && !projectDone`
  (`apps/server/src/queries/setup-hub.ts`), the same value `RootRedirect` uses to send `/` to `/start`. Guests and
  platform admins get `hub: null`.
- An interrupted tour (status `in_progress`) does not come back on its own today, on purpose: the unit test
  "does not pop up again for an interrupted tour (new login, other device); Help resumes it" and the E2E test
  "an interrupted tour does not pop up again on the next login" lock that in. Nothing tells a reload apart from a new
  login, so there is no continue offer.
- Precedent for "is a window open": `PushPrompt.tsx` already uses
  `document.querySelector('[role="dialog"], [role="alertdialog"]')` and re-checks on a timer.
- `WhatsNewHost` and `PushPrompt` stay away while `tour.active || (tour.available && tour.status === 'new')`. They do
  not wait on open windows in a way that waits on the tour, so a tour that waits for windows cannot deadlock with
  them.
- The only `role="dialog"`/`alertdialog"` elements outside Radix are `SetupInvolvement` (bare frame, no tour),
  `HighRiskApprovalSwitch` and `MergePolicyPanel` (inline confirmations, shown only after a click). No `forceMount`
  anywhere, so a closed Radix dialog or popover is not in the DOM.

### E2E impact

`e2e/tests/tour.spec.ts` test 1 signs the tourist in, lands on `/start` (setup open), then goes to `/desk` and
expects the tour. The phone test does the same with `setTour('new')` and `/desk`. With this change the tour must
**not** open there while setup is next, so both need a change (recorded with `aom e2e-change` for the tester). The
other tests (resume from Help, replay from Help, Help centre, page help) are unaffected: they start the tour by hand
or have it completed.

## Options

### Where "setup is next" is decided

| Option | For | Against |
| --- | --- | --- |
| A. `holdTourAt` holds on every path while `hub.landOnStart` (and while the setup is still loading), plus on the setup-flow paths `/start/*`, `/new`, `/new/*` | One place, uses the server's own value, already fetched by `Shell` | `/new/*` is a heuristic list |
| B. Move the setup query into `TourProvider` | Self-contained | `PlatformShell` has no setup; duplicates the query owner; harder to test |
| C. Compute it from hub steps on the client | Independent of `landOnStart` changes | Duplicates server logic |

**A.** The `/new*` and `/start/*` paths are needed because creating the project flips `landOnStart` to false while
the person is still on the "setting up" page (`/new/:jobId`); the tour should then wait until they leave that page
for a normal one.

### How "a window is open" is detected

| Option | For | Against |
| --- | --- | --- |
| A. DOM check: any `[role="dialog"]` / `[role="alertdialog"]` that is not `data-state="closed"` and not the tour's own UI, watched with a `MutationObserver` only while the tour is waiting to start, plus a short settle delay and a final re-check before starting | Covers every dialog in the app (they are all Radix or carry the role), no changes to dialog code, same idea as `PushPrompt` | DOM-level; a popover (Radix Popover is also `role="dialog"`) counts as a window too, which is acceptable |
| B. A context registry every dialog registers with | Explicit | Touches every dialog, easy to forget for new ones |
| C. Look at `document.body` scroll lock / `pointer-events: none` | Cheap | Only modal dialogs; Radix internals, brittle |

**A.** The settle delay matters: on `/workstations?add=1` the page opens its dialog in the first render, but the Radix
portal mounts one render later (layout effect), so the tour's passive effect can run before the dialog is in the
DOM. Waiting a short quiet period (about 400 ms) with no window and no hold, then re-checking the DOM synchronously
right before starting, closes that race.

### Where the reload state lives

| Option | For | Against |
| --- | --- | --- |
| A. Server status `in_progress` + `step` (already there) for the step, and a per-tab `sessionStorage` marker "the tour was running in this tab for user X" to know it was a reload | A reload is told apart from a new login or another device (sessionStorage survives a reload, not a new tab or device), so the existing "no pop-up on the next login" rule and its tests stay true; no server or `/me` change | Needs care to set and clear the marker |
| B. Offer whenever the server says `in_progress` at load | No client storage | Every existing user who once closed the tab mid-tour (they are `in_progress` forever, since the auto start writes it at once) would suddenly get an offer; breaks the agreed "no pop-up on next login" rule |
| C. New server field "running in session" | Survives across devices | Needs a migration and a `/me` change for no user benefit; a server flag cannot tell a reload from a new tab |

**A.** The started / finished / skipped state and the step stay on the server (requirement 6 is already met by
`tourOf`); only the "this tab was in the middle of it" fact is per tab. No `/me` shape change.

## Recommendation and design

No server change. No new tour mechanism: the same `TourProvider`, `TourContext`, Help `TourCard`.

### 1. `apps/web/src/api/queries/setup.ts`: `holdTourAt` holds everywhere while setup is next

Keep the name and signature (it is called by `Shell` and unit-tested in `setup-hub.test.tsx`), change the rule and its
doc comment:

```ts
/** Setup pages inside the shell: the first tour never opens on them (the person is in the middle of setting up). */
const SETUP_FLOW = /^\/(start(\/|$)|new(\/|$))/;

export function holdTourAt(pathname: string, setup: {…}): boolean {
  if (SETUP_FLOW.test(pathname)) return true;
  if (setup.isPending && !setup.data) return true;   // not known yet: wait, on any route
  return !!setup.data?.hub?.landOnStart;             // setup is still the next step: wait, on any route
}
```

`Shell` stays as it is (`hold={holdTourAt(pathname, setup)}`). An errored setup query (`isPending` false, no data)
does not hold, as today. Guests (`hub: null`) are not held.

Note for GWP-806 (same group, later): if that card changes what `landOnStart` means (setup opening by itself only
once), the tour hold must keep meaning "setup is still the next step" (required steps open and no project); give the
hold its own value then rather than silently following a redirect flag.

### 2. New `apps/web/src/lib/windows.ts`: "is a window open"

```ts
/** The tour's own card and its continue offer carry this attribute and do not count as a window. */
export const TOUR_UI_ATTR = 'data-tour-ui';
const OPEN_WINDOW =
  `[role="dialog"]:not([data-state="closed"]):not([${TOUR_UI_ATTR}]),` +
  `[role="alertdialog"]:not([data-state="closed"]):not([${TOUR_UI_ATTR}])`;

export const anyWindowOpen = (): boolean =>
  typeof document !== 'undefined' && !!document.querySelector(OPEN_WINDOW);

/** True while a dialog or other window is open; watches the page only while `enabled`. */
export function useAnyWindowOpen(enabled: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const check = () => setOpen(anyWindowOpen());
    check();
    const mo = new MutationObserver(check);
    mo.observe(document.body, { childList: true, subtree: true, attributes: true,
                                attributeFilter: ['role', 'data-state'] });
    return () => mo.disconnect();
  }, [enabled]);
  return enabled && open;
}
```

Leave `PushPrompt`'s own `dialogOpen` alone (out of scope; it could reuse this later).

### 3. `apps/web/src/components/tour/Tour.tsx`: the gate, the settle delay, the reload offer

Add `data-tour-ui=""` to the tour `Card`'s `RadixDialog.Content` and to the offer's content.

**Gate** (shared by the auto start and the offer):

```ts
export const TOUR_SETTLE_MS = 400;
const waitingForAuto = !auto.current && saved?.status === 'new';
const waitingForOffer = offer === 'pending';
const windowOpen = useAnyWindowOpen(!active && (waitingForAuto || waitingForOffer));
const clear = !hold && !windowOpen && !!saved && total > 0;
```

**Auto start** (replaces the current effect): when `clear` and `saved.status === 'new'` and not `auto.current`, set a
`TOUR_SETTLE_MS` timer; when it fires, if `anyWindowOpen()` is still false, run the existing start body
(`auto.current = true; … setActive(true); persist('in_progress', 0)`). Any change of `clear`, `hold`,
`saved?.status`, `total` cancels the timer (effect cleanup). Hold is read from props, so a re-render with
`hold=true` cancels it too. Because `in_progress` is persisted at once, the auto start happens once per account,
across reloads and sign-ins, as today.

**Reload marker** (sessionStorage, per tab):

```ts
const RUNNING_KEY = `${BRAND.storagePrefix}-tour-running`;   // value: the user id
```

- Set it (value `me.data.user.id`) whenever the tour becomes active (auto start, `start`, `resume`, continue): an
  effect on `active === true`.
- Remove it in `close()` (Finish, Skip, Escape, Read more, the workstation offer) and on Stop.
- Never remove it on mount or unmount (a reload must leave it in place). Wrap reads and writes in try/catch, as the
  sidebar key in `AppShell` does (storage may be blocked; then there is simply no offer).

**Offer state**: `offer: 'none' | 'pending' | 'shown'`, decided once when `saved` first arrives and the tour is not
active:

- marker equals this user's id **and** `saved.status === 'in_progress'` → `'pending'`;
- marker present but status `completed` / `dismissed` / `new`, or another user's id → remove the marker, `'none'`.

When `offer === 'pending'` and the gate is `clear`, after the same settle delay and re-check, set `'shown'`.

The offer is a small Radix dialog in the same portal (reuse the card's styling and `place(null, …)` centring, or a
plain centred card), `data-testid="tour-continue-offer"`, `data-tour-ui`, title "Continue the tour?", text
"You were at step {saved.step + 1} of {total}." (run through `t.reword` like the card), two buttons:

- `data-testid="tour-continue"`, primary, "Continue": `setOffer('none')` then the existing `resume()` (opens at
  `min(saved.step, total - 1)`, persists `in_progress`, sets the marker again).
- `data-testid="tour-stop"`, secondary, "Stop": `setOffer('none')`, remove the marker,
  `persist('dismissed', saved.step)` (same as Skip: it never auto-starts again, Help can resume or replay).
- Escape = Stop, outside clicks ignored (as the card does).

Manual `start()` / `resume()` (Help, palette, page help) are **not** gated: Help restart works at any time, also
while setup is open, as today. If they are called while the offer is shown, clear the offer first.

**`TourApi`**: add one field, additive (keep every existing field and meaning):

```ts
/** The "continue the tour?" offer after a reload is waiting or on screen. */
offering: boolean;
```

`NO_TOUR.offering = false`. Do not fold it into `active` (`active` drives `onActive` → the phone drawer's
`modal={!tourOn}` and the `data-tour-active` styling on the "?" button).

### 4. `WhatsNew.tsx` and `PushPrompt.tsx`

`tourBusy` becomes `tour.active || tour.offering || (tour.available && tour.status === 'new')`, so neither opens on
top of the continue offer or grabs the screen just before it. This is the only change in those files.

### 5. Help (`apps/web/src/pages/Help.tsx`)

No change needed: `TourCard` keeps "Take / Replay the tour" (`tour.start`) and "Resume the tour" (`tour.resume`).
Only check it still renders with the extra `offering` field.

### Files

| File | Change |
| --- | --- |
| `apps/web/src/api/queries/setup.ts` | `holdTourAt` rule and doc comment |
| `apps/web/src/lib/windows.ts` (new) | `anyWindowOpen`, `useAnyWindowOpen`, `TOUR_UI_ATTR` |
| `apps/web/src/components/tour/Tour.tsx` | gate + settle delay, sessionStorage marker, continue offer, `data-tour-ui`, `offering` |
| `apps/web/src/components/tour/TourContext.tsx` | `offering` in `TourApi` and `NO_TOUR` |
| `apps/web/src/components/whatsnew/WhatsNew.tsx`, `apps/web/src/components/push/PushPrompt.tsx` | `tourBusy` includes `offering` |
| `apps/web/src/test/tour.test.tsx`, `apps/web/src/test/setup-hub.test.tsx` | tests below |
| `e2e/tests/tour.spec.ts` | tester (see E2E) |

`AppShell.tsx`, `PlatformShell.tsx`, `Help.tsx`, the server and `/me`: no change. Search for every object literal
typed `TourApi` (tests that provide a fake context) and add `offering: false`.

Estimated size: about 150 to 200 changed lines of product code plus tests.

## Risks

- **Members whose organization is not set up** never get the tour on their own until an Owner or Admin finishes
  setup (`landOnStart` is per organization). That is what the card asks ("setup is the next step"); Help works.
- **A popover counts as a window.** Opening the search palette or a menu popover delays the start until it closes;
  harmless.
- **Settle delay vs tests.** 400 ms is below Testing Library's default 1000 ms `findBy*` timeout; tests that wait for
  the tour already use `findBy*`. Export `TOUR_SETTLE_MS` so tests can wait on it explicitly when they assert that
  nothing opened.
- **sessionStorage in tests** persists between tests in one file under jsdom: clear it in `beforeEach`.
- **Reload while a window is open** (for example the add window after GWP-801 stops re-opening it, or WhatsNew): the
  offer waits for it, like the auto start.
- **Desktop app**: it is a web view; sessionStorage behaves the same across a reload. No `/me` change, so no
  compatibility issue.

## Acceptance criteria → design → tests

| Acceptance criterion | Design | Unit test (apps/web) |
| --- | --- | --- |
| No tour on any route while setup is next (`/start` → `/workstations?add=1`) | §1 `holdTourAt` holds on every path while `landOnStart` or loading, and on `/start/*`, `/new*` | `setup-hub.test.tsx`: `holdTourAt('/workstations', landing)` true, `('/desk', landing)` true, `('/desk', {isPending:true})` true, `('/new/abc', staying)` true, `('/start/ai', staying)` true, `('/desk', staying)` false, `('/desk', {hub:null})` false (rewrite the two existing cases that expect false on `/desk`). `tour.test.tsx`: a harness on `MemoryRouter initialEntries={['/workstations?add=1']}` that calls `useSetupChecklist()` + `holdTourAt(useLocation().pathname, setup)` and passes it to `TourProvider`, with `/api/setup-checklist` returning `landOnStart: true`: after `TOUR_SETTLE_MS` + margin no `tour`, no PUT; switch the mock to `landOnStart: false` and refetch: the tour opens |
| No start while a window is open; starts when it closes | §2 + §3 gate, settle delay, final DOM re-check | status `new`, a `<div role="dialog">` (or a Radix `Dialog`) rendered inside the provider: no tour, no PUT after the settle time; remove it: `findByTestId('tour')`, PUT `in_progress` 0. Also: a dialog appearing during the settle delay cancels the start |
| Starts once on the normal menu; never again after finish/skip, reload or sign-in | §3 auto start persists `in_progress` at once (kept); server status survives reload and sign-in | existing "opens for a user who never saw it" and "does not open for completed/dismissed/no state" stay green; new: start, unmount, remount with the server now `in_progress` and **no** marker → no tour and no offer (new sign-in / other tab) |
| Restart from Help at any time | §3 manual `start` / `resume` not gated | `help.test.tsx` or `tour.test.tsx`: status `completed` → Help "Replay the tour" (`help-replay-tour`) opens step 1; the same with `hold` true (setup still open) still opens it |
| Reload mid-tour offers continue at the same step; stop ends it | §3 sessionStorage marker + offer | tour started, Next twice (step 2 saved), unmount, remount with a fresh `QueryClient` (simulated reload; marker still in sessionStorage): `tour-continue-offer` shown, no tour; Continue → `tour-progress` shows that step, PUT `in_progress` 2. Second case: Stop → PUT `dismissed` 2, no tour, marker gone; remount → no offer, no tour. Third: marker present but server `dismissed` → no offer, marker removed |
| Tests cover the points above | as listed | as listed |

Keep the existing test "does not pop up again for an interrupted tour (new login, other device); Help resumes it"
unchanged: with no marker in sessionStorage it still holds.

## E2E (tester, not the builder)

`e2e/tests/tour.spec.ts` needs a change (recorded with `aom e2e-change`):

- Test 1 ("a new user is shown the tour on the first login…"): after landing on `/start`, going to `/desk` (and to
  `/workstations?add=1`) must show **no** tour while setup is open; then make setup not the next step for the
  tourist's organization (for example create a project in it through the API or DB helper) and go to `/desk`: the
  tour opens. The rest of the test stays.
- The phone test (`setTour('new')`, `/desk`) runs while the tourist's organization is still not set up: it needs the
  same "setup done" precondition, or it must run after test 1 has set it up.
- New coverage (tester's normal work): reload mid-tour shows `tour-continue-offer`; Continue resumes at the same
  step; Stop stores `dismissed` and a reload shows nothing; the add window (`/workstations?add=1`) with a set-up
  organization and status `new`: the tour opens only after the window is closed.
