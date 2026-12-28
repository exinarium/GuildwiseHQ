# GWP-863: a tool approved on the computer leaves its Desk item open

## Question

A tool request that needs the computer (a `tool.approve` hold) can be answered three ways: on the Desk, on the
computer (`guildwise-runner approve|deny`, the local approvals page) or with a passkey. Only the Desk answer closes the
`tool` Desk item, so the bootstrap step "Install the tools" waits for ever after a yes on the computer. How do we close
the item with the right outcome, keep older runners working, and leave the person one item with one clear next step?

## Findings (code read on base 1704648af)

1. **Where the hold comes from.** `apps/runner/src/runner.ts:4648-4686` (`toolManager().raise`): the runner sends
   `tool.request` (acked) and, when `needsPasskey`, holds `kind: 'tool.approve'` with `commandId: requestId` and
   `replay: { type: 'tool.approve', body: { requestId } }`. The server turns `tool.request` into one `tool` Desk item
   (`apps/server/src/commands/tools.ts:83 applyToolRequest`, `data.workstationId`, `data.requestId`) and
   `approvals.held` into a `workstation_holds` row plus a `workstation_hold` alert
   (`apps/server/src/commands/workstation-holds.ts:186 syncWorkstationHolds`). The row keeps `command_id = requestId`
   and `kind = 'tool.approve'`: **the server can already join the hold to its tool item** (`workstation_id` +
   `command_id` = `data.workstationId` + `data.requestId`).
2. **Where the local answer ends.** `Runner.runApproved` (`runner.ts:6887`) calls `ToolManager.accept(requestId,
   'local'|'passkey')`; `refuseHeld` (`runner.ts:6983`) calls `decline(requestId)`. Both only change `tools.json`
   (`toolbox/installed.ts`, `ToolRequestRecord.state`). Nothing is sent. `refuseHeld` is called for a local deny
   (`opts.denied`), a relayed web deny (`decidedBy: 'web'`, also `denied`), the 24 h expiry (`HELD_EXPIRED_REASON`, no
   `denied`) and two internal withdrawals (`runner.ts:3498`, `approvals.ts:358`).
3. **The Desk close path.** `apps/server/src/commands/desk.ts:603-627`: approved -> `tool.install` relayed, then
   `environmentRequestEvents(..., 'tool_approved')`; rejected -> `tool.decline` relayed. Approve is refused with
   `needs_passkey` when `data.needsPasskey`.
4. **What the setup step reads.** `toolDeskOf` (`bootstrap/engine.ts:104`): `open` = open tool items of the
   project/computer; `declined` = closed since the step started with `answer_option <> 'approved'`. `settle`
   (`bootstrap/pass.ts:21`, run by the dispatcher every pass) fails the step `tools_declined` or re-sends it
   (`BootstrapStepRetried`). So closing the item with resolution `approved` / anything else is all the step needs;
   **no new step state is needed**.
5. **Durable runner->server delivery exists.** `connection/client.ts` + `connection/outbox.ts`: a type in
   `RUNNER_ACKED_TYPES` is written to disk before sending, resent after every reconnect and process restart, dropped on
   the server's `ack`. An older server rejects an unknown type in `RunnerToServerSchema` (logged, never acked), so a
   new type must be gated by a `welcome.features` flag or it would sit in the outbox for ever.
6. **Passkey approval of a tool hold is blocked on the server today.** The runner allows a passkey for `tool.approve`
   (`policy/passkey-kinds.ts:22`, test `toolbox-report.test.ts:70`), but the server's mirror
   `PASSKEY_APPROVABLE_KINDS` (`packages/shared/src/security/index.ts:287`) lacks it, so
   `relayPasskeyApproval` (`commands/passkeys.ts:429`) refuses with `passkey_not_allowed`, `workstationApprovals`
   reports `passkeyApprovable: false` and the alert shows no passkey button. AC 2 cannot pass without aligning the
   mirror with the runner's rule (the runner stays the authority; its rule does not change).
7. **Retry after a decline asks nothing.** After `tools_declined`, Retry re-sends the step; the runner's
   `ToolManager.one` finds `declinedFor(...)` and answers `declined` again, so the step fails again. The runner already
   has `tool.retry {toolId, projectId}` (`runner.ts:7843`, `ToolManager.retry` -> `clearDeclined`) but the server
   never sends it. For the new "not answered on the computer" case (expiry) Retry would never ask again. The
   `tools_declined` words already say "try again and say yes on the Desk".
8. **Desk 'Not now' on a computer tool leaves the hold on the computer.** `toolAnswer('tool.decline')`
   (`runner.ts:4693`) declines the record but the `tool.approve` hold stays held for 24 h; a later local approve then
   fails ("The request is declined"). Small runner fix below.
9. **E2E.** The test named on the card ("... waits for its approval on the Desk ...") exists only on GWP-858's branch
   (commit 120e19924), not on development; base has the older "fails the tools step ..." version at
   `e2e/tests/bootstrap.spec.ts:279`. GWP-858 is in Test, blocked; its tester could not run this test (no nested
   sandbox). `e2e/support/outside-session.test.ts` already fails if a spec skips with `LOCAL_APPROVAL_REASON` while its
   project is not in `OUTSIDE_SESSION_PROJECTS`.

## Options

| Topic | Option | Verdict |
| --- | --- | --- |
| Runner delivery | A. plain `client.send` of a new acked type | Breaks on an older server (outbox never acked, resent for ever). |
| | **B. answer kept on the `tools.json` request record, handed to the outbox once the server announces the feature** | Survives offline and restart (record is on disk before the welcome; outbox after), never sent to an older server. **Chosen.** |
| Server close | A. second close function for the runner | Forbidden by R2. |
| | **B. extract the tool branch of `closeLockedItemIn` into one shared function used by both paths** | **Chosen.** |
| Older-runner fallback | A. close approved when the hold disappears | Forbidden (never approve without the check). |
| | B. close as not answered at once | Breaks the "approved on an old runner" case (R4 tool present). |
| | **C. a dispatcher pass: hold gone + no answer -> re-run the check (re-send the waiting step, else `env.ensure`), then close from evidence: tool reported installed -> approved; check failed / 10 min deadline -> not answered** | **Chosen.** Also covers expiry (R5) and an old runner's Desk-relayed deny. |
| One item (R6) | A. filter the alert out in the Desk query | Alert row still counted, pushed, listed in history. |
| | **B. do not create the alert item for a `tool.approve` hold whose tool item is open; show the hold's approve command and passkey button on the tool item** | **Chosen.** The hold row stays (approvals page, counts, fallback). |

## Design

### Protocol (packages/shared/src/protocol/runner.ts)

```ts
/** Announced in `welcome.features` by a server that reads `tool.answered`. */
export const TOOL_ANSWER_FEATURE = 'tool-answer:1';
/**
 * `tool.answered` (acked): a tool request the runner held for a local answer was decided on this computer, by the
 * passkey or by a refusal relayed from the web. Sent once per request until acked; the server closes the Desk item.
 */
export const ToolAnsweredSchema = msg('tool.answered', {
  requestId: z.uuid(),
  decision: z.enum(['approved', 'refused']),
  how: z.enum(['local', 'passkey', 'web']),
});
```
Add it to the `RunnerToServerSchema` union, `RUNNER_ACKED_TYPES` and the type exports next to `ToolRequestSchema`.
Add `'tool.approve'` to `PASSKEY_APPROVABLE_KINDS` (packages/shared/src/security/index.ts) with a comment that it
mirrors the runner's `PASSKEY_KINDS` (finding 6).

### Runner (apps/runner)

- `toolbox/installed.ts`: `ToolRequestRecord` gains
  `answer?: { decision: 'approved' | 'refused'; how: 'local' | 'passkey' | 'web'; at: string; queued?: boolean }`,
  plus `setAnswer(requestId, answer)` and `pendingAnswers()` (answer present and not `queued`). Old files without the
  field read as before.
- `runner.ts`:
  - `runApproved`, `tool.approve` branch: when `accept(...)` returns `approved`, record
    `{ decision: 'approved', how: r.decidedBy === 'passkey' ? 'passkey' : 'local' }`, then `flushToolAnswers()`.
  - `refuseHeld`, `tool.approve` branch: when `decline(...)` returns non-null **and** `opts.denied` is true, record
    `{ decision: 'refused', how: r.decidedBy === 'web' ? 'web' : 'local' }` and flush. Expiry and internal withdrawals
    send nothing (the server fallback handles them; card test plan "an expired hold sends nothing").
  - `flushToolAnswers()`: return unless `this.serverFeatures.has(TOOL_ANSWER_FEATURE)`; for each pending answer
    `this.client.send('tool.answered', {...})` (acked: the outbox persists it before sending) then mark
    `queued: true`. Called after each decision and in the welcome handler after `reportTools()` (`runner.ts:~2074`).
  - `toolAnswer` (Desk answer): after a successful `tool.decline` or `tool.install`, withdraw the matching hold:
    `this.approvals.withdraw((h) => h.replay.type === 'tool.approve' && (h.replay.body as {requestId?: string}).requestId === requestId, 'answered on the Desk')`
    (finding 8; `withdraw` does not call `refuse`, so no answer is sent for a Desk answer).

### Server (apps/server)

1. **Shared close** - new `apps/server/src/commands/tool-items.ts` (or in `commands/tools.ts`):
   ```ts
   export type ToolOutcome = 'approved' | 'declined' | 'not_answered';
   /** The effects of closing a `tool` item, for the Desk answer and the computer's own answer alike. */
   export async function toolItemEffectsIn(ctx, tx, item: Row, outcome: ToolOutcome,
     opts: { relay: boolean }): Promise<{ workstationToDeliver?: string }>
   ```
   relay=true (Desk): keeps today's `needs_passkey` refusal and enqueues `tool.install` / `tool.decline`.
   Both paths: on `approved`, `environmentRequestEvents(ctx, tx, project, ws, 'tool_approved')` as today.
   `desk.ts:603-627` calls it (behaviour unchanged, AC 10). A second helper
   `closeToolItemFromComputerIn(ctx, tx, item, outcome, device)` calls it with relay=false and appends the
   `DeskItemResolved`: `approved` -> resolution `approved`; `declined` -> `rejected`; `not_answered` ->
   `acknowledged`; `by: { kind: 'system' }`, `device: 'computer_itself' | 'passkey'`, note
   `Approved on <computer>.` / `Refused on <computer>.` / `Not answered on <computer>.` (`toolDeskOf` counts the last
   two as declined, so `settle` gives `tools_declined`.)
2. **Gateway** - `runner-gateway/handlers.ts`: add `TOOL_ANSWER_FEATURE` to the welcome features next to
   `TOOL_POLICY_FEATURE` (~1634) and
   `case 'tool.answered': await applyToolAnswer(this.ctx, conn.workstationId, msg); return this.ack(conn, msg);`.
   `applyToolAnswer` (in the tools module): in `withAppendTx`, `SELECT ... FROM desk_items WHERE kind='tool' AND
   data->>'requestId'=$1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`;
   - none -> ignore (acked: the runner stops resending);
   - `data.workstationId !== conn.workstationId` -> `ctx.log.warn({ requestId, workstationId, raisedBy }, 'tool.answered from a computer that did not raise the request')`, item untouched (same audit convention as `command.result` for a command the workstation does not own, handlers.ts:534);
   - `status <> 'open'` -> no-op (idempotent: Desk answer, earlier answer, fallback);
   - else `closeToolItemFromComputerIn(..., decision === 'approved' ? 'approved' : 'declined', how === 'passkey' ? 'passkey' : 'computer_itself')`, then `dispatcher.trigger()` so `settle` runs at once.
3. **One item (R6)** - `syncWorkstationHolds`: for a new hold with `kind === 'tool.approve'` whose `commandId` is the
   `requestId` of an **open** `tool` item of this workstation, insert the `workstation_holds` row with
   `desk_item_id = NULL` and no `DeskItemCreated`. Every other hold unchanged.
   `queries/desk.ts attachHolds`: also attach `hold` to open `tool` items (join `workstation_holds` on
   `workstation_id`/`command_id`/`kind='tool.approve'`/`closed_at IS NULL`), **only when the viewer owns that computer**
   (`maySeeComputerHolds`; tool items are visible to project members, the approve command is not). Factor the row ->
   `WorkstationHoldDto` mapping out of `holdDtosByDeskItem` and reuse it. `attachHolds` needs the viewer id.
4. **Older runner / expiry fallback (R4, R5)** - new `toolHoldPass(ctx)` in the dispatcher, just before
   `bootstrapPass` (dispatcher.ts:321). Migration (next free number, e.g. `3082_tool_hold_check.sql`):
   `ALTER TABLE workstation_holds ADD COLUMN tool_check_at timestamptz;`.
   Candidates: open `tool` items joined to a **closed** `tool.approve` hold row of the same workstation/requestId,
   closed more than 30 s ago (lets an answer sent just before the held list land first), with no open hold row for the
   same requestId. Any close reason counts (`gone`, `expired`, `denied_from_desk`, `workstation_removed`).
   - `tool_check_at IS NULL`: set it, then start the check: if a running bootstrap job of this project on this
     workstation has its `tools` step running and waiting on the Desk, append `BootstrapStepRetried` for it (the step
     re-run is the environment check); otherwise append `environmentRequestEvents(..., 'tool_approved')`.
   - Checked: close **approved** only when `workstation_tools` shows `tool_id = data.toolId`, `state='installed'`,
     the version (`data.toolVersion`, exact or leading segments) and the project in `project_ids`. Close
     **not_answered** when the re-sent bootstrap step has ended `failed` after `tool_check_at`, or after a 10 minute
     deadline. Otherwise wait. Never approved without the installed tool (constraint).
5. **Retry asks again** - `bootstrap/engine.ts retryStep`: when the step is `tools` and its error is `tools_declined`,
   in the same transaction enqueue `tool.retry { toolId, projectId }` for each tool item of this project/workstation
   closed not-approved since the step started (only to a runner with `TOOL_MANAGER_CAPABILITY`), before the
   `BootstrapStepRetried`; deliver after commit. Without this, Retry after "not answered" fails the same way for ever
   (finding 7).

### Web (apps/web)

- Extract from `components/WorkstationHoldDeskItem.tsx` the approve part (the `LocalCommand` with `approveCommand`,
  the "Approve with passkey" button built on `usePasskeyHeldApproval` + `useWorkstationApprovals` /
  `useWorkstationPasskeys`, and its confirm dialog) into one component, e.g. `HeldApproveControls({ hold })`; the alert
  uses it unchanged. Note: `desk/PasskeyApprove.tsx` is the server-verified Desk passkey (merges/releases); a held
  item's passkey is verified by the runner, so the held flow is the right one to reuse.
- `pages/Desk.tsx ToolDeskItem`: when `item.hold?.open`, show "Approve it on <computer>" with
  `HeldApproveControls` instead of the disabled Approve button; `Not now` stays (Desk path, unchanged). Without a hold
  (not the computer's owner, older server data) render as today. Keep test ids `desk-tool`, `desk-tool-level`; add
  `desk-tool-hold`. Expect a small text merge with GWP-862 in Desk.tsx (different components).

### E2E (tester; builders do not edit e2e/**)

`e2e/tests/bootstrap.spec.ts`, test "a tool that cannot be downloaded ..." (GWP-858's rewrite if it has merged, else
the base version at :279): skip with `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)`; `test.setTimeout(600_000)`;
start the runner for this test with `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY=http://127.0.0.1:9` so every download
fails the same way; wait for the tools step to wait on the Desk; check the Desk shows one item for Go (no
"Waiting for your approval" alert) with the approve command; read the hold id (`workstation_holds.hold_id` by
`command_id = data.requestId`) and run `approveHeld(home, holdId)`; assert the tool item closes `approved`, the step
leaves "Waiting for your answer on the Desk", then fails with a download error (not `tools_declined`), Try again
works. `e2e/support/outside-session.ts`: add `'bootstrap'` to `LOCAL_APPROVAL_TEST_PROJECTS`;
`outside-session.test.ts`: assert it is there. GWP-858 must drop this test from its scope.

## Acceptance criteria -> design

| AC | Covered by |
| --- | --- |
| 1 approve on computer -> item approved, env check, step goes on | runner `runApproved` answer + flush; `applyToolAnswer` -> `closeToolItemFromComputerIn('approved')` -> env check; `settle` re-sends. Tests: runner answer test, server `tool-answer` test, settle test. |
| 2 same with passkey | `how: 'passkey'` from `decidedBy`; `PASSKEY_APPROVABLE_KINDS` gets `tool.approve` so the relay works; device `passkey`. |
| 3 refused -> declined, `tools_declined`, Retry | `refuseHeld` (denied) -> `refused` -> resolution `rejected`; `settle` fails `tools_declined`; `retryStep` sends `tool.retry`. |
| 4 wrong computer | `applyToolAnswer` ownership check, warn log, item open, ack. |
| 5 already closed / twice | `status <> 'open'` no-op + ack. |
| 6 offline / restart | answer on the `tools.json` record before the welcome, then the durable outbox; flushed on every welcome. |
| 7 expiry -> not answered, `tools_declined` + Retry | `toolHoldPass` check then `not_answered` (`acknowledged`); `settle`; `tool.retry` on Retry. |
| 8 older runner | `toolHoldPass`: re-send step / `env.ensure`; installed -> approved, else not answered. Older runners never see the feature flag. |
| 9 exactly one item | `syncWorkstationHolds` skips the alert; `attachHolds` + `ToolDeskItem` show command, passkey, Not now. Other holds unchanged. |
| 10 Desk answer unchanged | Desk branch calls the shared function with relay=true; existing `tool-policy.test.ts` Desk tests stay green. |
| 11 E2E | tester, see above (`aom e2e-change` recorded). |
| 12 unit tests | listed below. |

## Tests to add (builder)

- Runner (`apps/runner/test/`, next to `toolbox-report.test.ts`): local approve and passkey approve record and send
  `{requestId, approved, local|passkey}`; local deny and web deny send `refused`; expiry sends nothing; with the
  feature absent nothing is sent and it is sent on the next welcome with it; a pending answer survives a new
  `InstalledStore` on the same file (restart); `queued` set after the send; Desk `tool.decline` withdraws the hold.
- Server (`apps/server/test/tool-policy.test.ts` or a new `tool-answer.test.ts`, DB tests): approved closes approved,
  queues the env check, no `tool.install` relayed; refused closes `rejected` and `settle` fails `tools_declined`;
  other workstation -> item open; closed item and duplicate -> no-op; unknown id -> no throw; fallback pass: hold gone
  -> check started once (step re-sent), tool reported installed -> approved, step failed / deadline -> not answered;
  an expired hold the same; Desk answer still relays `tool.install` / `tool.decline` and refuses `needs_passkey`;
  `syncWorkstationHolds` raises no alert for a tool hold with an open tool item and still does for other holds
  (`workstation-holds.test.ts`); `retryStep` after `tools_declined` enqueues `tool.retry`; `attachHolds` gives the
  hold to the computer's owner only.
- Shared: `approval-challenge.test.ts` lists `tool.approve`.
- Web: `ToolDeskItem` with an open hold shows the command, the passkey button (when approvable) and Not now; without a
  hold as today; `WorkstationHoldDeskItem` tests unchanged.

## Risks

- **Message order**: an answer and the next `approvals.held` can be applied out of order; the 30 s grace and the
  "item already closed" no-op make the fallback harmless when the answer arrives.
- **`tool.retry` ordering** against the re-sent step: both go in one transaction, `tool.retry` first; the runner
  handles it synchronously. If ever reordered, the next Retry fixes it.
- **Passkey mirror**: adding `tool.approve` to the server's list follows the runner's existing rule
  (`passkey-kinds.ts`, ledger GWP-242: off-list tools need "the passkey on that computer"); the runner still checks
  every assertion. If the owner reads this as a passkey-rule change, drop it and AC 2 stays unmet; flagged in the
  handoff.
- **Open alerts from before the upgrade** for tool holds stay until their hold ends (they close as today).
- Size: runner, server (gateway, desk, bootstrap, dispatcher, migration), shared, web: well over 200 lines.
