# GWP-801: the add-a-computer window asks for two-factor on open and reopens after a reload

## Question

A new customer clicks "Connect this computer" on `/start`, lands on `/workstations?add=1`, and gets a
"Confirm it's you" (step-up) question before clicking anything. After they close the window, a reload opens
the window and the question again. Why, and what is the smallest change that asks for the installer code only
when a button needs it and leaves the window closed after a reload?

## Findings

1. **The code request on open.** `apps/web/src/components/workstations/AddWorkstationWizard.tsx:74-82` has a
   `useEffect` on `[open, os, where]` that calls `create.mutate(...)` (`useCreateInstaller`, `POST
   /api/workstations/installers`) as soon as the dialog is open with `where` `local` or `server`. The server
   route (`apps/server/src/routes/installer.ts:92-101`) calls `requireStepUp`, so a stale session gets
   `403 step_up_required`. The API client (`apps/web/src/api/client.ts:38-48`) passes that to the root
   `StepUpHost`, which opens "Confirm it's you". The question therefore follows the window opening, not a click.
2. **Other automatic requests in the same component.**
   - Changing the OS (`os-*` radio) or clicking "A server that is always on" (which sets `os` to `linux`)
     reruns the same effect and requests a new code.
   - `onBlur` of the name field (lines 197-205) requests a new code when a session exists.
   - `ErrorBox onRetry` (line 212) requests again (a click, so fine).
3. **Cancelling the question.** `StepUpHost` resolves `false`, `api()` rethrows the original
   `ApiError(403, 'step_up_required', "confirm it's you to continue")`. The wizard shows it through
   `<ErrorBox error={create.error}>` as a red alert with "Try again", which reads as a failure. The desktop app
   card (`DesktopAppDownload.tsx:141`) does the same for its "Download and open" button (`POST
   /api/workstations/desktop-links` also calls `requireStepUp`, `installer.ts:108-116`). That button is
   already click-only; only its cancel display is wrong.
4. **The address keeps `add=1`.** `apps/web/src/pages/Workstations.tsx:113-114`:
   `const [params] = useSearchParams(); const [addOpen, setAddOpen] = useState(() => params.get('add') === '1');`
   `onOpenChange={setAddOpen}` never touches the URL, so a reload (or Back then Forward) reopens it.
5. **Who links to `?add=1`.** The server setup hub (`apps/server/src/queries/setup-hub.ts:65`, the `/start`
   "Connect this computer" row), the setup checklist (`setup-checklist.ts:345,374`), `BuildSomething.tsx:62`,
   `health/lines.ts:147`, `SettingsComputers.tsx:56,69` and the tour (`lib/tour.ts:384`). None of them change:
   arriving with `add=1` still opens the window once.
6. **The nested dialog.** Both dialogs are Radix dialogs. Radix keeps one global layer and focus-scope stack,
   so Escape or Cancel closes only the top "Confirm it's you" dialog and focus goes back to the element that was
   focused when it opened. The wizard's `close()` is not called. For focus to land back on the button, the
   button must still be in the page and **not `disabled`** when the step-up dialog closes. While the request
   waits for the step-up answer, `create.isPending` is still true.
7. **Tests today.** `apps/web/src/test/add-workstation.test.tsx` renders `<Workstations />` in a
   `MemoryRouter` with a `fetch` stub. Every wizard test expects `install-command` straight after opening, so
   these tests change with this card. `desktop-app-download.test.tsx` covers the desktop card.
   `step-up-dialog.test.tsx` and `target-signing-form.test.tsx` show the two ways to drive step-up in tests:
   render `<StepUpHost />`, or `setStepUpHandler(async () => false)`.
8. **Server.** `apps/server/src/auth/step-up.ts` is unchanged. The E2E servers run with
   `AOM_STEP_UP_WINDOW_SEC=86400` (`e2e/global-setup.ts:185`), so E2E runs never see the question. Only the
   extra click matters for them.

## Options

| | Option | For | Against |
|---|---|---|---|
| A | Show the guide steps at once. The command step shows **Get the command** until clicked. After the first click in this opening, OS, where and name changes request a new command on their own, as today. | Smallest diff (a `wanted` gate on the existing effect). Keeps OS switching smooth after the person has confirmed once (the step-up window is still fresh). Most existing tests and specs need only one extra click. | An OS click after the first command can, in theory, ask again if the step-up window ran out in between. That still follows a click. |
| B | Every new command needs an explicit button press (OS or name changes reset to the button). | Strictest reading of "only buttons ask". | More clicks for the person. More existing tests and E2E specs change (OS-switch flows need a click each time). |
| C | Ask for step-up proactively before the wizard opens. | (none) | It is the bug itself. |

For the URL:

| | Option | For | Against |
|---|---|---|---|
| U1 | Remove `add` (with `replace`) when the window closes. | Matches the card text exactly. `/start` → window still works. E2E `toHaveURL(/add=1/)` checks right after arrival still pass. | A reload *while open* reopens it, which is intended. |
| U2 | Remove `add` as soon as the page reads it. | No reopen ever. | Breaks the existing `toHaveURL(/\/workstations\?add=1/)` checks in `setup-hub.spec.ts:61` and `tour.spec.ts:147`. A reload while the window is open loses the window. |

## Recommendation

**Option A + U1.**

## Design

### 1. `apps/web/src/api/client.ts`: a shared test for "the person cancelled the question"

Add one exported helper next to `ApiError`, so the wizard and the desktop card read the same way:

```ts
/** The guarded request was refused because the person cancelled "Confirm it's you" (or it was asked twice). */
export const isStepUpRefused = (e: unknown): boolean => e instanceof ApiError && e.code === 'step_up_required';
```

(`TargetSigningDialog.tsx:57` has the same expression inline. Do not change that dialog in this card. Its
message is deliberate.)

### 2. `AddWorkstationWizard.tsx`

State and request:

```ts
// The person asked for a command in this opening; until then nothing is requested (no step-up question on open).
const [wanted, setWanted] = useState(false);

const request = () => {
  made.current = `${os}`;
  setSession(null);
  create.mutate(
    { os, ...(name.trim() ? { name: name.trim() } : {}) },
    {
      onSuccess: (s) => setSession(s),
      // cancelled "Confirm it's you": back to the button, nothing shown as failed
      onError: (e) => { if (isStepUpRefused(e)) { setWanted(false); made.current = ''; } },
    },
  );
};
const getCommand = () => { if (create.isPending) return; setWanted(true); request(); };

useEffect(() => {
  if (!open || !wanted || (where !== 'local' && where !== 'server')) return;
  if (made.current === `${os}` && (session || create.isPending)) return;
  request();
}, [open, os, where, wanted]);   // keep the biome-ignore comment, reworded
```

- The effect no longer runs on open. It only re-requests for an OS or where change after the person clicked
  once (`wanted`). Skip the request when one for the same OS is already pending, so the click and the effect
  do not send two requests. The simplest way: `getCommand` only calls `setWanted(true)` and lets the effect
  send the request, or `getCommand` sends it and the effect sees `made.current === os` and `isPending`. Pick
  one, and the "exactly one request per click" test must pass.
- `close(false)`: also `setWanted(false)`, as it already resets `made`, `session` and `create`.
- Name `onBlur`: keep requesting a fresh session only when `wanted && session` (today: `if (session)`, which
  already implies a click). No change in behaviour, but read it again after the edit.
- `ErrorBox`: `error={isStepUpRefused(create.error) ? null : create.error}`, `onRetry={getCommand}` (today
  `onRetry` drops the name: `create.mutate({ os })`; reuse the same body).

Rendering (for `where` `local` or `server`):

- Section **"2. Run the installer on that computer"** (`install-steps`, the guide list and the "What will this
  change" disclosure) is now **always** shown, not only when `session` exists. In the list item that has
  `s.command`:
  - `session` exists → `<CommandBox session={session} />` (unchanged).
  - otherwise → a primary `Button` **"Get the command"**, `data-testid="get-install-command"`, with
    `onClick={getCommand}`. While `create.isPending`, show the existing `Spinner` "Preparing your install
    command" next to it and set `aria-busy`. **Do not use `disabled`**, so that the step-up dialog can give
    focus back to the button on Cancel (finding 6). The click guard in `getCommand` stops double requests.
  - Below the button, a one-line hint: "You may be asked to confirm it's you." (Optional. Keep it short.)
  - The `ErrorBox` (non-step-up errors only) moves inside this item, under the button.
- Remove the old top-level `create.isPending && !session && <Spinner …>` and `ErrorBox`. They now live in the
  command item.
- Section **"3. Watch it connect"** (`Progress`) stays as it is: only when `session` exists.
- `DesktopAppSection`, `SignedRunnersInstallNote`, the OS and flavour radios, the name field, the VPS and
  Codespace forms (`where` `vps` or `codespaces`), "Pair it with a code instead", and `Progress` with
  `OfficeProgress` do not change.

Buttons that need the installer code, and how each behaves after the change:

| Control | Needs a code? | After the change |
|---|---|---|
| Window opens (`?add=1`, "Add a workstation", empty state, `ReinstallRequired`) | no | nothing requested |
| **Get the command** (new) | yes | requests; step-up if stale |
| ErrorBox **Try again** | yes | requests (same as Get the command) |
| OS radio, "A server that is always on" tile | only after Get the command was clicked in this opening | re-requests for the new OS (as today) |
| Name field blur | only when a command is already shown | re-requests (as today) |
| Copy command / Download the script | no (uses the session already fetched) | unchanged |
| Desktop **Download and open** / **Download again** | yes (desktop link, also step-up) | already click-only; on Cancel show no error (section 3 below) |
| VPS / Codespace forms | own requests on submit | unchanged |

### 3. `DesktopAppDownload.tsx` (one line)

`<ErrorBox error={isStepUpRefused(create.error) ? null : create.error} onRetry={start} />`. The button is
already enabled again once the mutation settles. This meets "cancel returns to the button, no error" for the
other button in the window that needs a code.

### 4. `apps/web/src/pages/Workstations.tsx`: drop `add=1` on close

```ts
const [params, setParams] = useSearchParams();
const [addOpen, setAddOpen] = useState(() => params.get('add') === '1');
const onAddOpenChange = (o: boolean) => {
  setAddOpen(o);
  if (!o && params.has('add'))
    setParams((p) => { const n = new URLSearchParams(p); n.delete('add'); return n; }, { replace: true });
};
…
<AddWorkstationWizard open={addOpen} onOpenChange={onAddOpenChange} … />
```

- `replace: true` means no new history entry: Back from `/workstations` still goes to `/start`. Other params
  (`open`, `devopsRequest`) are kept. Follow the `setParams(next, { replace: true })` convention of
  `Interests.tsx:40` and `Desk.tsx:222`. The functional form is in react-router 7, which this app uses.
- Every way of closing goes through `onOpenChange(false)`: the X button, Escape, the outside click, Done in
  `Progress`, VPS or Codespace `onDone`, "Pair it with a code instead", and the help links in
  `InstallFailure`. All of them strip the param.
- Do **not** add an effect that opens the window on a later `add=1` change. That would be a behaviour change
  outside this card.

### Data model, API, server

None. No shared schema, route or `step-up.ts` change. The server still demands a fresh step-up for both
installer routes.

## Tests (`apps/web/src/test/add-workstation.test.tsx`, unit, vitest)

Update the existing tests: after opening, click `get-install-command` before expecting `install-command`. The
OS-switch test stays as it is after one click: `created` is `['linux', 'windows']`. Add the following tests
(map to the acceptance criteria):

| AC | Test |
|---|---|
| 1 Open shows no question and sends no request | Render `<Workstations />` in `MemoryRouter initialEntries={['/workstations?add=1']}` with `<StepUpHost />` in the tree. Wait for `add-workstation`. Assert `created` is empty, no "Confirm it's you" dialog, `install-steps` visible, `get-install-command` visible. Also: open from the empty state gives `created` empty. |
| 2 Click asks for step-up, then shows the command | `fetch` stub: the first `POST /api/workstations/installers` answers `403 {error:{code:'step_up_required',details:{method:'totp'}}}`, `POST /api/auth/step-up` answers ok, the retry answers 201. Click Get the command, "Confirm it's you" shows, type a code and click `step-up-submit`, then `install-command` shows. |
| 3 Cancel returns to the button | The same 403 stub. Click Get the command, then **Cancel** in "Confirm it's you". The `add-workstation` dialog is still open, `get-install-command` is present and not disabled, there is no `role="alert"` inside `add-workstation`, and `created` has length 1. Click the button again and the question shows again (a second request). Optional: focus is on the button. |
| 4 `add=1` removed on close, no reopen | Add a `LocationProbe` (`useLocation` written to a `data-testid` or a ref). Open via `?add=1`, close (the "Close dialog" button). The probe's `search` has no `add`. Unmount, then render again at the probe's location: no `add-workstation`, no request. A history test with `initialEntries={['/start','/workstations?add=1']}, initialIndex={1}`: after closing, history did not grow (replace). |
| 5 `/start` link opens once | Covered by the first row (arrival with `?add=1` opens it). The link itself is the server's `setup-hub.ts` and the existing E2E `setup-hub.spec.ts`. |
| no code request on OS change before a click | Open, click `os-windows` and `where-server`: `created` is still empty. |
| other paths | The existing tests stay green: `pair-with-code`, the VPS and Codespace forms in `cloud-workstations.test.tsx`, and `desktop-app-download.test.tsx`. Add one desktop test: Download and open with a step-up cancel (`setStepUpHandler(async () => false)` plus a 403 stub) shows no alert, and the button is enabled. |

The tests need `<StepUpHost />` in the tree (from `components/auth/StepUpDialog.tsx`). Radix hides the
wizard from the accessibility tree while the step-up dialog is open, so query the wizard by `data-testid`
there. Run with `pnpm --filter web exec vitest run src/test/add-workstation.test.tsx` (and the desktop and
cloud files), one file at a time.

## E2E specs that change (for the tester, not the builder)

Opening the wizard no longer shows `install-command` by itself. These existing specs must click
`get-install-command` after the window opens and before they read the command or `install-progress`:

- `e2e/tests/installer.spec.ts` (around lines 44-48, 146-147, 175-181; the OS-switch part needs no other
  change)
- `e2e/tests/office-only.spec.ts` (around 39-43)
- `e2e/tests/guide-screenshots.spec.ts` (around 2482-2486)
- `e2e/video/getting-started.spec.ts` (around 155-162: `install-progress` needs the click)
- `e2e/video/overview.spec.ts` (around 572-578)
- `e2e/video/workstations.spec.ts` (around 65-75)

`setup-hub.spec.ts`, `tour.spec.ts`, `desktop-link.spec.ts` and `desktop-release.spec.ts` keep working:
they check only that the window shows, the URL on arrival, or the desktop card.

## Risks

- **Overlap with GWP-797** (held; it waits for GWP-796), which also edits `AddWorkstationWizard.tsx`
  (`Progress` and `Where`). This card touches the effect, the request, and the render of the steps section,
  not `Progress`. Expect a small textual merge.
- **The tour card GWP-800 and GWP-802** must not be touched. `lib/tour.ts:384` links to `?add=1` and keeps
  working.
- **Double request** if both the click and the effect send. The "exactly one request per click" assertion
  (`created.length === 1`) guards this.
- **Copy of the expired text** ("Choose your system again (or reopen this window) to get a new one") stays
  true: after reopening, Get the command gets a new command. No change.

## Acceptance criteria → design

1. Open with no question and no request: the effect is gated on `wanted` (§2). Test row 1.
2. The click asks, then shows the command: `getCommand` plus the API client's existing step-up retry (§2).
   Test row 2.
3. Cancel returns to the same step with the button: `isStepUpRefused` resets `wanted`, no `ErrorBox`, the
   button is not disabled (§1, §2, §3). Test row 3.
4. `add=1` is gone after close, and a reload does not reopen: `onAddOpenChange` with `replace` (§4). Test
   row 4.
5. `/start` "Connect this computer" still opens once: the initial state from `?add=1` is unchanged (§4). Test
   row 1 and E2E `setup-hub.spec.ts`.
6. Automated tests: the table above.
