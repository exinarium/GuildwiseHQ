# GWP-859 Environments: clear text when a computer is not connected or gives no answer

Part 1 of owner's card 228 (backlog item eaba7a62). Part 2 (the hold text that contradicts itself) is GWP-860 and is not
in this design.

First design: development at `be7a1b365`, before GWP-855 landed. **Revised at `76699a647`, after GWP-855 merged.**
Section 7 records which assumptions held and what changed. In short: the notice needs a full `ComputerWaitDto` and its two
sentences are about a save; the one-minute limit is a shared constant `NO_ANSWER_AFTER_MS`; the notice already has an
action button slot. Sections 4.2, 4.1 (one line) and 7 changed. The rest stands as first written.

## 1. The question

The place choice and its Check again (EnvironmentDialog → FoundApps) and the Add a server dialog (AddServerDialog and its
ServerLook step) spin forever when the computer is offline or never answers. What has to change so that every one of these
waits ends in one of three ways: an answer, "not connected", or "no answer" after one minute? A late answer must still
replace the notice. This is a web-only change. Can the web tell "not connected" apart from "no answer" with what the API
returns today?

## 2. Findings

### 2.1 Why it spins

`apps/web/src/components/environments/useProbeFlow.ts`:

```ts
const fresh = !!asked && !!current && current.id !== asked.before;
const loading = !!asked && !fresh && !probe.isError;
```

`POST /projects/:id/delivery/probe` queues a durable `deploy.probe` command and answers 202. The answer comes later, as a
new row in `SetupStateDto.probes`. Nothing ends `loading` except a new row or a failed POST, so a computer that does not
answer keeps the spinner on forever.

### 2.2 The web can already tell "not connected" apart (no server change)

1. **At ask time.** `requestProbe` (apps/server/src/delivery/probes.ts:97-99) calls `setupBlockedReason`. For an offline
   computer that throws `409 { error: { code: 'workstation_offline', message: '<name> is offline.' } }`. The web client
   turns this into `ApiError` with `code === 'workstation_offline'` (apps/web/src/api/client.ts). An outdated runner gives
   `runner_outdated`, which is a different case and keeps today's text.
2. **While waiting.** `SetupStateDto.workstations[]` has `connected: boolean` for every computer of the project
   (apps/server/src/delivery/setup.ts:147-171). Both dialogs already poll the setup state every 3 s
   (`useSetupState(projectId, true)` in EnvironmentDialog.tsx:120 and AddPlaceDialogs.tsx:28), and socket events also
   invalidate it. A computer that drops after the command was queued therefore shows up as `connected: false` within about
   3 s.
3. **No answer.** The computer is connected and nothing comes back. The web has to measure this on the browser clock,
   because the probe has no server-side wait state. (GWP-855's server `no_answer` covers only the publish command.)

So: **no server change and no question to the owner.** The constraint "If the web cannot tell, say so before any server
change" does not apply.

### 2.3 Where it spins today (all users of useProbeFlow)

| Screen | Code | Today when offline / silent |
| --- | --- | --- |
| Place choice ("How is it started?") | EnvironmentDialog.tsx:~667-706 → FoundApps.tsx:76-81 | `flow.loading` spinner; never ends if the computer drops or stays silent. A 409 at ask time shows the raw ErrorBox "X is offline." with no Try again. |
| Check again (FoundApps `onAgain` → `lookAt`) | FoundApps.tsx:89, 228 | same flow, same result |
| Follow-up looks (health URLs after a look, `pickStack`, PrepareServer `onPrepared`) | EnvironmentDialog.tsx:243-253, 315-321, 694-701 | same flow; the FoundApps list hides behind the spinner (`!loading && report`) |
| "Check this address" (details step) | EnvDetails.tsx:244 `loading={checking}` | button spinner forever; after an error, no text at all (flow.error is not passed in) |
| Add a server: server list | AddPlaceDialogs.tsx:96-105 | spinner forever. Also: `usable` filters on `canProbe` (false when offline), so a computer that drops makes `wsId` `''` while `asked` is still set. If the only computer is offline when the dialog opens, `wsId` is `''`, nothing is asked, and no text explains why. |
| Add a server: ServerLook ("Looking at <alias>") | AddPlaceDialogs.tsx:245 `(loading \|\| !probe)` | **spins forever even after loading ends**, because a new host has no probe row. It also looks the row up by `wsId`, while `connected()` asks with `c.workstationId`, so when the two differ it never finds the answer. |

Not on useProbeFlow and left unchanged (card constraint): PlacesPanel.tsx:47, EnvironmentCard.tsx:112 (its own
useProbe), MoveWizard.tsx:128/477. The AddServerDialog opened from EnvironmentCard.tsx (~705), ProjectEnvironments.tsx
(~626), ProjectWhereItRuns.tsx and EnvironmentDialog.tsx:~900 is the same component. Fixing it once covers all four entry
points (requirement 5).

### 2.4 What already exists for "computer did not answer"

- `apps/web/src/lib/useAnswerWait.ts` (GWP-831): `CHECK_ANSWER_TIMEOUT_MS = 60_000` (the web's one-minute limit),
  `useWaitTimeout(key, ms)` and `useAnswerWait`. Also `WaitStatus` and `WAIT_WORDS`/`HEALTH_WORDS`
  (components/health/words.ts; `HEALTH_WORDS.tryAgain === 'Try again'`).
- `useAnswerWait` does **not** fit useProbeFlow. Its `start()` is ignored while a wait runs, and useProbeFlow is asked again
  while waiting (follow-up asks, a new place). It also takes the "before" stamp from the previous render, which belongs to
  the previous asked scope/host, so a new key would count as answered at once with a stale row. `useWaitTimeout(key)` fits:
  a new key starts a new minute, and null stops it.
- **Landed with GWP-855** (read at `76699a647`):
  - `apps/web/src/components/ComputerWaitNotice.tsx`: `ComputerWaitNotice({ wait: ComputerWaitDto, subject?, onSaveAgain?,
    saveAgainLabel = 'Save again', saveAgainBusy?, closable?, testId = 'computer-wait' })`. For `not_connected` and
    `no_answer` it renders a warning `Callout` (`role="status"`, `data-testid={testId}`, `data-state={wait.state}`) with
    the action button `${testId}-save-again` when `onSaveAgain` is given. The two sentences are inline and are about a
    save: "`<name>` is not connected, so nothing was written. Connect it, then save again." and "`<name>` has not
    answered for a minute. Nothing was written yet. Check that it is on and connected, then save again." It calls
    `useWorkstationCli(wait.computer?.workstationId)`, which reads `GET /workstations` when an id is given.
  - `packages/shared/src/api/workstation-holds.ts` (exported from `@aom/shared`): `ComputerWaitDto = { state, since,
    computer: { workstationId, name, online, holdId, reason, approveCommand, deskItemId, expiresAt } | null }`, and
    `NO_ANSWER_AFTER_MS = 60_000`, which the server's publish-wait.ts uses.
  - GWP-855 changed EnvironmentDialog.tsx (the saving flag and the EnvReview notice only), EnvironmentCard.tsx,
    EnvReview.tsx and ProjectEnvironments.tsx. It did not change useProbeFlow, FoundApps, EnvDetails, AddPlaceDialogs or
    useAnswerWait.

## 3. Options

| Option | What | Verdict |
| --- | --- | --- |
| A. Timer and notice in each screen | each dialog keeps its own timeout | Rejected: four copies, and requirement 5 asks for the same behaviour everywhere |
| B. Rebuild useProbeFlow on `useAnswerWait` | reuse the click-wait hook | Rejected: second `ask()` while waiting is dropped; stale "before" stamp (2.4) |
| **C. useProbeFlow owns the outcome (`phase`) with `useWaitTimeout`, plus one small `ProbeWaitNotice` that renders GWP-855's notice** | one place for the logic and one for the text; screens add one line | **Chosen** |
| D. Server-side probe wait state | the server says not_connected / no_answer per probe | Rejected: the card says web only, and 2.2 shows the web already has the facts |

## 4. Design

### 4.1 `useProbeFlow.ts` (rewrite, about 50 lines)

New signature: `useProbeFlow(projectId, probes, workstations)`. The two callers pass `s.workstations`. The return keeps
`ask`, `loading`, `error`, `result` and `asked` so that the current call sites keep compiling, and adds `phase`,
`computerName` and `retry`. (Revised: `asked` also keeps `at`, the ask time, for the notice's `since`.)

```ts
import type { ProbeRequest, SetupProbeDto, SetupWorkstationDto } from '@aom/shared';
import { useRef, useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { useProbe } from '../../api/queries/deploy-setup.ts';
import { useWaitTimeout } from '../../lib/useAnswerWait.ts'; // default = CHECK_ANSWER_TIMEOUT_MS = NO_ANSWER_AFTER_MS (7.2)

export type ProbePhase = 'idle' | 'waiting' | 'answered' | 'not_connected' | 'no_answer';

/** The probe POST was refused because the computer is offline (requestProbe → setupBlockedReason). */
const isNotConnected = (e: unknown) => e instanceof ApiError && e.code === 'workstation_offline';

export function useProbeFlow(projectId: string, probes: SetupProbeDto[], workstations: SetupWorkstationDto[]) {
  const probe = useProbe(projectId);
  const seq = useRef(0);
  const last = useRef<(ProbeRequest & { workstationId: string }) | null>(null);
  const [asked, setAsked] = useState<{
    n: number; at: string; scope: string; workstationId: string; host: string | null; before: string | null; refused: boolean;
  } | null>(null);
  const find = /* unchanged */;
  const ask = (req: ProbeRequest & { workstationId: string }) => {
    const host = req.scope === 'ssh_target' ? (req.host ?? null) : null;
    const n = ++seq.current;
    last.current = req;
    setAsked({ n, at: new Date().toISOString(), scope: req.scope, workstationId: req.workstationId, host,
               before: find(req.scope, req.workstationId, host)?.id ?? null, refused: false });
    probe.mutate(req, {
      // only the newest ask may change the state; an offline refusal is an outcome, any other error ends the wait as today
      onError: (e) => setAsked((a) => (a?.n !== n ? a : isNotConnected(e) ? { ...a, refused: true } : null)),
    });
  };
  const retry = () => { if (last.current) ask(last.current); };

  const current = asked ? find(asked.scope, asked.workstationId, asked.host) : undefined;
  const fresh = !!asked && !!current && current.id !== asked.before;
  const computer = asked ? workstations.find((w) => w.id === asked.workstationId) : undefined;
  const notConnected = !!asked && !fresh && (asked.refused || computer?.connected === false);
  // the minute counts from the ask, whatever the computer does in between; a new ask (n) starts a new minute
  const late = useWaitTimeout(asked && !fresh ? `probe:${asked.n}` : null);
  const phase: ProbePhase = !asked ? 'idle' : fresh ? 'answered' : notConnected ? 'not_connected' : late ? 'no_answer' : 'waiting';
  return {
    ask, retry, phase,
    loading: phase === 'waiting',
    computer: computer ?? null,          // for the notice (7.1)
    computerName: computer?.name ?? null,
    error: asked?.refused ? null : probe.error, // the notice says it; no second "X is offline." box
    result: fresh ? current : undefined,
    asked,
  };
}
export type ProbeFlow = ReturnType<typeof useProbeFlow>;
```

Rules this encodes (each one is tested):
- The order of priority is **answered > not_connected > no_answer > waiting**. A late answer (requirement 4) wins over both
  notices, because `fresh` is checked first and the setup state keeps polling while the notice is shown. A computer that
  comes back and answers the queued command also turns the state to `answered`.
- `retry()` sends the same request again. The new `n` gives a new minute and `phase` goes back to `waiting`, so the
  spinner shows again (requirement 3). Try again after a not-connected refusal sends the POST again, which is the honest
  check.
- Other errors (403, `runner_outdated`, `host_required`) work as today: `asked` becomes null, `phase` is `idle`, and the
  ErrorBox shows the server text.
- A computer that answers in time: `fresh` turns true before the minute is up. `loading`, `result` and the follow-up effects
  are the same as today (requirement 5 / AC5).
- No literal `60_000` in this file. The limit is the default of `useWaitTimeout` (see 7.2).
- `ask` stays a plain function as today. Its callers' effects already guard with refs (`asked` in AddServerDialog,
  `followUp` in EnvironmentDialog), so a new identity per render does not ask twice. Do not remove those guards.

### 4.2 `ProbeWaitNotice.tsx` (new, components/environments, about 30 lines) — revised

GWP-855's `ComputerWaitNotice` takes a full `ComputerWaitDto`, and its `not_connected` / `no_answer` sentences say
"nothing was written ... save again". That is wrong for a look. Two small parts:

**(a) `ComputerWaitNotice.tsx`: one optional prop `doing?: 'save' | 'look'` (default `'save'`).** Split the two sentences
into the shared start, written once, and a tail that depends on `doing`. The save output must stay byte for byte the same
(deploy-setup.test.tsx:1479-1517 checks it):

```tsx
if (wait.state === 'not_connected' || wait.state === 'no_answer') {
  const look = doing === 'look';
  const start =
    wait.state === 'not_connected'
      ? `${name ?? (look ? 'The computer' : 'The computer that keeps the project files')} is not connected`
      : `${name ?? 'The computer'} has not answered for a minute`;
  const end = look
    ? wait.state === 'not_connected' ? '. Connect it, then try again.' : '. Check that it is on and connected, then try again.'
    : wait.state === 'not_connected'
      ? ', so nothing was written. Connect it, then save again.'
      : '. Nothing was written yet. Check that it is on and connected, then save again.';
  return <Callout tone="warning" role="status" actions={again} {...common}>{start}{end}</Callout>;
}
```

The other states (sending, writing, held, refused, expired) do not change. The existing callers (EnvReview,
EnvironmentCard, ProjectEnvironments) do not pass `doing`, so they are unchanged. The Try again button is the existing
`onSaveAgain` slot with `saveAgainLabel={HEALTH_WORDS.tryAgain}`. No new button prop and no second copy of the wording.

**(b) `ProbeWaitNotice.tsx`: builds the smallest `ComputerWaitDto` from the flow.**

```tsx
/** The end of a look that got no answer: the computer-wait notice for "not connected" / "has not answered", with Try again. */
export function probeNoticeShown(flow: ProbeFlow) {
  return flow.phase === 'not_connected' || flow.phase === 'no_answer';
}
export function ProbeWaitNotice({ flow, testId = 'probe-wait' }: { flow: ProbeFlow; testId?: string }) {
  if (!probeNoticeShown(flow) || !flow.asked) return null;
  const w = flow.computer;
  const wait: ComputerWaitDto = {
    state: flow.phase as 'not_connected' | 'no_answer',
    since: flow.asked.at,
    computer: w
      ? { workstationId: w.id, name: w.name, online: w.connected, holdId: null, reason: null,
          approveCommand: null, deskItemId: null, expiresAt: null }
      : null,
  };
  return <ComputerWaitNotice wait={wait} doing="look" onSaveAgain={flow.retry}
           saveAgainLabel={HEALTH_WORDS.tryAgain} testId={testId} />;
}
```

- Test ids: the notice is `probe-wait` (or the `testId` given) with `data-state` set to the phase. Try again is
  `${testId}-save-again`. Keep the GWP-855 suffix; do not rename it, because GWP-855's tests use it.
- The computer's name comes from `s.workstations`, which every viewer of these dialogs already sees ("Looking at <name>",
  the place choice). No hold fields are filled. When the computer is not in the list, `computer` is null and the notice
  says "The computer".
- `ComputerWaitNotice` calls `useWorkstationCli(workstationId)`, which reads `GET /workstations`. Screen tests must answer
  that URL (an empty list is enough), as deploy-setup.test.tsx does.

### 4.3 Screens

1. **EnvironmentDialog.tsx**
   - `useProbeFlow(projectId, s.probes, s.workstations)`.
   - FoundApps gets a new optional prop `notice?: ReactNode`. EnvironmentDialog passes
     `notice={probeNoticeShown(flow) ? <ProbeWaitNotice flow={flow} /> : null}`.
   - In **FoundApps.tsx**, render `{notice}` directly under the `loading` block. Hide the old `errorText` callout while a
     notice is shown (`!loading && !notice && errorText`), so there are never two Try again buttons. Keep the found-apps
     list showing under the notice, as it does today after a failed POST. Do not change the in-time path.
   - The place choice and Check again both go through `lookAt` → `flow.ask`, so the same notice covers them. The notice's
     Try again calls `flow.retry`, which repeats the last ask, including its folder hints.
   - **Check this address** (details step): add an optional `checkNotice?: ReactNode` to `DockerDetails` and
     `NativeDetails` (EnvDetails.tsx), pass it on to `HealthField`, and render it under the buttons row (line ~248).
     EnvironmentDialog passes `<ProbeWaitNotice flow={flow} testId="check-wait" />`. Requirement 6: the button
     spinner now stops after the minute, and text is shown next to it.
   - Leave GWP-855's save-wait lines (`wait`, `waitShown`, `saving`) as they are.
2. **AddPlaceDialogs.tsx (AddServerDialog)**
   - `useProbeFlow(projectId, s.probes, s.workstations)`.
   - Render `<ProbeWaitNotice flow={flow} />` under the `flow.loading` block of the list stage.
   - `wsId` fallback: `usable.find(mine && connected) ?? usable[0] ?? s.workstations.find((w) => w.mine && !w.connected)`.
     An offline own computer is then asked, the server refuses with `workstation_offline`, and the not-connected notice shows
     at once when the dialog opens (AC1). An offline computer that also needs an update gets `runner_outdated`, and the
     ErrorBox shows today's text "needs an update". Nothing else changes for connected computers.
   - `ws` / name: show `flow.computerName ?? ws?.name` in the waiting line. `ws` can become undefined when `usable` drops
     the computer during the wait.
   - **ServerLook**: keep the workstation the look was asked on. Use `added: { id, alias, workstationId }`, with
     `chooseAlias` setting `wsId` and `connected()` setting `c.workstationId`, and pass `added.workstationId` to ServerLook
     and to `onLookIn`. Change the spinner condition from `(loading || !probe)` to `loading`, and render
     `notice={<ProbeWaitNotice flow={flow} testId="server-look-wait" />}` plus `<ErrorBox error={flow.error} />`
     inside ServerLook. Without this the "Looking at <alias>" spinner never ends (2.3).
3. **lib/useAnswerWait.ts**: `export const CHECK_ANSWER_TIMEOUT_MS = NO_ANSWER_AFTER_MS;` (imported from `@aom/shared`,
   same 60 s), so the web and the server count the same minute from one number (7.2).
4. No other file changes. `deploy-setup.ts` `useProbe` stays as it is.

### 4.4 Data model / API

None. No server or runner change, and no change to the shared schemas. `SetupWorkstationDto.connected`, the
`workstation_offline` code, `ComputerWaitDto` and `NO_ANSWER_AFTER_MS` already exist.

## 5. Tests (apps/web vitest; run `pnpm --filter @aom/web test`, unit only)

New file `apps/web/src/test/probe-flow.test.tsx`. Use fake timers (`vi.useFakeTimers()`, as in answer-wait.test.tsx), a
`QueryClientProvider`, and either `vi.stubGlobal('fetch', …)` (as in deploy-setup.test.tsx / relay-org-settings.test.tsx)
or `vi.mock('../api/queries/deploy-setup.ts')` with a controllable `useProbe`/`useSetupState`. The builder picks one and
uses it for the whole file. Advance by `NO_ANSWER_AFTER_MS` or `CHECK_ANSWER_TIMEOUT_MS` (imported, never a literal).
Answer `GET /workstations` (4.2 (b)).

Hook level (`renderHook(useProbeFlow)`, rerender with new probes/workstations):
1. in-time answer: waiting → answered with `result` set; no notice phase at any time (AC5);
2. 409 `workstation_offline` → `not_connected` at once, `error` null; any other 409 → `idle` with `error` (today's path);
3. connected flag turns false while waiting → `not_connected`;
4. no answer: `waiting` at limit−1 ms, `no_answer` at the limit (AC2);
5. late answer after `no_answer`, and after `not_connected` (flag), → `answered` with `result` (AC3);
6. `retry()` → new POST with the same body, `waiting` again, the minute counts from the retry (AC4);
7. a second `ask()` while waiting restarts the minute; an error from the earlier ask does not change the newer one.

Screen level (render the component; check the notice by test id and `data-state`, the Try again button
`<testId>-save-again`, and that no `probe-waiting` spinner is left):
8. **Place choice**: EnvironmentDialog (or FoundApps with the wiring, if the full dialog cannot be mounted easily; then
   one EnvironmentDialog smoke case still checks that the notice prop is passed): not connected ("Office PC is not
   connected. Connect it, then try again."), no answer after the minute, late answer replaces the notice with "Found on …";
9. **Check again**: from the notice, Try again → spinner → good answer shows the list; a second POST was made;
10. **Add a server**: open with the only own computer offline → not-connected notice; connected but silent → spinner, then
    the no-answer notice; late answer → server list; ServerLook after "Use <alias>" with a silent computer → no endless
    spinner, notice after the minute;
11. **Check this address**: silent → `check-wait` after the minute, the button is not loading;
12. regression: a computer that answers in time shows the same list / result as before and no notice.
13. (revised) The GWP-855 save notice keeps its text: the existing deploy-setup.test.tsx cases for `not_connected` /
    `no_answer` ("…, so nothing was written." / "…has not answered for a minute.") still pass unchanged. Add one small
    case that renders `ComputerWaitNotice` with `doing="look"` and checks that it says "try again", does not say "written"
    and does not say "save".

## 6. Acceptance criteria → design

| AC | Design | Test |
| --- | --- | --- |
| Not connected shows GWP-855's text with Try again (place choice, Check again, Add a server) | 4.1 `refused` / `connected === false` → `not_connected`; 4.2; 4.3 (1)(2) including the `wsId` fallback | 2, 3, 8, 9, 10 |
| Silent computer: spinner stops after the same limit, gave-no-answer text | 4.1 `useWaitTimeout` with the shared limit | 4, 8, 10, 11 |
| Late answer replaces the notice without a reload | 4.1 priority `answered` first; setup state keeps polling at 3 s | 5, 8, 10 |
| Try again: new probe, spinner, one of three outcomes | 4.1 `retry()`; 4.2 `onSaveAgain` slot labelled `HEALTH_WORDS.tryAgain` | 6, 9 |
| In time: exactly as today | 4.1 in-time path unchanged; FoundApps/ServerLook in-time rendering unchanged | 1, 12 |
| Wording and limit from GWP-855; no copy, no second timer | 4.2 (a) one sentence start in ComputerWaitNotice; 4.3 (3) `CHECK_ANSWER_TIMEOUT_MS = NO_ANSWER_AFTER_MS`; 4.1 has no literal | 13; review + grep the diff for `60_000` and for "is not connected" outside ComputerWaitNotice |
| Web tests for not connected, no answer, late; all pass | section 5 | whole file |
| Backlog item eaba7a62 linked | not a code change: the manager or owner links it (no command in the design or build shift) | note in the handoff |

## 7. Assumptions about GWP-855, checked after it landed (`76699a647`)

7.1 **Notice component. Revised.** First assumption: GWP-855's `ComputerWaitNotice` renders `not_connected` and
`no_answer` from a state and a computer name. Landed: it takes a full `ComputerWaitDto` (`state`, `since`, `computer` with
eight fields or null), and its two sentences are inline and about a save ("nothing was written … save again"). Change:
`ProbeWaitNotice` builds the smallest DTO it needs (4.2 (b)). `ComputerWaitNotice` gets an optional `doing: 'save' |
'look'` that keeps one sentence start and picks the right ending (4.2 (a)). The save text stays the same.

7.2 **One-minute limit. Revised.** First assumption: the limit is server-local, so `CHECK_ANSWER_TIMEOUT_MS` is the one
web constant. Landed: `NO_ANSWER_AFTER_MS = 60_000` is exported from `@aom/shared` (api/workstation-holds.ts), and the
server's publish-wait.ts uses it. Change: `CHECK_ANSWER_TIMEOUT_MS = NO_ANSWER_AFTER_MS` in lib/useAnswerWait.ts (4.3
(3)). It is the same value, so the existing users of `useWaitTimeout` / `useAnswerWait` keep their behaviour.
useProbeFlow uses the `useWaitTimeout` default.

7.3 **Try again. Revised (simpler).** First assumption: the notice may have no action button, so a new `onTryAgain` prop
would be added. Landed: it already has `onSaveAgain` + `saveAgainLabel` (+ `saveAgainBusy`) and shows that button for
`not_connected` / `no_answer`. Change: no new button prop. Pass `onSaveAgain={flow.retry}` and
`saveAgainLabel={HEALTH_WORDS.tryAgain}`. The button's test id is `${testId}-save-again`.

7.4 **Files shared with GWP-855. Holds.** GWP-855 did not change useProbeFlow, FoundApps, EnvDetails, AddPlaceDialogs or
useAnswerWait. In EnvironmentDialog.tsx it added only the save-wait lines (`wait`, `waitShown`, `saving`, EnvReview
`wait`), which this card does not touch. The line numbers in 2.3 moved by about 3 lines.

7.5 GWP-833 (same group, plain words in the Computers area) may change visible words in these dialogs. The builder keeps
whatever wording it landed and touches only the lines named here.

## 8. Risks

- **Stale `connected` flag.** The server may still mark a dead runner as connected for a while. That case ends as
  `no_answer` after the minute, which is correct.
- **Flapping computer.** `not_connected` turns back to `waiting` when the flag returns. The minute does not restart (the key
  stays `probe:n`), so no spinner runs longer than the limit.
- **Follow-up asks.** The health URLs after a look and `pickStack` now end in a notice after a minute instead of a hidden
  list. The list stays visible under the notice (4.3 (1)).
- **GWP-855 save text.** 4.2 (a) touches the save notice's sentences. The existing deploy-setup.test.tsx cases guard it
  (test 13).
- **Size.** About 130 changed product lines plus about 270 test lines, almost all in apps/web/components/environments
  (plus ComputerWaitNotice and one line in useAnswerWait). Not marked large.
