# GWP-562: a DevOps request refused for its runtime is closed with the reason, never requeued

Part 5 of GWP-545. Server side only (apps/server, one additive field in packages/shared).

## Question

When the workstation's DevOps runtime (opencode today, Gemini or Codex, a Claude Code backend model) cannot do a
DevOps request, the request goes back in the queue without the reason and is offered again on the next dispatcher
pass. What should happen instead: close or park, where the reason is stored, how it reaches the person, card or CEO who
asked, and how a second offer is prevented.

## Findings

### F1. Where the refusal comes from (the runner)

The runner decides, and this card does not change that decision. It refuses a DevOps shift for its runtime in two
places. Both reach the server as `shift.rejected` with `reason: 'internal'`:

| Where (apps/runner) | `detail` on the wire |
|---|---|
| `runner.ts` ~5078 (`devopsRouteProblem`, before anything is held) and ~5552 (`holdOutside`, outer box) via `supervisor.refuseStart` | `runtime_role_refused: <why>` |
| an adapter throws at launch (`opencode.ts` 514/811/814/1083/1128, `gemini.ts` 808/1200/1241, `claude-code.ts` 1672), caught by `supervisor.startFailed` | `Shift could not start: runtime_role_refused: <why>` |
| `codex.ts` 1012 rewrites the prefix | `codex_role_refused: <why>` (with or without the `Shift could not start: ` prefix) |

`<why>` is the text from `devopsWorkProblem` / `devopsGuaranteeProblem` / `devopsUnboxedProblem`
(packages/shared/src/models/runtimes.ts). It already names what is refused and why, for example "a read-only scan runs
outside the runner's safety box, and opencode's own settings cannot hold them: use Claude Code for it". The server
already treats this prefix as final elsewhere: `isFinalFailure` in `apps/server/src/sessions/discovery.ts:125` uses
`/^(cancel|runner_too_old|codex_role_refused|runtime_role_refused|provider_cap_reached)/i`.

### F2. Where it is requeued (the server)

`handlers.ts` `case 'shift.rejected'` sets a 30 s dispatcher cooldown for the agent. It then calls `applyShiftRejected`
(`apps/server/src/commands/shifts.ts:1812`). For `s.kind === 'devops'` that calls `classifyDevopsRejection` (the A20
park, grant or box only; a `runtime_role_refused` detail does not match `GRANT_TEXT`/`BOX_TEXT`) and then
`endDevopsShift(tx, s, 'rejected', { finalText: msg.detail, ... })`.

`devopsShiftEndEvents` (`apps/server/src/commands/devops.ts:1735`) does
`requeue = !refusedLocally && outcome === 'rejected'`. It emits `DevOpsRequestRequeued { reason: 'rejected' }` and the
thread line "The DevOps shift did not complete (rejected); the request is back in the queue." `finalText` (the refusal)
is dropped. The request goes back to `queued`, so after the cooldown `devopsPass` offers it again, and the runner
refuses it again. That loop is the bug.

The planning note looked at `failRefusedRequest` in `apps/server/src/dispatcher/devops.ts:23`. That is a different
refusal: `devopsPostAs` refuses when the runner is too old or there are too many app repositories. It already closes the
request as `failed` with the reason, but it says nothing on the card thread.

### F3. The existing lifecycle

- Statuses (`DevOpsRequestStatus`, DB check in migration 3028): `queued | running | needs_approval | done | failed | cancelled`.
  `DEVOPS_REQUEST_TERMINAL = done/failed/cancelled`, and `isDevopsRequestTerminal` covers them. There is no per-request
  parked status.
- `failed` and `cancelled` are reopened only by `DevOpsRequestRetried` (the Retry button or API, by a person), or by the
  CEO filing again (`aom ceo devops --again`). Nothing re-offers a `failed` request by itself.
- The only "park" is A20 `devops_parks`. It is keyed per (workstation, org, agent), holds all of that engineer's work,
  and re-probes on a back-off. That is the wrong tool here. It would block requests the runtime can do (breaking AC4),
  and its probes are the re-offer this card removes.
- When a request becomes terminal, these already happen with no new code:
  - `createDevopsClosedReactor` (`commands/devops-closed.ts`) tells the runner `devops.closed`.
  - `ceo/wakes.ts` ~429: `DevOpsRequestCompleted { status: 'failed' }` on a request Ada filed (`devopsResultDetail`:
    origin `ceo`, requested by the CEO agent) queues an urgent `devops_result` wake with `reason = summary`. If a CEO task
    watches the request, it gets a `task_follow_up` wake with the result. **So Ada gets the reason once the request is
    closed as `failed` with the refusal as its summary.**
  - `unparkPass` (`dispatcher/bottleneck.ts`) releases a tester card parked on the request (`parked_request_id`).
  - An agent waiting with `aom devops ... --wait` sees the status and `result_summary`.
- The request thread is its own (`thread_id = requestId`). A card-raised request is **not** mirrored to the card thread.
  `cardThreadNote` (`commands/devops-ada.ts:36`) is the helper used for card-thread lines about a request.
- `DevOpsRequestCompleted` already carries an optional structured add-on (`conflictMove`). The projection merges it into
  `devops_requests.context` (jsonb), so no migration was needed. A refusal record can follow the same pattern.

## Options

| | A. Close as `failed` (chosen) | B. New `parked` status | C. A20 `devops_parks` |
|---|---|---|---|
| Lifecycle fit | an existing terminal state; Retry already reopens it | new status: DB check, `DevOpsRequestStatus`, `DEVOPS_REQUEST_OPEN/TERMINAL`, every `status IN (...)` SQL, web, runner `aom-cli`, CEO | per-engineer, not per-request |
| Not offered again | yes, `devopsPass` reads only `queued` | yes, if every reader learns the status | no, it probes on a back-off |
| Reason reaches Ada | already, through the `failed` wake | needs a new wake path | no |
| Other requests unaffected (AC4) | yes | yes | **no**, it holds the engineer's whole queue |
| Shared helpers show it ended (AC5) | `isDevopsRequestTerminal('failed')` is already true | needs helper changes and UI | n/a |
| Old events load | additive optional field | new enum value; old events fine | n/a |
| Size | small | large, crosses several modules | wrong behaviour |

The requirement says to close when the refusal is permanent for this runtime and to park when a different runtime or a
later release could serve it. For the request as filed, a runtime refusal is permanent: this runtime on this
workstation will refuse it every time. It changes only when someone acts, either by switching the DevOps runtime or by
updating the runner to a release that lifts the refusal (GWP-563..566). The card counts that action, or asking again,
as "someone acts on it". The existing action for that is Retry on a `failed` request, so **closed (`failed`)** matches
the existing lifecycle. A parked status would add a third waiting kind with no automatic resume trigger, which only
looks different from `failed`.

Not chosen, possible follow-up: automatically reopen runtime-refused requests when the workstation's DevOps runtime
changes (`alignDevopsRuntime` or `AgentChanged.runtime`). It is not needed for the acceptance criteria, and reopening
on a runtime change without a person could re-offer work the new runtime also refuses. It is filed as a backlog
suggestion.

## Design

### D1. Shared: an additive refusal record (packages/shared/src/events/devops.ts)

```ts
/** GWP-562: the DevOps request was refused for the workstation's DevOps runtime (closed as failed, never requeued). */
export const DevOpsRuntimeRefusalSchema = z.object({
  /** The runtime of the refused shift (`shifts.runtime`), e.g. `opencode`. */
  runtime: z.string().min(1).max(60),
  /** What was refused, in plain words ("a read-only scan", "this DevOps request"). */
  what: z.string().min(1).max(200),
  /** The runner's reason without the `runtime_role_refused:` prefix. */
  why: z.string().min(1).max(2000),
});
export type DevOpsRuntimeRefusal = z.infer<typeof DevOpsRuntimeRefusalSchema>;
```

`DevOpsRequestCompleted` payload gets `refusal: DevOpsRuntimeRefusalSchema.optional()`. Absent on every old event, so
old streams still load (test e). Keep it next to `conflictMove` with the same additive comment style. Export it from the
package index the same way `DevOpsRequestContextSchema` is exported.

No new status. `isDevopsRequestTerminal`, `DEVOPS_REQUEST_TERMINAL` and `DEVOPS_REQUEST_OPEN` stay as they are. AC5 is
met because the request ends in `failed`. Add a one-line shared test that `isDevopsRequestTerminal('failed')` is true
and `DEVOPS_REQUEST_OPEN` does not contain it, plus a parse test of `DevOpsRequestCompleted` with and without
`refusal`.

### D2. Server: recognise the refusal (new `apps/server/src/commands/devops-refusal.ts`)

```ts
const PREFIX = /^(?:Shift could not start:\s*)?(?:runtime|codex)_role_refused:\s*/i;

/** The runner's runtime refusal of a DevOps shift (`shift.rejected`), or null for any other rejection. */
export function runtimeRefusalOf(msg: { reason: string; detail?: string; refusedLocally?: boolean }): string | null {
  if (msg.refusedLocally || msg.reason !== 'internal') return null;
  const d = (msg.detail ?? '').trim();
  if (!PREFIX.test(d)) return null;
  return d.replace(PREFIX, '').trim().slice(0, 2000) || 'the DevOps runtime cannot do this work';
}

/** "a read-only scan", "a repository hygiene run", ...: what the request asks for, for the refusal text. */
export function refusedWorkOf(req: Row): string // from req.hygiene / req.context.requestKind:
//   hygiene -> 'a repository hygiene run'; run_scan|deploy_scan -> 'a read-only scan'; run -> 'setting up a run';
//   recipe -> 'a run recipe'; otherwise 'this DevOps request'

/** The one text every audience gets (request thread, card thread, result summary, Ada's wake). */
export function runtimeRefusalText(r: DevOpsRuntimeRefusal): string
//   `DevOps on ${r.runtime} cannot do ${r.what}: ${r.why}. The request is closed and will not be offered again. ` +
//   `Switch the workstation's DevOps runtime or update the runner to a release that allows it, then press Retry on the request.`
```

Only the prefix is matched, never a substring, so a rejection that merely mentions the words is not caught (this
covers "do not cancel requests that failed for other reasons").

### D3. Server: end the request instead of requeueing it

1. `applyShiftRejected` (`commands/shifts.ts`), DevOps branch. After `classifyDevopsRejection`, use the refusal only
   when there is no park (`block` is null), so a grant or box park keeps priority. Pass it to `endDevopsShift`:

   ```ts
   const why = block ? null : runtimeRefusalOf(msg);
   await ctx.store.append(await endDevopsShift(tx, s, 'rejected', {
     finalText: msg.detail,
     ...(why ? { runtimeRefused: { runtime: String(s.runtime), why } } : {}),
     ...existing extras
   }), { tx });
   ```

   The `msg.cancelled && msg.refusedLocally` path above it is unchanged.

2. `endDevopsShift` (`commands/devops.ts:1773`) gets a new extra `runtimeRefused?: { runtime: string; why: string }`.
   With it and a running `req`:
   - build `refusal = { runtime, what: refusedWorkOf(req), why }` and `text = runtimeRefusalText(refusal)`;
   - load the card if `req.card_id` (`SELECT * FROM cards WHERE id=$1`), because `endDevopsShift` already has `tx`;
   - call `devopsShiftEndEvents(req, outcome, orgId, finalText, refusedLocally, parkedMessage, { refusal, text, card })`.

3. `devopsShiftEndEvents` (`commands/devops.ts:1735`) gets an optional last parameter. With a refusal it emits:
   - `DevOpsRequestCompleted { requestId, status: 'failed', summary: text.slice(0, 2000), refusal }` (not `Requeued`);
   - `threadMessage(req.thread_id, ..., 'system', text, { runtimeRefusal: refusal })` on the request thread;
   - `cardThreadNote(card, text, { devopsRequestId: req.id, runtimeRefusal: refusal })` when the request has a card.
     This is the card thread of a person who asked from a card, of an agent's `aom devops`, and of Ada's card-scoped
     requests.

   Without a refusal the function behaves exactly as today (AC4).

   The approval Desk item: a refused shift has not reached `needs_approval` (the runner refuses before any hold), so
   there is nothing to resolve. If `req.approval?.deskItemId` is set, resolve it as `failDevopsRequestEvents` does
   (`DeskItemResolved`, `acknowledged`). The simplest way is to call `failDevopsRequestEvents([req], text, text)` and
   add the `refusal` to its `DevOpsRequestCompleted` through a new optional `opts.refusal`. That keeps one way of
   failing a request and gives the request-thread message for free. The builder may choose either way, but must not
   emit the thread message twice.

4. Projection `DevOpsRequestCompleted` (`projections/devops.ts:212`): merge `refusal` into `context` as `runtimeRefusal`,
   the same way as `conflictMove`. This needs no migration and no side table. Build the merge object in TS and pass one
   jsonb parameter (null when empty), so the existing `CASE` stays as it is:

   ```ts
   const add = { ...(p.conflictMove ? { conflictMove: p.conflictMove } : {}),
                 ...(p.refusal ? { runtimeRefusal: p.refusal } : {}) };
   // context = CASE WHEN $5::jsonb IS NULL THEN context ELSE COALESCE(context, '{}'::jsonb) || $5::jsonb END
   // $5 = Object.keys(add).length ? JSON.stringify(add) : null
   ```

   `result_summary` already gets the text, so the web list, card facts and `aom devops --wait` show it with no UI change.

5. Projection `DevOpsRequestRetried`: also clear the stale refusal with
   `context = CASE WHEN context ? 'runtimeRefusal' THEN context - 'runtimeRefusal' ELSE context END`. A new refusal sets
   it again.

6. CEO (Ada): nothing new to build. `DevOpsRequestCompleted { status: 'failed', summary: <refusal text> }` already gives
   her an urgent `devops_result` wake with `reason` = the text (`ceo/wakes.ts` ~429, `devopsResultDetail`), and a
   `task_follow_up` wake if a CEO task watches the request. Optionally add `refusal` to the `devopsResultDetail` return
   (`...(p.refusal ? { refusal: p.refusal } : {})`) so her brief has it structured. Keep the wake `untrusted: true` as
   it is: `why` is runner text. `ceo/operator.ts devopsRequestOf` is not involved. It only maps a Desk item to the
   request Ada filed, and the planning note listed it only as "not read yet".

7. `failRefusedRequest` (`dispatcher/devops.ts:23`, the post-as refusal: runner too old or too many app repositories).
   This is not a runtime refusal, but it is the same "closed, never offered" path, and today it reaches only the
   request thread. Add the card-thread line there as well (`cardThreadNote` with the same `why`, card loaded in the
   transaction). Leave its behaviour otherwise alone. A test reaching it is welcome, since no test does today, but it
   is not required by the acceptance criteria.

### D4. Not offered again

`devopsPass` reads `WHERE r.status = 'queued'` only. A `failed` request is never read again until
`DevOpsRequestRetried` (a person's Retry) or a new request. No dispatcher change is needed. `DevOpsRequestCompleted`
is already in the dispatcher's wake-up event list, so the pass that follows finds nothing to offer for it.

### Files

| File | Change |
|---|---|
| packages/shared/src/events/devops.ts | `DevOpsRuntimeRefusalSchema`, `refusal` optional on `DevOpsRequestCompleted` |
| packages/shared/src/index.ts (or the events barrel) | export the schema and type, if the barrel does not re-export the file |
| apps/server/src/commands/devops-refusal.ts (new) | `runtimeRefusalOf`, `refusedWorkOf`, `runtimeRefusalText` |
| apps/server/src/commands/shifts.ts | `applyShiftRejected` DevOps branch passes `runtimeRefused` |
| apps/server/src/commands/devops.ts | `endDevopsShift` / `devopsShiftEndEvents`: the refusal path |
| apps/server/src/commands/devops-retire.ts | optional `opts.refusal` on `failDevopsRequestEvents` (if reused) |
| apps/server/src/projections/devops.ts | `Completed` merges `runtimeRefusal`; `Retried` clears it |
| apps/server/src/ceo/wakes.ts | optional: `refusal` in `devopsResultDetail` |
| apps/server/src/dispatcher/devops.ts | `failRefusedRequest` also posts the card-thread line |
| docs/ARCHITECTURE.md section 16.2 (DevOps queue) | one paragraph: a runtime refusal closes the request as failed with `runtimeRefusal`; Retry reopens it |

About 150 to 200 changed lines with tests. No migration.

## Tests (apps/server, DB-backed like the other DevOps tests; shared unit tests)

New file `apps/server/test/devops-runtime-refused.test.ts`, modelled on `devops-cancel.test.ts` (terminal deny via
`r.rejected(...)`) and `devops-card-fence-notice.test.ts` (a hygiene request dispatched to the fake runner):

| Test | Criterion |
|---|---|
| (a) dispatch a request with a card; `r.rejected(shiftId, 'internal', { detail: 'runtime_role_refused: a read-only scan runs outside ...' })` → status `failed`, `context.runtimeRefusal = {runtime, what, why}`, `result_summary` holds the reason, request-thread message and card-thread message carry it, no `DevOpsRequestRequeued` event in the stream | AC1, AC2 |
| (a') the same with `detail: 'Shift could not start: runtime_role_refused: ...'` and with `codex_role_refused:` | AC1 |
| (b) a request Ada filed (setup as in `ada-devops.test.ts`) refused the same way → a `ceo_wakes` row `reason='devops_result'`, urgent, `detail.reason` contains the refusal text | AC2 |
| (c) after (a): `dispatcher.cooldown.clear()`, `clock.advance(31_000)`, `dispatcher.run()` **twice** → no second `shift.start` for that request id, status still `failed`. The cooldown must be cleared, or the test passes because of the 30 s cooldown and not because of the fix | AC3 |
| (d) regression: `r.rejected(shiftId, 'internal', { detail: 'Shift could not start: spawn ENOENT' })` → `DevOpsRequestRequeued`, status `queued`, and after clearing the cooldown the next pass offers it again (one new `shift.start`). This also proves the harness in (c) can see a second offer | AC4 |
| (d') a `devops_blocked` rejection still parks (A20) and is not turned into a refusal | AC4, "do not cancel other failures" |
| (d'') Retry of the refused request: status `queued`, `context.runtimeRefusal` cleared, offered on the next pass | AC3 ("until someone acts") |
| (e) shared: `DevOpsRequestCompleted` parses without `refusal` (old event) and with it; projection replay of an old `Completed` leaves `context` unchanged | constraint: old events load |
| shared: `isDevopsRequestTerminal('failed') === true`, `'failed'` not in `DEVOPS_REQUEST_OPEN` | AC5 |
| unit: `runtimeRefusalOf` for prefix, prefixed, codex, other `internal`, `refusedLocally`, non-`internal` reason | AC1, AC4 |

Run: `pnpm --filter @aom/shared typecheck` and its unit tests; `pnpm --filter @aom/server typecheck`, then the new
test file and `devops-cancel`, `devops-park`, `devops-park-compat`, `ada-devops`, `devops-card-fence-notice` one at a
time. The DB-backed server tests need the local Postgres the server suite already uses. If the shift sandbox has none,
say so in the handoff and leave them to the tester.

## Acceptance criteria mapping

| AC | Met by |
|---|---|
| 1. Refused for the runtime → closed, not requeued | D3.1 to D3.3: `DevOpsRequestCompleted failed` instead of `DevOpsRequestRequeued`; test (a) |
| 2. Reason stored and shown to the requester or Ada | D1 `refusal`, D3.4 `context.runtimeRefusal` and `result_summary`, D3.3 request and card thread lines, D3.6 Ada's existing `devops_result` wake; tests (a), (b) |
| 3. Not offered again, two passes | D4; test (c) with the cooldown cleared |
| 4. Other requests dispatched as before | prefix-only match, park keeps priority, the default path unchanged; tests (d), (d') |
| 5. Shared helpers show it ended | `failed` is in `DEVOPS_REQUEST_TERMINAL`; shared test |

## Risks and traps

- **The cooldown hides the bug.** The gateway sets a 30 s agent cooldown on every `shift.rejected`. A "no second
  offer" test that does not clear it passes on the base commit too. Write (c) and (d) together. (d) must show a
  second offer.
- **Do not match substrings.** Only the prefixes in D2. Other `internal` rejections (box cannot start, app identity,
  scratch clone) keep today's requeue.
- **Park first.** If `classifyDevopsRejection` returns a block, the A20 park path runs and the refusal is ignored.
- **No duplicate thread message.** `devopsShiftEndEvents` already posts the requeue text. With a refusal, post the
  refusal text instead, not both.
- **A tester card parked on an environment request** that is refused: `unparkPass` releases it, and its next check
  may file a new request that the same runtime refuses again. That is a new request (a person or card acting), not a
  re-offer, and each refusal is now visible on the card thread. If it shows up in UAT, the follow-up is to keep the card
  held on a runtime refusal. Not in scope.
- Runner text in the thread and wake is untrusted. It is already capped (2000) and Ada's wake is `untrusted: true`.

## Follow-up (backlog suggestion)

Reopen runtime-refused DevOps requests by themselves when the workstation's DevOps runtime changes to one that can do
the work (`AgentChanged.runtime` on a DevOps engineer, `alignDevopsRuntime`), with a thread line.
