# CEO stays on a removed computer after a reinstall (owner card 278): design

## Question

An Owner pairs computer A, uninstalls the Guildwise app on A (A is unlinked), installs again and pairs the same Mac
as a new computer B. B is online, but the CEO's home is still A. The chat says "offline" and the Owner's first message
waits for ever. Why does this happen, and what is the smallest change that fixes it on every path (pairing, unlink,
move, retire, change of owner, and data that is already broken)?

## Findings (read in the code at `1e6d0dd4d`)

### F1. Pairing only binds a CEO whose home is NULL

`apps/server/src/ceo/provision.ts` `ceoBindEvents` selects `a.workstation_id IS NULL`. A CEO whose `workstation_id`
points at an unlinked computer is skipped. `pairRunner` (`commands/workstations.ts:251`), `enrollCodespace` (through
`pairRunner`) and `ceoHomeEvents` (`commands/workstation-serving.ts:83`, for a hire or for "Works for" turned on) all go
through this query.

### F2. Unlinking leaves the CEO's home on the removed computer

`unlinkWorkstationIn` (`commands/workstations.ts:514`) releases claims, ends shifts, fails DevOps requests, retires
DevOps engineers and marks places as removed. It does nothing for the CEO: `agents.workstation_id` keeps the unlinked
id. All unlink paths call this one function: `unlinkWorkstation` (Unpair), `runner-gateway/leave.ts` (uninstall, the
Owner's case), `workstation-retire.ts:356`, `commands/platform.ts:529` (patchPlatformUser),
`governance/offboarding.ts:418`, `runner-gateway/signed-sweep.ts:74` and `simulation/host.ts:376`.

`retireWorkstation` rehomes the CEO itself before it unlinks: to the target (handover `move`, Owner only) or to no
home (`noHomeEvent`). The later `unlinkWorkstationIn` then finds no CEO on the computer.

### F3. A waiting message starts only when the computer it was queued for connects

- `CeoTurnQueued` stores `ceo_turns.workstation_id` = the home at send time.
- `ChatRelay.onReconnect(ws)` drains only threads with `t.workstation_id = ws` (`chat/relay.ts:1243`).
- `drainThread` makes a retry wait for `next.workstation_id` (`relay.ts:1220`). A retry queued for a removed computer
  never starts.
- `sendCeo` queues every new message while any turn of the thread is queued (`relay.ts:640-645`).
- Nothing reacts to `AgentRehomed`. After "Move Ada here" (`ceo/home.ts` `moveCeo`) the old turn waits for the old
  computer, and every newer message queues behind it. Ada seems silent even after the move.

`buildChatStart` (`chat/ceo-turns.ts:347`) already runs a turn on the agent's **current** home
(`agent.workstation_id`), not on `turn.workstation_id`. So a waiting turn only needs a trigger to start. Its data does
not need to be rewritten for the start to work.

### F4. The texts say "offline" for a removed computer

- `ceoChatState` (`ceo/chat-state.ts`) returns `workstation.online=false` for an unlinked home.
- `fullPowerOf` (`queries/ceo.ts:132`) gives `unknown`, which the web shows as "<name> is offline, so full power cannot
  be checked".
- `QueuedBanner` says "Queued: Ada answers when <name> is back".
- `sendCeo`'s push says "answers when <name> is back".
- `ceoReachable` (`ceo/state.ts`) says "<Ada> has no computer yet" for a home that is not active. The CEO page Overview
  shows the badge "Offline" (`state: 'offline'`) with that reason.
- `pass.ts` `offlineNotice` titles the urgent Desk notice "<Ada> is offline".

### F5. A turn running on the removed computer blocks the chat for ever (same fault, R6)

`workstationLost` keeps CEO turns open, because the runner normally reconnects and `reconcileCeoTurns` settles them on
its hello. An unlinked computer never says hello again. A `ceo_turns` row with `status='running'` on it stays running.
`sendCeo` then answers `busy` and `drainThread` returns early, for ever.

### F6. Computers page "Move all agents from this computer" (R5)

The server side is correct. `GET /api/agents/workstations` (`queries/move-targets.ts` `agentHomes`) lists workstations
of any status that still hold non-built-in agents. `StrandedWorkstations` (Settings > Computers) shows "Move all agents
from this computer" for each unlinked one with `agentCount > 0`. The CEO is built in, so it is not counted.

The fault is in the web cache. The `['agent-homes']` query is invalidated only by the web's own retire and move-all
mutations (`api/queries/workstations.ts:253`, `agent-move.ts:50`). It is not invalidated by live events
(`apps/web/src/ws/invalidate.ts`: the `workstation` and `agent` kinds do not list it). On a Computers page that is open
while the app is uninstalled and the computer paired again, the stranded section appears only after the 15 s staleTime
and a window focus. Fix: add `['agent-homes']` (and `['move-targets']`) to the `workstation` and `agent` kinds.

The same file lacks `['ceo']` for `agent` events, so the CEO page status (staleTime 60 s) does not follow an
`AgentRehomed`. Add `['ceo']` to the `agent` and `workstation` kinds as well.

### F7. Precedents to follow

- A repair that runs at every boot, unrecorded and idempotent: `data-migrations/org-inboxes.ts`, with an advisory lock.
- A one-time repair of removed computers: `data-migrations/deploy-removed-computers.ts`.
- Several projectors may handle one event type (`projections/index.ts` `buildProjectors`).
- `store.subscribe` fans committed events out to every process (LISTEN/NOTIFY, `eventstore/notifier.ts`), so an
  after-commit trigger also works across app and worker.
- `AgentRehomed` already has `fromWorkstationId` (optional).

## Options compared

### Moving waiting messages to the new home (R3)

| Option | How | For | Against |
|---|---|---|---|
| A. Projection side effect | A second `AgentRehomed` projector in `projections/ceo-front-door.ts` sets `ceo_turns.workstation_id` of the CEO's queued turns to the new home | Same append on every path (pairing, move, unlink, retire, owner change, repair) with no caller change; rebuilds the same | A projector writes a second table (already done elsewhere) |
| B. New event `CeoTurnsRehomed` | Each home-changing path appends it | Explicit audit | Seven call sites must remember it; easy to miss one (the cause of this bug) |
| C. No data change, only a smarter trigger | `onReconnect` and `drainThread` look at the CEO's current home | Smallest | `ceo_turns.workstation_id` keeps lying; the chat state and later readers would still see the old computer |

**Choice: A for the data, plus the trigger and query changes of C.** Each half covers a hole the other leaves:

- A turn queued after the move (a retry) still carries a stale id. The C changes cover that.
- The A projection keeps the data honest for readers.

### Starting the moved turns

| Option | For | Against |
|---|---|---|
| Call `drainThread` from each command after commit | Direct | Seven paths; inside a transaction there is no commit yet |
| **Subscriber on committed `AgentRehomed` of a CEO with a new home** | One place; runs after commit in the process that holds the runner socket | Needs a guard against two drains at once |

**Choice: the subscriber.** Put it in the `case 'AgentRehomed'` of `RunnerGateway.onEvent`
(`runner-gateway/gateway.ts:479`), which already reacts to this event after commit, or in a `ChatRelay` subscription.
Either is fine. Prefer the gateway case: it is the existing home of after-commit reactions to `AgentRehomed`.

### The repair at start (R4)

Run it at **every boot**, not recorded in `data_migrations`, like `org-inboxes`. The card asks for a repair that is
"safe to run at every start". A repair that is recorded once would not fix a CEO stranded later by a path we missed.
Its query is cheap: CEO agents joined to non-active workstations. It appends nothing when nothing matches.

### Telling the Owner the computer was removed

To know "removed" once the home is NULL, the server needs to remember why the home was cleared. Options:

1. Read the last `AgentRehomed` of the agent: `workstationId` null and `fromWorkstationId` not active. No schema change,
   but a home cleared for "serving off" would look removed once that computer is unlinked.
2. **An additive `reason: 'computer_removed'` on `AgentRehomed`**, read from the agent's last `AgentRehomed` event.
   Explicit, and old events stay valid.

**Choice: 2.** One indexed lookup on `events` by `stream_id`. Precedent: `move-targets.ts` reads
`WorkstationUnlinked.by` the same way.

## Recommendation and design

### 1. `apps/server/src/ceo/provision.ts`

**a) `ceoBindEvents` (R1).** For real (non-simulation) organizations, bind a CEO whose home is empty **or** not active:

```sql
WHERE o.owner_user_id=$1 AND a.role_key=$2 AND a.status='active'
  AND (a.workstation_id IS NULL
       OR ($3::uuid IS NULL AND NOT EXISTS (SELECT 1 FROM workstations hw WHERE hw.id = a.workstation_id AND hw.status = 'active')))
  AND (CASE WHEN $3::uuid IS NULL THEN NOT o.simulation ELSE o.id = $3::uuid END)
```

- Select `a.workstation_id` too. Put it in the rehome as `fromWorkstationId`.
- The simulation branch (`$3` set) keeps exactly `workstation_id IS NULL`, so `SimulationHostImpl.ensure` is unchanged.
- An offline but linked home is still `active`, so it is never rebound: no failover.
- `ceoHomeEvents` (Works for, hire) inherits the rule. That is intended: a computer that starts to serve the
  organization adopts a CEO whose computer is gone.

**b) New `ceoHomeLostEvents(tx, workstationId, actor, opts?)` (R2).** Used by `unlinkWorkstationIn`, by
`retireWorkstation`'s no-home case and by the repair.

```ts
/** The CEO's home computer is gone: the Owner's only other active computer that serves the org, else no home. */
export async function ceoHomeLostEvents(
  tx: Queryable,
  workstationId: string,
  actor: Actor,
  opts: { agentIds?: string[] } = {},
): Promise<AppendInput[]>
```

- **Agents.** Built-in CEOs (`role_key='ceo'`, `status <> 'retired'`) with `workstation_id = workstationId`, or the
  given ids. Exclude simulation orgs (`o.simulation`) and simulated computers (`w.simulation_org_id IS NOT NULL`).
  Simulation behaves exactly as today: the CEO keeps pointing at the old simulated computer.
- **Candidates.**
  `SELECT w.id FROM workstations w WHERE w.user_id = o.owner_user_id AND w.status='active' AND w.id <> $removed AND w.simulation_org_id IS NULL AND <wsServesOrgSql('w', org)>`.
  Exclude `$removed` explicitly, because during retire the removed computer is still `active` inside the transaction.
- **Exactly one candidate:** `AgentRehomed { workstationId: it, fromWorkstationId: removed }`.
- **Zero or several:** `AgentRehomed { workstationId: null, fromWorkstationId: removed, reason: 'computer_removed' }`.
- **Sandbox gate.** No `sandboxGate` here: the Owner's own computer, and the same as the pairing bind today. If the
  builder finds the move refused by policy for an unsandboxed runtime, fall back to no home.

**c) `ceoOwnerChangeEvents`.** No change in the binding. Its existing drop of the former Owner's queued turns **stays**.
This is how "each keeps its original author's authority" is met on that path: the old Owner's messages must not run
with the new Owner's full power (pre-production review S7, `test/ceo-owner-change-queue.test.ts`). Add
`fromWorkstationId: a.workstation_id` to its rehome for the audit trail.

### 2. `packages/shared/src/events/agent.ts`

Add `reason: z.enum(['computer_removed']).optional()` to `AgentRehomed`. It is additive and changes no projection
column.

### 3. `apps/server/src/commands/workstations.ts` `unlinkWorkstationIn`

Before `ctx.store.append(events, { tx })`, append `...(await ceoHomeLostEvents(tx, id, actor))`. This puts the CEO's
new home in the same append as `WorkstationUnlinked`. Every unlink path gets R2. Retire's own CEO events run first, so
there is nothing left to do there and no double event.

### 4. `apps/server/src/commands/workstation-retire.ts`

For the CEO no-home cases (`noHomeEvent(a)` for `ceos` at the non-owner `move` and at `needs_rehome`), use
`ceoHomeLostEvents(tx, workstationId, by.actor, { agentIds: [a.id] })` instead. Retiring A when exactly one other
computer serves the org moves the CEO there, as unlink does. The explicit `move` to the Owner's target is unchanged.
Simulation orgs keep `noHomeEvent`.

### 5. `apps/server/src/projections/ceo-front-door.ts`: waiting turns follow the home (R3, data)

```ts
// A CEO's waiting messages follow its home: they start on the new home, in order (no resend).
AgentRehomed: async (tx, e) => {
  const p = ev<'AgentRehomed'>(e).payload;
  await exec(
    tx,
    `UPDATE ceo_turns t SET workstation_id = $2::uuid FROM ceo_settings c
      WHERE c.agent_id = $1 AND t.org_id = c.org_id AND t.status = 'queued'
        AND t.workstation_id IS DISTINCT FROM $2::uuid`,
    [p.agentId, p.workstationId],
  );
},
```

The update only touches `workstation_id`. It does not touch the order (`queued_at`), the author
(`thread_messages.author_user_id`), `queued`, `retry_of` or `source`.

### 6. `apps/server/src/chat/relay.ts` (R3, start)

**a) New `releaseCeoQueue(agentId)`.** Find the queued owner-turn threads of the org whose CEO is `agentId`. If the
CEO's home is active and online, call `drainThread` for each.

**b) `drainThread`.**
- Replace the retry-only check (`next.retry_of && next.workstation_id && !isOnline(next.workstation_id)`) with: the
  **CEO's current home** (`agents.workstation_id` through `ceo_settings.agent_id`) must be set, active and online, else
  return. This holds for every owner turn, because `buildChatStart` runs it there anyway.
- Add a per-thread in-memory `draining` set (try/finally) so that the new trigger, `onReconnect` and `notify` cannot
  start the same turn twice.
- Keep the `queued_at > now - STALE_QUEUE_MS` filter: the 72-hour "ask the owner" rule is unchanged.

**c) `onReconnect(ws)`.** Select threads with
`t.workstation_id = $1 OR EXISTS (SELECT 1 FROM ceo_settings c JOIN agents a ON a.id = c.agent_id WHERE c.org_id = t.org_id AND a.workstation_id = $1)`.
This is robust against a turn row with a stale id.

**d) `ceoRetryQueued`.** Has no async access to the home, so leave it. The `drainThread` and `onReconnect` changes
cover a retry with a stale id.

**e) Trigger.** In `runner-gateway/gateway.ts` `onEvent`, `case 'AgentRehomed'`: when `p.workstationId` is set, also
`void ctx.services.chat.releaseCeoQueue(p.agentId).catch(log)`. `releaseCeoQueue` returns at once for an agent that is
not a CEO. When the new home is offline (the usual case right after pairing), the runner's hello later calls
`onReconnect`, which now finds the retargeted turns.

**f) F5, the running turn on a removed computer.** In the same `onEvent`, `case 'WorkstationUnlinked'` (after the
socket close), call `ctx.services.chat.reconcileCeoTurns(p.workstationId, [], e.createdAt, { reason: <removed text> })`
and then `releaseCeoQueue` for the CEOs of those orgs.
- Give `reconcileCeoTurns` an optional reason. The default stays "the Guildwise app restarted before the reply was
  ready". For this call use "the computer was removed before the reply was ready".
- Its existing retry and not-answered rule then applies. A turn that already acted is marked not answered, never
  resent automatically.
- Its `fail` message to the owner must use the new removed code (7b), not `workstationOffline`.

**g) `sendCeo`, removed home.** "Removed" means the CEO's `workstation_id` is NULL and its last `AgentRehomed` has
`reason='computer_removed'`, or `workstation_id` points at a non-active computer (before the repair, or a simulation
org).
- In that case **queue** the message: `CeoTurnQueued` without `workstationId`, `queued: true`, model resolved with no
  runtime reports, and no "Works for" or runtime check. Send `chat.queued` with `removed: true` instead of
  `workstationName`.
- This is what makes AC1 hold: the Owner uninstalled, wrote to Ada, then paired B, and the message is answered on B.
- The push text becomes "Queued: <Ada> answers once <Ada> has a computer again".
- A CEO that **never** had a home keeps today's behaviour (refused), so existing tests for a fresh organization do not
  change.

### 7. The home state the web needs (R2 texts)

**a) New helper `ceoHome(db, orgId, now)` in `ceo/state.ts`.** The single source for the chat state, the CEO page
status and `ceoReachable`:

```ts
export type CeoHome =
  | { state: 'online' | 'offline'; workstationId: string; name: string }
  | { state: 'removed'; removedName: string | null; choices: number }
  | { state: 'none'; choices: number };
```

- `choices` is the number of the Owner's active computers that serve the organization (`wsServesOrgSql`).
- "removed": as in 6g. `removedName` is the name of `fromWorkstationId`, or of the unlinked home.

**b) Shared DTOs (all additive).**
- `CeoChatStateDto.home?: { state: 'online'|'offline'|'removed'|'none'; removedName: string|null; choices: number }`
  in `packages/shared/src/api/ceo-front-door.ts`.
- The same `home` on `CeoStatusDto` (`api/ceo.ts`).
- `CHAT_ERROR.ceoComputerRemoved = 'ceo_computer_removed'` (`protocol/browser.ts`).
- An optional `removed?: boolean` on the `chat.queued` browser message.

**c) `fullPowerOf`.** For a home that is not active, return `{ state: 'unbound', workstationName: null }` (add
`w.status='active'`), never `unknown`. This removes the "is offline, so full power cannot be checked" line for a
removed computer.

**d) `ceoReachable`.** Add `code` to `Reachable`: `'no_ceo' | 'inactive' | 'no_home' | 'removed' | 'not_serving' |
'offline' | 'runtime' | 'sandbox' | 'old_app'`.
- For `removed`, the reason is `"<name>, the computer <Ada> ran on, was removed"`.
- `pass.ts` `offlineNotice`: when `code === 'removed'` or `'no_home'`, title `"<Ada> has no computer"`. The text says
  the computer was removed and to choose a computer for <Ada> on <Ada>'s page or add one. Not "offline", not "bring the
  computer back online".

**e) `ceoStatus`.** When `home.state` is `removed` or `none`, keep `state: 'offline'` for compatibility
(`NewDiscoveryDialog` relies on it). The web must not render the word Offline for it (8).

### 8. Web

**a) New `CeoHomeNotice`** (in `components/ceo/CeoChatExtras.tsx`) for `home.state === 'removed'`:

- **Main text:** "<removedName ?? 'The computer'> was removed, so <Ada> has no computer to work on."
- **Next step when `choices > 0`:** "Choose a computer" link to `/org/ceo?tab=workstations`. Only the Owner can move, so
  for an Admin the text says the Owner chooses.
- **Next step when `choices === 0`:** "Add a computer" link to `/settings/computers`.
- **With waiting messages:** "Your waiting messages are sent once <Ada> has a computer."

**b) Chat (`components/ChatPanel.tsx`).**
- Render `CeoHomeNotice` in place of `FullPowerLine` when removed.
- `QueuedBanner`: when removed, no "answers when X is back". Only the notice, plus the stale Send / Drop cards, which
  stay.
- `lib/chatErrorText.ts`: text for `ceo_computer_removed`.

**c) CEO page.**
- `OverviewTab`: badge label "No computer" (not "Offline") when `home.state` is `removed` or `none`. Show the
  `CeoHomeNotice` instead of `ceo-offline-reason` for removed.
- `WorkstationsTab` "Home computer" panel: "<name> (removed)" with no Online/Offline badge, plus the notice.

**d) `ws/invalidate.ts`.** Add `['agent-homes']`, `['move-targets']` and `['ceo']` to the `workstation` kind, and
`['agent-homes']` and `['ceo']` to the `agent` kind (F6).

Wording rules: plain words, "computer", never "offline" for a removed computer, CEO name from `useCeoName`. Server
texts use `ceoName()`. Keep `apps/server/test/plain-words-notices.test.ts` green.

### 9. Repair at start (R4): `apps/server/src/data-migrations/ceo-home-repair.ts`

Name `CEO_HOME_REPAIR_MIGRATION = 'ceo-home-repair-2026-12'`, every boot, advisory lock (pick a new LOCK_ID; grep the
existing ones), modelled on `org-inboxes.ts`. Add it at the end of `DATA_MIGRATIONS` and export it from `index.ts`.

1. Select CEO agents (`ceo_settings.agent_id`, `status <> 'retired'`) whose `workstation_id` is a non-active
   workstation, not a simulation org and not a simulated computer.
2. For each, in one `withAppendTx`, pick the new home:
   - **R1 equivalent:** the earliest Owner computer that is active, serves the org and was paired after the old home's
     `unlinked_at`. That is the computer a fixed pairing would have bound.
   - **Otherwise R2:** exactly one candidate (via `ceoHomeLostEvents` with `agentIds`), else no home with
     `reason: 'computer_removed'`.
   - Actor `SYSTEM_ACTOR`.
3. The projection (5) retargets the queued turns in the same transaction. Runners connect only after boot, and their
   hello runs `onReconnect`, which drains in order. Nothing is resent.
4. Log one line only when something was repaired. A second run selects nothing and appends nothing (the CEO now points
   at an active computer, or at NULL).

### 10. R5

No server change needed (F6). Web fix 8d. Server test 9 of the plan below pins the data.

## R6: places that read the CEO's `workstation_id`

| File / function | What it does with an unlinked home | Fix here? |
|---|---|---|
| `ceo/provision.ts` `ceoBindEvents` | Skipped the CEO (root cause 1) | Yes (1a) |
| `commands/workstations.ts` `unlinkWorkstationIn` | Left the CEO there (root cause 2) | Yes (3) |
| `commands/workstation-retire.ts` CEO no-home | Clears the home without saying why or trying the one other computer | Yes (4) |
| `chat/relay.ts` `onReconnect` / `drainThread` / `sendCeo` | Turns wait for the removed computer; newer ones queue behind (root cause 3) | Yes (6) |
| `chat/relay.ts` running turn on the removed computer (`workstationLost` / `reconcileCeoTurns`) | Stays `running` for ever; chat answers "busy" | Yes (6f) |
| `ceo/chat-state.ts` `ceoChatState` | `workstation.online=false`, so the web says offline | Yes (7a, 7b) |
| `queries/ceo.ts` `fullPowerOf` | `unknown`, so the web says "is offline" | Yes (7c) |
| `queries/ceo.ts` `ceoStatus` | `state 'offline'`, badge "Offline", reason "has no computer yet" | Yes (7d, 7e, 8c) |
| `ceo/state.ts` `ceoReachable` | Not reachable (correct); wrong reason text | Yes, text and code (7d) |
| `ceo/pass.ts` `offlineNotice` (wake path) | Urgent notice titled "is offline" | Yes (7d) |
| `ceo/pass.ts` wake shifts (`reach.workstationId`) | Guarded by `ceoReachable`: wakes wait, no shift is sent to the removed computer | No change needed |
| `ceo/order-turns.ts` `startOrderTurn` | Only checks `workstation_id` is set; queues and then fails at `buildChatStart` ("offline") | No: called only from a CEO shift (`actions3.ts` order action), which runs only when reachable. Noted |
| `ceo/actions3.ts` order-turn precheck | Says "<name> is offline" for a computer that is not online | No (same reason). Could say "removed" in a follow-up |
| `chat/ceo-turns.ts` `buildChatStart` | Refuses `status <> 'active'` as offline | Unreachable after 6b (drain waits for an active, online home). No change |
| `ceo/gateway.ts` `restart` RPC | Uses `shift.workstation_id` of the running turn, not the home | No; unaffected |
| `ceo/restart.ts` `announceRestart` | Keyed by the reconnecting workstation; a removed one never reconnects, so its `ceo_flags` row stays | No: harmless leftover row. Optional cleanup in a follow-up |
| `ceo/chat-state.ts` `setThreadModel` | `runtimeReports` of the unlinked home (stale list) | No: only offers models; the start uses the current home |
| `ceo/home.ts` `moveCeo` | Works from an unlinked home; turns did not follow (root cause 3) | Yes, through 5 and 6e |
| `ceo/provision.ts` `ceoOwnerChangeEvents` | Rebinds through `ownerWorkstation` (active only); drops the old Owner's queued turns | Keep; add `fromWorkstationId` |
| `delivery/setup.ts` `getSetupState` (setup page) | Does not read the CEO's home: it reads deploy places, which already handle a removed computer (`computer-removed.ts`) | No change needed |
| `queries/move-targets.ts` `agentHomes` | Excludes built-ins; unrelated to the CEO | No |
| `ceo/compensation.ts:237`, `ceo/actions2.ts:722` | Read a workstation name or a role's home for text only | No |

## Risks

- **Double start.** Three triggers (`onReconnect`, `notify`, `releaseCeoQueue`) can race on one thread. The in-memory
  `draining` guard covers one process. Runner sockets live in one process, and `startCeoTurn` is only useful where the
  socket is, so a cross-process race only sends to a missing socket (`runners.send` returns false and the turn fails as
  today).
- **Model resolution with no reports (6g).** `resolveTurnModel` with `reports=[]` must still return the default. A
  message-level pick is not checked against a computer that does not exist. The builder must test both.
- **Projector on `AgentRehomed`.** The rebuild replays it after `CeoEnabled` and the turns it touches. Check
  `projections:rebuild` keeps `ceo_turns` as a projected table (it does today, `rebuild.ts`).
- **Simulation.** All new paths exclude simulation orgs and simulated computers. Keep a test.
- **Retire path change (4)** alters which event the CEO gets on `needs_rehome`. Update the expectation in
  `test/workstation-retire.test.ts` only where it asserted the exact no-home payload. That is a real behaviour change
  the card asks for, not a weakened test.
- **Text tests.** `plain-words-notices.test.ts` and web snapshot or text tests for `fullPowerText` may need the new
  wording for the removed case only.

## Acceptance criteria mapped to the design

| AC | Design | Test (server unless noted) |
|---|---|---|
| Owner's case: home is B in the pairing append; the message sent while A was unlinked is answered on B | 1a, 3, 5, 6c, 6e, 6g | New `test/ceo-home-removed.test.ts`: pair A, Unpair (or `leave`) A, send (queued, `chat.queued.removed`), pair B, assert the `AgentRehomed` seq is in the same append (`events` with the same `tx` / seq range as `WorkstationPaired`), connect B, `chat.start` for the message, reply arrives, no second `ThreadMessagePosted` from the user |
| Offline but linked home does not move on pairing; chat still says offline | 1a (active check) | Same file: A offline, pair B, home stays A, `fullPower.state === 'unknown'`, `home.state === 'offline'` |
| CEO with no home gets the new computer | 1a (unchanged path) | Existing tests plus one case in the new file |
| Unlink with exactly one other serving computer moves the CEO in the same append | 1b, 3 | New file |
| Unlink with two or none: no home; chat and page say removed and offer choose or add; never offline | 1b, 7, 8 | Server: `home.state='removed'`, `choices` 2 or 0, `fullPower.state='unbound'`. Web: new `CeoHomeNotice` tests in ChatPanel, OverviewTab and WorkstationsTab, asserting the text, the link, and `queryByText(/offline/i)` null |
| After any home change the queued turns go to the new home and start in order, no resend, author kept | 5, 6 | `moveCeo` with 1 and with 2 waiting (order: the second starts only after the first reply), retire, unlink-with-one; author check via `startCeoTurn` (`decideQueued` keeps the author too) |
| Newer messages not stuck behind turns for the removed computer | 5, 6b, 6c | After the move, a new message starts once the queue drains (or at once when the queue is empty) |
| 72-hour limit still applies | 6b keeps `STALE_QUEUE_MS` | Move with a turn aged 4 days: not started, `state.queued[0].stale`, Send works |
| Repair at start; second run appends nothing | 9 | `test/ceo-home-repair.test.ts`: build a stranded CEO (unlink with the old code path simulated by SQL `UPDATE agents` + `WorkstationUnlinked`), run `migrateCeoHomeRepair` twice, count events |
| Simulation orgs unchanged | 1a, 1b, 4, 9 exclusions | Simulation org: pair the simulated computer, unlink it, CEO keeps the old id (as before), repair skips it |
| Computers page shows "Move all agents from this computer" right after the new pairing | F6, 8d | Server: `/api/agents/workstations` lists the unlinked A with `agentCount` 1 after pairing B, and `/api/workstations/A/move-targets` offers B. Web: `invalidate.test.ts` asserts `agent-homes` for `workstation-*` and `agent-*` events |
| R6 list in the handoff | Table above | — |
| Suites stay green | — | Full server and web suites; E2E (tester) |

**Owner change (AC 6, change of owner).** Test that a home change by `ceoOwnerChangeEvents` leaves no queued turn
waiting for the old computer (the old Owner's turns are dropped, as today) and that the new Owner's first message is
not blocked.

**E2E (tester, new spec).** The Owner's case is feasible with `e2e/support/runner.ts`: `pairRunner` twice with two
homes, `startRunner`, `stopRunnerAndWait`, and Unpair through the API. The mock runner cannot `leave` (unsigned,
refused by design, `workstation-leave.spec.ts`), so the spec unpairs instead. It provisions the CEO as
`ceo-chat.spec.ts` does. No existing spec needs to change.
