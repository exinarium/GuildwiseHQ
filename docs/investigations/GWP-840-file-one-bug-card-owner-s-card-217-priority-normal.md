# GWP-840: one "Checking" wait on the deploy-server screens, and the reason for a refused GitHub access change

Bug card ("card 217"). It covers backlog items 806f757c (Problem A) and 499ae921 (Problem B). Repository GuildwiseHQ,
branch `development`. It builds on GWP-831 (shared `WaitStatus` / `useAnswerWait`), which has now landed
(`3cca8f0f6`).

**Revision 2 (assumption review after GWP-831 landed).** The first version was written from a 1.10.0 clone before
GWP-831 merged. This version was checked against `development` at `3cca8f0f6`. §10 lists what held and what changed.
In short: assumptions 1-4 hold; 5 and 6 did not (`WaitStatus` has no problem line; the spinner guard is a `describe` block
in `answer-wait.test.tsx`, not a separate file). Two more corrections come from the landed code: the runner does
**not** refuse a widened limit (the refusal codes are different), and each `WaitStatus` must stay mounted from before the
click (its own contract, and Ada's note of 2026-12-28 about screen readers).

## 1. Question

A. ConnectServer, PrepareServer, KeysList and AddDedicatedKey wait for a computer with their own `Spinner` and their own
"takes longer than usual" / "Still waiting for X" sentence. How do they move to GWP-831's shared wait, so the indicator,
the time-out text and Try again look and behave the same, without changing the deploy flows?

B. When the runner refuses a `github.access` change, the page shows only the time-out ("has not answered yet"). How
can it show the reason in plain words within a few seconds? It must keep the time-out for a computer that really does not
answer and must not break with an older runner. Which mechanism is the smallest: (a) the runner reports git (or the
reason) on refusal, or (b) a command-status endpoint?

## 2. Findings

### 2.1 Problem A: how the four screens wait today

All four use one pattern. The POST (`/projects/:id/delivery/{hostkey|key|connect|revoke|prepare}`) returns
`{ commandId }`. `useOp(projectId, commandId)` (`api/queries/deploy-connect.ts:32`) polls
`GET /projects/:id/delivery/ops/:commandId` every 1 s until `state` is `done | failed | expired`. So every wait is a
**request wait** with a clear end state (GWP-831's `done` form), not a report-stamp wait.

| # | Screen / wait | Started by | Today while waiting | Late / no answer today | End state shown by |
|---|---|---|---|---|---|
| A1 | `ConnectServer` fingerprint (`step 'fingerprint'`, `scanId`) | "Continue" (`begin()`) | `Spinner inline` + "Asking {address} for its fingerprint from {ws}..." (l.387); Continue `loading` (l.370) | after 45 s `waitedLong`: "Still waiting for {ws}. Is Guildwise running on it?" (l.393) | fingerprint block, or `connect-scan-error` Callout |
| A2 | `ConnectServer` panel key (`keyOp`) | effect when the panel method is chosen | `Spinner inline` + "{ws} is making a key for this server..." (l.539) | nothing (waits for ever) | `connect-panel-key`, or the red line `errorText` |
| A3 | `ConnectServer` connect + test (`step 'working'`, `connectOp`) | "Connect" / "I pasted it, test the connection" (`send()`), `connect-go` `loading` (l.598) | `Spinner inline` + "Testing the connection..." / "{ws} is connecting and testing..." (l.610) | after 45 s: "This takes longer than usual. Is {ws} running Guildwise?" (l.615) | `connect-done`, or back to `how` with `connect-error` |
| A4 | `PrepareServer` (`opId`) | "Try it without changing anything" / "Set it up" (`prepare-run` `loading`, l.280) | `prepare-working` (l.228): `Spinner inline` + "Trying it without changing anything..." / "Setting it up (installing can take a few minutes)..." | nothing | `prepare-result`, `prepare-error`, `prepare-done` |
| A5 | `KeysList` remove (`running`) | ConfirmDialog "Remove the key" (`pending={revoke.isPending}`) | `Spinner inline` + "Removing the key from the server..." (l.66) | nothing | `key-remove-result` (role=status) |
| A6 | `AddDedicatedKey` (`opId`) | "Add the key" (`loading` while POST **and** while the op is pending, l.88) | `Spinner inline` + "Adding the key..." (l.69) | nothing | `dedicated-key-done`, `dedicated-key-error` |

Other facts:

- **Commands without an expiry wait for ever.** `enqueueOp` passes an expiry only for `deploy.connect`
  (`CONNECT_TTL_MS` = 10 min, `apps/server/src/delivery/connect.ts`). `deploy.hostkey/key/revoke/prepare` have
  `expires_at = NULL` (`enqueueRunnerCommand`), so an offline computer leaves them `pending` until it comes back. The
  60 s web time-out is the only "no answer" signal for them.
- **Repeating is safe for most of them.** `deploy.key` is `keys.ensure(...)` (idempotent per keyRef/target). The
  hostkey scan reads only. A new `deploy.connect` for the same target supersedes a pending one. A dry prepare changes
  nothing. A real prepare installs software and can take minutes, so a second run must not be queued behind the first
  (the same reason GWP-831 gave the runtime install no 60 s time-out).
- Where they are mounted: `ConnectServer` in `MoveWizard.tsx`, `PlacesPanel.tsx`, `AddPlaceDialogs.tsx`,
  `EnvironmentCard.tsx`. `PrepareServer` in `MoveWizard.tsx` (two mounts) and `EnvironmentDialog.tsx`. `KeysList` in
  `PlacesPanel.tsx` and inside `ConnectServer` (`connect-old-keys`). **`AddDedicatedKey` has no caller outside its own
  file on `development`** (checked: grep). Convert it anyway; its tests render it directly. None of the hosts reads the
  wait state; they only get `onDone` / `onPrepared` / `onChanged`, which do not change.
- All the old waiting lines are **conditionally mounted** `role="status"` divs (for example
  `{opId && op.data?.state === 'pending' && <div role="status">…}`), so the live region appears together with its text.
  Some screen readers then do not announce it (Ada's note of 2026-12-28, item 1b). The landed `WaitStatus` says in its
  doc comment: "Always mounted where a wait can happen". See §4.1.
- `Button loading` draws its own `Loader2 animate-spin`. `ConfirmDialog pending` does the same through its button. The
  landed spinner guard also forbids `loading=` in the listed files (regex `/Loader2|animate-spin|<Spinner|\bloading=/`).
- E2E: `e2e/tests/deploy-connect.spec.ts` and `deploy-move.spec.ts` use the step and result test ids (`connect-go`,
  `prepare-run`, `keys-list` …) but none of the waiting texts, `connect-working`, `prepare-working` or a
  `role=status` (checked on `development`). So **no E2E spec change** is expected.
- Unit tests: `apps/web/src/test/deploy-connect.test.tsx` covers all four (fetch stubs by `METHOD path`). None of its
  assertions use the waiting texts.

### 2.2 Problem B: where the refusal goes (checked on `development`)

- `Runner.runCommand` (`apps/runner/src/runner.ts:7791`) handles `github.access`:
  `const r = applyAccessChange(...); if (!r.ok) throw new Error(r.error);` and only then `reportGit(true)` and
  `done(true, { ok: true })`. The surrounding `try` turns the throw into `done(false, undefined, err.message)` →
  `command.result { ok:false, error }`. An unknown command gives
  `command ${command} is not supported by this runner version` (`runner.ts:7974`). So **the runner already sends the
  reason to the server today, and so does every older runner that knows `github.access`**. Only the forced
  `reportGit(true)` after it is skipped.
- **What the runner refuses** (`applyAccessChange`, `apps/runner/src/forge/github-access.ts:313`; it returns
  `{ ok:false, error }`, it does not throw):
  1. `the GitHub limit could not be read: …` (record unreadable; also thrown by `updateHost`, l.188).
  2. `GitHub is not connected on this computer.`
  3. `<owner> is not an account or organisation this sign-in can see.` (unknown default owner).
  Plus: the payload schema parse (`CommandPayloadSchemas['github.access'].parse`, a zod error text) and the
  "not supported by this runner version" text from a runner that does not know the command.
  **A widened limit is not refused**: `widensLimit` only sets `widened`, which the runner logs. The first version of
  this report (and the card's manual test 6) used "widens the limit" as the example refusal; that is wrong. UAT
  can make a real refusal with an unknown default owner, or by signing GitHub out on the computer first.
- On the server, `RunnerHandlers.applyCommandResult` (`apps/server/src/runner-gateway/handlers.ts:751`) has **no
  `github.access` branch**. The default is `completeCommand(pool, id, ok, error, now)`. For `ok:false` that sets
  `last_error` and puts the command back to `pending` for a retry, up to `MAX_COMMAND_ATTEMPTS = 10`
  (`commands-queue.ts:4,82`). `failCommandFinal` exists (`commands-queue.ts:106`: `status='failed'`, `last_error`
  cut to 300 chars, `done_at`).
- `POST /api/workstations/:id/github-access` (`apps/server/src/routes/workstations.ts:210`) answers `{ ok: true }`
  (202). `requestGitHubAccess` (`apps/server/src/commands/repo-access.ts:97`) checks
  `workstations WHERE id=$1 AND user_id=$2 AND status='active'` (else `notFound`) and calls `enqueueRunnerCommand`,
  which returns the new id, but the function returns `void`. The page waits for `workstation.git.checkedAt` to
  change, which never happens on a refusal, so after 60 s it shows the time-out.
- The repository picker already has the same shape this design needs: `POST /api/workstations/:id/git/repos` returns
  a `requestId` and `GET /api/workstations/:id/git/repos/:requestId` (`readRepoList`) returns its state. Copy that
  route's shape (params schema `z.object({ id: z.uuid(), requestId: z.uuid() })`, `requireUser`).

Conclusion: the reason already reaches the server from every runner. What is missing is (1) the command id on the page,
(2) a way to read the command's end state, and (3) plain words for the reason.

## 3. Options for Problem B

| | (a) Runner reports on refusal | (b) Status of the access command (chosen) |
|---|---|---|
| Runner | catch around `applyAccessChange`: `reportGit(true)` before the throw. To carry the *reason*, the git report needs a new field (for example `access.lastChange { at, refused }`). | **no source change** (a test pins the contract) |
| Shared | new optional field on the git report schema | one small DTO + one refusal-code function |
| Server | store the new field in `workstations.git` (`applyGitReport`) | return `commandId` from the POST; one GET route; a `github.access` branch in `applyCommandResult` (final, no retry) |
| Web | read the field, compare times | poll the GET while waiting |
| Older runner | keeps today's time-out (needs a runner release and an update on every computer) | **shows the reason too**, because older runners already send `ok:false` with the error |
| Runner that does not answer | time-out | time-out (command stays `pending`) |
| Size | runner + shared + server + web | shared + server + web; about the same line count, one deployment fewer |

Without the new field, (a) alone only lets the page say "X did not take the change" (the report shows the old access).
It never gives the reason, so it would not meet R4.

**Choice: (b), narrowed to the GitHub access command.** It is the smallest change that meets R4 and works with every
runner: nothing changes on the computers, the reason that runners already send is surfaced, and a runner that never
answers still produces the time-out. It is narrow on purpose (one route under `github-access`, not a general command API),
so it opens no read path for other command types. It follows the repository picker's request/answer routes, which
already exist.

**Deviation to note at the Design gate (R7 / AC "older runner").** That AC assumes a runner fix. This design has no
runner fix, so there is no "runner without the fix". An older runner that refuses now **also** shows the reason instead
of the time-out. "Behaves as today" still holds where it matters: a runner that does not answer shows the time-out, and
a server answer without `commandId` (or a 404 from the new GET) falls back to today's stamp-only wait. Nothing breaks,
errors or hangs.

## 4. Design, Problem A (web only)

### 4.1 Rule per wait

Every wait uses `useAnswerWait` (`apps/web/src/lib/useAnswerWait.ts`) in its request form and shows through one
`<WaitStatus>` (`apps/web/src/components/ui/WaitStatus.tsx`):

```ts
const OP_END = new Set(['done', 'failed', 'expired']);          // add to api/queries/deploy-connect.ts
export const isOpEnd = (s?: string | null) => !!s && OP_END.has(s);

const wait = useAnswerWait({ done: !!opId && isOpEnd(op.data?.state) });
// click:  setOpId(null); wait.start(); mutate(body, { onSuccess: r => setOpId(r.commandId), onError: wait.cancel })
```

- `start()` runs **at the click**, so the indicator shows from the click, not from the POST answer. Clear the old op id
  in the same click, so a `done` from the previous request cannot end the new wait (the hook's doc comment says the same;
  `answer-wait.test.tsx` "a done left over from the previous request does not end a new wait").
- No `poll`: `useOp` already polls every 1 s until an end state and keeps polling after `no_answer` (a late answer still
  ends the wait).
- **Mount rule (revision 2).** Mount each screen's `WaitStatus` where it is already on the page before the click, and
  keep it mounted. It renders an empty `role="status"` span when `idle`, and only its text changes, so screen readers
  announce "Checking" and the time-out. Do **not** put it inside a block that appears at the same moment as the wait
  (`{opId && … && <WaitStatus/>}`, or a step section that the click switches to). Where the old line sat inside such a
  block, the rule per screen in §4.2 says where it goes instead. Never wrap it in a conditional; drive it only by `phase`
  (pass `'idle'` to hide it).
- The button that started the wait gets `disabled={wait.phase === 'waiting'}` (plus its existing conditions) instead of
  `loading=`. Remove `Spinner` from the imports of all four files.
- The end-state UI (fingerprint, key, `connect-done`, `connect-error`, `prepare-result`, `key-remove-result`,
  `dedicated-key-done/error`) stays exactly as it is. In phase `answered`, `WaitStatus` renders nothing extra
  (no `answered` prop); the existing result block is the answer.
- `computer` = the computer's name (`ws?.name` in ConnectServer; the others need it, see below). Without a name
  `WaitStatus` uses the generic `HEALTH_WORDS.notAnswered`. Spread it as GWP-831 does:
  `{...(name ? { computer: name } : {})}` (exact optional props).
- Labels keep the existing sentences, ending in "…" (GWP-831 style). No new words file entries are needed.

### 4.2 Per screen

**`ConnectServer` (A1, A2, A3): one region for the three waits.** The three waits never run at the same time, and two of
them start at the same moment as a step or block appears (`begin()` switches to `fingerprint`; the panel key starts when
the panel block appears; `send()` switches to `working` in `onSuccess`). So `ConnectServer` mounts **one**
`<WaitStatus data-testid="connect-wait-status">` that stays on the page for all steps except the first-load skeleton.
Put it directly above the step sections (where A1 and A3 showed their old lines, as the first row of the section). Feed
it from the wait of the current step:

```ts
const active =
  step === 'fingerprint' ? { w: scanWait, label: `Asking ${address} for its fingerprint from ${ws?.name}…`, again: begin, hide: !!fp }
  : step === 'working'   ? { w: connWait, label: method === 'panel' ? 'Testing the connection…' : `${ws?.name} is connecting and testing…`, again: connAgain, hide: false }
  : step === 'how' && method === 'panel' ? { w: keyWait, label: `${ws?.name} is making a key for this server…`, again: askKey, hide: !!publicKey }
  : null;
<WaitStatus data-testid="connect-wait-status" phase={!active || active.hide ? 'idle' : active.w.phase} label={active?.label ?? ''} {...nameProp} onTryAgain={active?.again} />
```

- **A1 fingerprint.** `scanWait = useAnswerWait({ done: !!scanId && isOpEnd(scan.data?.state) })`. `begin()`:
  `setScanId(null); setFp(null); setFpCheck(null); scanWait.start(); startScan.mutate(..., { onSuccess: r =>
  setScanId(r.commandId), onError: scanWait.cancel }); setStep('fingerprint')`. Remove the spinner div and the
  `waitedLong` sentence. Try again = `begin()` (reads only). `connect-continue`: `disabled` as today, drop `loading`.
- **A2 panel key.** `keyWait = useAnswerWait({ done: !!keyOp && isOpEnd(keyResult.data?.state) })`. Move the mutate into
  a small `askKey()` (`setKeyOp(null); keyWait.start(); createKey.mutate(sameArgs, { onError: keyWait.cancel, … })`),
  used by the effect (keep the `askedKey` ref guard) and by Try again (idempotent `keys.ensure`). Remove the spinner div.
- **A3 connect + test.** `connWait = useAnswerWait({ done: !!connectOp && isOpEnd(result.data?.state) })`. `send()`
  calls `setConnectOp(null); connWait.start()` before `connect.mutate` (`onError: connWait.cancel`). The step still turns
  `working` only in `onSuccess` (the secret fields are cleared there). Between click and POST answer the region shows
  nothing yet (the step is still `how`, which feeds the key wait or nothing); `connect-go` is
  `disabled={… || connWait.phase === 'waiting'}` (replaces `loading={connect.isPending}`). The builder may instead feed
  `connWait` while `connWait.phase !== 'idle'` in the `how` step too, so "Checking" shows from the click; either is fine,
  say which. Remove `waitedLong`, its effect, and the "This takes longer than usual" paragraph.
  `connAgain` (Try again on time-out):
  - `method === 'panel'`: `send()` again (no secret; the server supersedes the pending connect for the target).
  - `password` / `keyfile`: `connWait.cancel(); setStep('how')`. The secret was dropped on purpose and must be typed
    again (same rule as GWP-831's sealed token connect). The new connect supersedes the old pending one.
  The `result.data?.state === 'expired'` Callout stays as it is.

**A4 `PrepareServer`.** `prepWait = useAnswerWait({ done: !!opId && isOpEnd(op.data?.state), timeoutMs })` with
`run()` calling `setOpId(null); prepWait.start()` before `prepare.mutate` (`onError: prepWait.cancel`). Replace the
conditional `prepare-working` div (l.228) with an always-mounted
`<WaitStatus data-testid="prepare-working" phase={prepWait.phase === 'answered' ? 'idle' : prepWait.phase} …>` at the
same place. Keep the test id, so existing tests and hosts that look for it keep working (it is now always in the DOM;
assert on its `data-phase` or text, not on its presence). Label as today (`wasDry` decides).
- **Dry run:** shared 60 s time-out. Try again = `run(true)` (changes nothing).
- **Real run ("Set it up"): exception.** Installing takes minutes, and a second run must not be queued behind the first
  (the command has no expiry). Use `timeoutMs = PREPARE_ANSWER_TIMEOUT_MS = 10 * 60_000` (a constant in
  `PrepareServer.tsx` next to the component) and **no** Try again (`onTryAgain` undefined). After 10 min the shared
  "{computer} has not answered yet." text shows; a late answer still shows the result. Name this exception in the
  handoff, like GWP-831 did for the runtime install.
- `timeoutMs`: the landed `useAnswerWait` has none (assumption 2 held). Add `timeoutMs?: number` to its options and pass
  it to `useWaitTimeout(…, opts.timeoutMs ?? CHECK_ANSWER_TIMEOUT_MS)`, which already takes `ms`. Add one case to
  `answer-wait.test.tsx`.
- `computer`: `PrepareServer` gets an optional `workstationName?: string` prop. Pass it from `MoveWizard` (both mounts)
  and `EnvironmentDialog` (they know the computer; check the variable names there). Without it, the generic text is
  used.
- Both buttons: `disabled={!ready || prepWait.phase === 'waiting'}`; drop `loading` and the `prepare.isPending` /
  `op.data?.state === 'pending'` checks, which `phase` replaces (`phase` stays `waiting` from the click until the end
  state). After `no_answer` the buttons enable again. That is the Try again of the real run, but it is a deliberate,
  labelled press, not an automatic offer.

**A5 `KeysList` remove.** `revWait = useAnswerWait({ done: !!running && isOpEnd(op.data?.state) })`. `onConfirm`:
`const fp = asking.fingerprint; setAsking(null); setRunning(null); setLastRemove(fp); revWait.start();
revoke.mutate({...}, { onSuccess: r => setRunning(r.commandId), onError: revWait.cancel })`. The dialog closes on
confirm (as GWP-831 did for "Stop using SSH"), so drop its `pending` prop. Replace the conditional spinner div (l.64)
with an always-mounted `WaitStatus` below the list (`key-remove-status`, label "Removing the key from the server…",
phase `'idle'` when answered). Try again = the same revoke for `lastRemove`. `KeysList` gets an optional
`signInWorkstationName?: string`: `ConnectServer` passes `ws?.name`, `PlacesPanel` passes the sign-in computer's name
(check what it has). `onChanged` stays on the end state.

**A6 `AddDedicatedKey`.** `addWait = useAnswerWait({ done: !!opId && isOpEnd(op.data?.state) })`. "Add the key":
`setOpId(null); addWait.start(); connect.mutate(..., { onSuccess: (r) => {...as today}, onError: addWait.cancel })`.
Replace the conditional spinner div (l.68) with an always-mounted `WaitStatus` (`dedicated-key-status`, label
"Adding the key…", `computer={workstationName}`, the prop exists) inside the Callout. Button
`disabled={addWait.phase === 'waiting'}` instead of `loading`. Try again = the same click (the server supersedes a
pending connect for the target; `created` keeps the target id).

### 4.3 Parity in light, dark and on a phone

Parity comes from using the one component. Do not add classes around `WaitStatus` that change its colour, size or
spacing (a `className` for margin in the flow is fine, as GWP-831 does with `text-xs` in the picker; do not change the
text size here). It wraps (`flex-wrap`) on a phone. In `ConnectServer` the sticky action bar stays below it. Mocks: add
`delivery/ops` cases to `apps/web/src/mocks/handlers-waits.ts` (it exists; "Slow box" never answers), so the UAT can
compare the screens in the mock app.

## 5. Design, Problem B

### 5.1 Shared (`packages/shared`)

Next to `GitHubAccessPayloadSchema` (the body schema of the POST route):

```ts
export const GITHUB_ACCESS_REFUSALS = ['not_connected', 'unknown_owner', 'unreadable', 'unsupported', 'other'] as const;
export type GitHubAccessRefusal = (typeof GITHUB_ACCESS_REFUSALS)[number];

/** Maps the runner's error text for a refused github.access to a stable code. Older and newer runners send the same
 *  texts, so this works for both. Unknown text → 'other'; never throws. */
export function githubAccessRefusal(error: string | null | undefined): GitHubAccessRefusal { … }

export const GitHubAccessStatusDtoSchema = z.object({
  state: z.enum(['pending', 'done', 'refused', 'expired']),
  reason: z.enum(GITHUB_ACCESS_REFUSALS).nullable(),   // only for 'refused'
});
```

Codes from the real messages (§2.2), matched on a stable fragment, case-insensitive:

| Fragment | Code |
|---|---|
| `is not connected on this computer` | `not_connected` |
| `is not an account or organisation this sign-in can see` | `unknown_owner` |
| `limit could not be read` | `unreadable` |
| `is not supported by this runner version` | `unsupported` |
| anything else (zod parse text, `null`) | `other` |

**Do not change the runner's rules or its messages.** There is no `widens_limit` code: widening is allowed.

Also extend the POST answer type with an optional `commandId?: string`.

### 5.2 Server

- **POST `/api/workstations/:id/github-access`**: `requestGitHubAccess` returns the id from `enqueueRunnerCommand`;
  the route returns `{ ok: true, commandId }`. Additive: the web treats it as optional.
- **GET `/api/workstations/:id/github-access/:commandId`** → `GitHubAccessStatusDto`. Same access rule as the POST
  (`requireUser`, then the workstation belongs to the user; same `notFound`). Params schema like the repo-list GET.
  Query `runner_commands` with `id=$1 AND workstation_id=$2 AND type='github.access'`. Missing → 404. State: `done` →
  `done`; `failed` → `refused` with `reason = githubAccessRefusal(last_error)`; `expires_at < now` → `expired`;
  otherwise (`pending`/`sent`) → `pending`. It never returns `last_error` itself.
- **`RunnerHandlers.applyCommandResult`**: add a `github.access` branch (none exists): `ok` →
  `completeCommand(..., true, ...)`; `!ok` → `failCommandFinal(pool, id, msg.error ?? 'refused', now)`. A refusal by
  the access rules cannot change on a retry. Today the command is re-sent up to 10 times, which also delays any end
  state. The person has Try again.

### 5.3 Web

- `api/queries/forges.ts`: `useSetGitHubAccess` returns the POST body (with the optional `commandId`). New
  `useGitHubAccessStatus(workstationId, commandId)`: `useQuery` on the GET, `enabled: !!commandId`, `retry: false`,
  `refetchInterval: (q) => (q.state.data && q.state.data.state !== 'pending') || q.state.error ? false :
  CHECK_POLL_MS`. A 404 or any error is "no signal": the wait goes on with the stamp only (old behaviour).
- `useGitReportWait(stamp)` (`forges.ts:68`, the landed wrapper `GitHubAccessCard` uses) gets an optional second
  argument `done?: boolean` passed through to `useAnswerWait`. Other callers do not pass it and are unchanged.
- `GitHubAccessCard` (landed shape: `sentRef`, `taken`, `answeredOk` → `onAnswered`, `notTaken` line):
  ```ts
  const [cmdId, setCmdId] = useState<string | null>(null);
  const status = useGitHubAccessStatus(workstationId, cmdId);
  const refused = status.data?.state === 'refused' ? status.data.reason ?? 'other' : null;
  const expired = status.data?.state === 'expired';
  const wait = useGitReportWait(stamp, !!cmdId && (refused !== null || expired));
  // finish(): setCmdId(null); sentRef.current = …; wait.start(); set.mutate(body, { onSuccess: r => { setCmdId(r.commandId ?? null); onSaved?.() }, onError: wait.cancel })
  ```
  In `answered`:
  - `refused` → the plain-words reason (`GITHUB_ACCESS_WORDS.accessRefused(computer, refused)`) + Try again. No
    success text, and **no** `onAnswered`: `answeredOk` must also require `!refused && !expired` (the card stays open
    so the person can change the choice).
  - `expired` → `WAIT_WORDS.notTaken(computer)` + Try again.
  - stamp changed → the landed rule (matching access → `savedOn`, then `onAnswered`; different → `notTaken`).
  - If both arrive (a refusal and a later unrelated git report), `refused` wins.
- **Rendering (revision 2; assumption 5 did not hold).** The landed `WaitStatus` has no problem line: GWP-831 shows
  `notTaken` in a separate `github-access-not-taken` span next to the region and forces the region to `idle`. That
  span is not a live region, so the sentence is not announced. Add **one** optional prop to `WaitStatus`:
  `problem?: string | null`. In phase `answered` with a `problem`, render it instead of `answered`, as
  `<span className="text-warning-soft-fg">` (the tone of the time-out line), followed by the Try again button when
  `onTryAgain` is set. Inside the same span, so the text changes in place. Then in `GitHubAccessCard` pass
  `problem = refusedText ?? (expired || !taken ? WAIT_WORDS.notTaken(computer) : null)` and remove the separate
  `github-access-not-taken` span; the region shows `answered` again instead of forcing `idle`. Update the one unit
  test that looks for `github-access-not-taken` (`github-connect.test.tsx:275`) to read the text inside
  `github-access-status`; no E2E spec uses that test id (checked). Never build a second status component.
- `components/github/words.ts`: add `accessRefused(computer, code)` to `GITHUB_ACCESS_WORDS`, one short sentence per
  code in the file's voice, for example:
  - `not_connected`: "GitHub is not connected on {computer}. Connect it again, then try again."
  - `unknown_owner`: "{computer} cannot create repositories in that account. Choose another one."
  - `unreadable`: "{computer} could not read its GitHub settings, so it changed nothing."
  - `unsupported`: "{computer} needs a newer Guildwise to change GitHub access."
  - `other`: `WAIT_WORDS.notTaken(computer)` ("{computer} did not take the change.").
  No raw error text, codes or stack traces reach the page.
- Old-behaviour fallbacks: no `commandId` in the answer, or a 404/error from the GET → `done` stays false and the wait
  is the landed stamp-only wait (time-out after 60 s, as today).
- Callers: `GitHubConnect`, `GitHubAfterSignIn`, `GitHubAccessSummary` (and through them `GitConnections`,
  `integrations/ConnectDialog`, `settings/CodeHosting`) need no change: they already pass `onAnswered` and
  `workstationName`. A refusal does not call `onAnswered`, so the summary and the after-sign-in dialog stay open and
  show the reason.
- Mocks: `handlers-waits.ts` POST `github-access` returns a `commandId` and a GET handler for it; a default owner named
  `nobody` answers `refused / unknown_owner`, "Slow box" stays `pending`.

## 6. Tests

| Where | Cases |
|---|---|
| `apps/web/src/test/deploy-connect.test.tsx` (fake timers `{ shouldAdvanceTime: true }`, ops stubs by `GET .../delivery/ops/:id`) | For each of A1, A3, A4 (dry and real), A5, A6, and A2 once: **region mounted before the click**: the screen's status region (`connect-wait-status`, `prepare-working`, `key-remove-status`, `dedicated-key-status`) is in the DOM with `data-phase="idle"` before the press, and the same node shows the label after it. **Waiting**: no `.animate-spin` outside a `checking-indicator`. **Answer**: op `done` → the existing result (fingerprint, `connect-done`, `prepare-done`, `key-remove-result`, `dedicated-key-done`). **Refusal**: op `failed` with `errorText` → the existing error block, no time-out text. **No answer**: op `pending` for `CHECK_ANSWER_TIMEOUT_MS` → "{name} has not answered yet." + Try again; Try again sends the same POST again (A3 password: returns to the password step, no POST). A4 real run: still waiting at 60 s, no-answer text at 10 min, no Try again button. A stale `done` from the previous op does not end a new wait. |
| same file, hosts | `PrepareServer` with `workstationName` (as MoveWizard/EnvironmentDialog pass it) shows the name in the time-out text; `KeysList` inside `ConnectServer` (`connect-old-keys`) shows the shared wait. If the host components are cheap to render in a test (check `move-wizard*.test.tsx` / `environment*.test.tsx`), add one case each that the embedded screen shows `WaitStatus` after its button press. |
| `apps/web/src/test/answer-wait.test.tsx` (landed; revision 2: there is no `no-own-spinner.test.ts`) | Add `components/delivery/connect/ConnectServer.tsx`, `PrepareServer.tsx`, `KeysList.tsx`, `AddDedicatedKey.tsx` to the `files` list of `describe('no listed screen has its own spinner')` (regex also forbids `loading=`). `ConnectServer`'s first-load `<Spinner label="Loading" />` (l.229, setup state, not a computer wait) becomes `Skeleton`, or the test gets a narrow exception for that one line; the builder picks one and says so. Add: `useAnswerWait` with `timeoutMs` turns `no_answer` only after that time; `WaitStatus` with `problem` in `answered` shows the sentence and Try again inside the one status region. |
| `apps/web/src/test/github-connect.test.tsx` | Finish → "Saving…"; POST answers `{ ok, commandId }`. **Refusal**: GET answers `refused / unknown_owner` → the plain sentence inside `github-access-status` within one `CHECK_POLL_MS`, no "has not answered", Try again posts again; the summary stays open. **Answer**: GET `done` + new `git.checkedAt` with matching access → "Saved on …". **No answer**: GET `pending` for 60 s → time-out + Try again. **Old shape**: POST `{ ok: true }` without `commandId` → no GET is called, time-out at 60 s, no error. **404** from the GET → same as old shape. The existing not-taken case reads the text inside `github-access-status`. |
| `apps/web/src/test/github-confirm.test.tsx` | `GitHubAfterSignIn`: a refusal shows the reason and does not call `onDone`. |
| `packages/shared` test (next to the existing shared tests) | `githubAccessRefusal`: each of the three `applyAccessChange` messages and the `updateHost` text → its code; the unsupported text → `unsupported`; a zod text, `null` and unknown → `other`. |
| `apps/runner/test` (find the harness that drives `runCommand`, e.g. the tests for `git.ssh` / `git.status`) | A refused `github.access` (an unknown default owner, or GitHub not connected) sends `command.result { ok:false }` whose `error` maps to a code other than `other` (this pins the message contract without changing runner source). An accepted change (including a widened limit) still sends the forced git report and `ok:true`. |
| `apps/server` test (route + handler) | POST returns a `commandId`. GET: `pending` at first; after `command.result ok:false` → `refused` with the reason code, the command status is `failed` (no retry), and `last_error` is not in the body; after `ok:true` → `done`; another user's computer → 404; an id of another command type → 404; a command that never gets an answer stays `pending`. |

Suites the builder leaves for the testers: E2E (`e2e/tests/deploy-connect.spec.ts`, `deploy-move.spec.ts`,
`github-signin.spec.ts`) and server integration suites that need a database, if the route test is one of them.

## 7. Build order (one commit each)

1. Shared: refusal codes, `githubAccessRefusal`, status DTO, optional `commandId`; shared test.
2. Server: POST returns `commandId`; GET route; `github.access` result branch; server test.
3. Runner test only (contract).
4. Web: `useAnswerWait` `timeoutMs`, `WaitStatus` `problem`; their cases in `answer-wait.test.tsx`.
5. Web B: query hook, `useGitReportWait` `done`, `GitHubAccessCard` refusal and the not-taken line moved into the region,
   words, mocks; github tests.
6. Web A: `isOpEnd`, the four screens, the name props and their hosts, mocks; deploy-connect tests; spinner-guard list.

## 8. Assumptions about GWP-831 (checked against `development` at `3cca8f0f6`)

1. **Held.** `useAnswerWait({ stamp?, done?, poll? }) → { phase, start, cancel }` and `useWaitTimeout(key, ms)` in
   `apps/web/src/lib/useAnswerWait.ts`, `CHECK_ANSWER_TIMEOUT_MS = 60_000`, `CHECK_POLL_MS = 2_000`.
2. **Held.** No per-wait time-out; this card adds `timeoutMs` (§4.2 A4).
3. **Held.** `<WaitStatus phase label computer answered onTryAgain className data-testid>`, one polite `role=status`
   region, Try again only in `no_answer`. Its doc comment requires it to stay mounted; the first version of this report
   placed it in conditional blocks, which §4.1 now forbids.
4. **Held, with a name.** `GitHubAccessCard` waits on `git.checkedAt` through `useGitReportWait(stamp)` (a wrapper in
   `forges.ts`), has `savedOn` / `notTaken` + Try again, `workstationName` and `onAnswered`. This card adds the `done`
   argument to that wrapper (§5.3).
5. **Did not hold.** `WaitStatus` has no answered problem line; `notTaken` is a separate non-live span. Fallback taken:
   one optional `problem` prop, used for the refusal and for `notTaken` (§5.3).
6. **Half held.** `mocks/handlers-waits.ts` exists. There is no `no-own-spinner.test.ts`; the guard is
   `describe('no listed screen has its own spinner')` in `apps/web/src/test/answer-wait.test.tsx`. Extend that list;
   do not create a new file (§6).

## 9. Acceptance criteria → design → tests

| AC | Design | Tests |
|---|---|---|
| GWP-831 merged before design | Landed at `3cca8f0f6`; this revision checked against it (§8) | — |
| Four screens: no own Spinner / "longer than usual" | §4.1–4.2: `Spinner`, `loading`, `waitedLong` removed; `WaitStatus` in place | spinner-guard list; per-screen waiting case |
| Same indicator, time-out text, Try again in light/dark/phone | One component, no local styling (§4.3) | per-screen no-answer case; UAT 5 manual |
| Embedded in MoveWizard, EnvironmentDialog, PlacesPanel | No host contract change; name props passed (§4.2 A4, A5) | host cases in deploy-connect tests |
| Refusal shows the reason in plain words within seconds | §5: GET polled every 2 s; words per code; sentence inside the live region | github-connect refusal case; shared + runner + server tests |
| No answer → time-out + Try again | `pending` stays pending → 60 s shared time-out | github-connect and deploy no-answer cases |
| Older runner: nothing breaks | Older runners send the same `ok:false`; missing `commandId` / 404 → stamp-only wait (§3 deviation) | old-shape and 404 cases |
| Tests: refusal, answer, no answer on both | §6 | §6 |
| Mechanism recorded with reason | §3 | — |
| Backlog 806f757c and 499ae921 closed into this card | Not code: for the BA / board at finalize | — |

## 10. Revision 2 log

- Assumptions 5 and 6 did not hold (§8); the fallbacks are now the design (§5.3 `problem` prop, §6 spinner guard in
  `answer-wait.test.tsx`).
- Refusal codes corrected from the landed runner code: `not_connected`, `unknown_owner`, `unreadable`, `unsupported`,
  `other`. There is no `widens_limit` (widening is allowed and only logged). The card's manual test 6 should make the
  refusal with an unknown default owner or with GitHub signed out on the computer, not with a widened limit.
- Mount rule (§4.1) and one region in `ConnectServer` (§4.2), from `WaitStatus`'s landed contract and Ada's note
  (2026-12-28, item 1b: "the same holds for the four deploy-server screens of this card").
- Not in this card: Ada's items 1a (`useCheckAgainRun` in `api/queries/health.ts` can end as "Checked" after a request
  longer than 60 s) and 1b for Settings > Computers. They are not in this card's requirements; the BA decides whether
  they join this card or get their own.
