# A24. Make "waiting on a workstation for your approval" visible everywhere in the web app

## Question

A request the runner holds until a local yes (a held item: `devops.task`, `env.ensure`, `deploy.exec`, `recipe.write`,
...) only appears on `/workstations/:id/approvals`. On 2026-12-01/02 several holds waited for hours with no sign of them
on the web. How should a hold appear on the Desk, in the nav badges, on the card page, as a push and in the daily report,
while the decision stays on the workstation or with a passkey?

## Findings

### What exists today

| Piece | Where | State |
| --- | --- | --- |
| Held report from the runner | `apps/runner/src/policy/approvals.ts` `publish()` -> `approvals.held` | Sends the **full list** on every change and after each welcome. Each item has `id` (10 hex, stored on disk in the held store, so the same across reports and runner restarts), `kind`, `summary`, `createdAt`, `expiresAt` (24 h), `commandHash`, `commandId` (server command id = `runner_commands.id`) or `shiftId` (only for `shift.start` replays: devops tasks, CEO turns), `command` (`<cli> approve <id>`), and `passkey` (only for a passkey kind when the runner trusts at least one passkey). **No runner change is needed for the report.** |
| Server memory | `runner-gateway/held-items.ts` (`recordHeldItems`, WeakMap per connection) and `conn.heldItems` (`registry.ts`) | Two copies of the same list, memory only. Empty after a disconnect, a server restart and a fresh `hello` until the next report. |
| Desk notices for holds | `handlers.ts` `syncLocalSteps()` -> `commands/workstation-notices.ts` `syncLocalStepNotices()` | **Already makes a Desk item for each held item that has a `command`** (key `local_step:<ws>:held:<id>`, subkind `workstation_local_step`). Since 2026-11-22. |
| Approvals page | `commands/passkeys.ts` `workstationApprovals`, `relayPasskeyApproval`; web `pages/WorkstationApprovals.tsx` `HeldPanel` | Lists the live items; **Approve with passkey** for `PASSKEY_APPROVABLE_KINDS` (`deploy.commit_redeploy`, `recipe.write`, `test.recipe_egress`) when the runner sent a challenge; otherwise the local command. Offline: "This workstation is offline". |
| Deny from the web | none | Only the local `guildwise-runner deny <id>` (shown in the Dismiss dialog of the notice, gate-fixes-5). The server cannot relay a deny today. |
| Nav counts | `components/shell/AppShell.tsx` builds `NavCounts` from `useDesk().counts` and the release badge | Nothing for workstations. |
| Card page | `queries/cards.ts` `blockers` (only `card_blockers`), `pages/CardDetail.tsx` | Shows nothing for a hold. `affectedCardIds` of a notice is not read by the card page. |
| Push | `push/notifier.ts` `onDeskItem` on `DeskItemCreated`; categories in `packages/shared/src/api/push.ts` (`PUSH_CATEGORIES`, `PUSH_CATEGORY_INFO`, defaults read by `push/prefs.ts`, settings page iterates the list) | `workstation_local_step` is a non-blocking alert, not in `RUNNER_SUBKINDS`: **no push**. |
| Daily report | `ceo/digest.ts` `buildFloorDigest` -> `FloorDigestSchema` and `renderFloorReportFallback` (`packages/shared/src/reporter/index.ts`), web `components/BaNote.tsx` | Per organization. Has "DevOps requests that are open" (with workstation name); nothing for holds. |
| Interest "held items" | `commands/interest-runs.ts` `heldItems` | Unrelated (digest items held for the next delivery). Not a second hold source. |

### Why the owner saw nothing although notices exist

1. The notice is an **alert, not pinned**: it lands in "Heads-up" and the **Notices** filter, below everything else.
2. **No push** for it (no category), and nothing in the nav except the generic Desk count.
3. It is raised **once per organization** that uses the workstation (`agentOrgs`/serving orgs) and the Desk only lists the
   active organization: the owner looking at another organization's Desk does not see it, and every organization's
   Owner/Admins see a copy (DESK_VISIBLE lets org managers see addressed org-level items).
4. `reconcile()` **closes and re-creates** the item (new desk id) whenever the summary changes (a `requestKey` update, a
   note appended): links and pushes keyed on the desk id break, and there is no "update" event for desk items.
5. Nothing on the card page or the Workstations page; nothing in the daily report.
6. While the workstation is offline the approvals page shows nothing; the server has no record that something waits.

### Facts the design relies on

- Hold ids are stable (`newHeldId()` once, stored by the runner's held store; a repeat of the same command or request
  updates the record under the same id).
- Card of a hold: `shiftId` -> `shifts` -> `cardOfShift()` (handlers.ts:224); for a DevOps shift also
  `devops_requests WHERE shift_id = $1` (request id and its `card_id`). `commandId` -> `runner_commands.id` (payload has
  `projectId`, sometimes `cardId`/`runId`). `env.ensure` has a project, no card.
- Server -> runner commands go through `runner_commands` + `enqueueRunnerCommand` + `deliverPending` (existing transport).
  The runner's gate (`gateCommand`) runs any command not in `ALWAYS_HELD`, so a new `approval.deny` is not itself held.
- Runner features are announced in `hello.capabilities` (pattern: `SHIFT_LIMIT_REPORT_CAPABILITY`).
- Desk events invalidate `['desk']`, `['card']`, `['board']` in the web (`ws/invalidate.ts`); the Workstations list polls
  every 5 s; the approvals query polls every 5 s. "Within one poll" is met if every hold change emits a desk event.
- `DeskItemCreated` with `blocking: false` and no `cardId` never creates `card_blockers` (projections/desk.ts), so a hold
  item does not block a card.
- Push dedupe (`push_deliveries`, per user/category/subject) is built in.

## Options

### A. Keep the per-org notices and add badges, push and a card line on top

Small, but keeps every defect above: one item per organization (more than one per hold id, visible to org admins), a new
desk id on every update, Dismiss that only hides, no persisted record (offline = nothing). Fails AC 3, 7 and the
"visible only to the owner" constraint.

### B. A persisted hold record plus one Desk item per hold (recommended)

A server table `workstation_holds` mirrors the runner's report (one row per workstation + hold id while it is open). The
Desk item is a stable shell created once per row; everything that changes (summary, online state, deny status, card) is
read from the row when the Desk, the card and the counts are queried. Counts, card line and daily report read the table.
Deny is relayed as a new runner command that can only refuse. Satisfies every AC; cost: one migration, one new module,
one runner command.

### C. Add a `DeskItemUpdated` event and keep the Desk item as the only record

Avoids a table, but the counts/card/report would query `desk_items.data`, offline handling and deny state would live in
event payloads, and every summary change becomes an event (projection change, replay surface). More moving parts than B
for no gain.

## Recommendation

Option B. The decision stays local: the only new server -> runner action is **deny**; Approve is the existing passkey
relay; no Desk action, push action or CEO action can approve.

## Design

### 1. Data model (apps/server)

New migration `apps/server/migrations/3028_workstation_holds.sql` (next free number at build time). Operational table
(like `runner_commands`), not a projection: desk items themselves stay event-sourced.

```sql
CREATE TABLE workstation_holds (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  workstation_id    uuid NOT NULL REFERENCES workstations(id),
  user_id           uuid NOT NULL REFERENCES users(id),     -- the workstation owner (addressee)
  org_id            uuid,                                    -- where the Desk item lives (see 2.3)
  hold_id           text NOT NULL,                           -- the runner's id (`approve <id>`)
  kind              text NOT NULL,
  summary           text NOT NULL,
  command_hash      text NOT NULL,
  command_id        text,
  shift_id          uuid,
  card_id           uuid REFERENCES cards(id),
  devops_request_id uuid,
  project_id        uuid,
  approve_command   text,                                    -- `<cli> approve <id>` (already grammar-checked)
  held_at           timestamptz NOT NULL,                    -- the runner's createdAt (age)
  expires_at        timestamptz NOT NULL,
  first_seen_at     timestamptz NOT NULL,
  last_seen_at      timestamptz NOT NULL,
  desk_item_id      uuid,
  deny_requested_at timestamptz,
  deny_command_id   uuid,                                    -- runner_commands row of the relayed deny
  closed_at         timestamptz,
  close_reason      text CHECK (close_reason IN ('gone','denied_from_desk','expired','workstation_removed'))
);
CREATE UNIQUE INDEX workstation_holds_open ON workstation_holds (workstation_id, hold_id) WHERE closed_at IS NULL;
CREATE INDEX workstation_holds_user_open ON workstation_holds (user_id) WHERE closed_at IS NULL;
CREATE INDEX workstation_holds_card_open ON workstation_holds (card_id) WHERE closed_at IS NULL;
CREATE INDEX workstation_holds_org_open ON workstation_holds (org_id, held_at) WHERE closed_at IS NULL;
```

`packages/shared`:
- `DESK_SUBKIND.workstationHold = 'workstation_hold'` (`packages/shared/src/testing/index.ts`, next to
  `workstationLocalStep`); add it to `ROUTING_EXEMPT_SUBKINDS` (`reporter/index.ts`) so the CEO never holds it for triage.
  Keep it distinct from GWP-29's parked-DevOps subkind.
- `WorkstationHoldDtoSchema` (new, e.g. `api/workstation-holds.ts`):
  `{ id (row id), holdId, workstationId, workstationName, kind, summary, heldAt, expiresAt, online, open,
  closeReason|null, card: {id, ref, title}|null, devopsRequestId|null, approveCommand|null, denyCommand|null,
  passkeyKind (isPasskeyKind(kind)), canRelayDeny, denyRequestedAt|null, denyError|null }`.
- `DeskItemDtoSchema.hold: WorkstationHoldDtoSchema.nullable().optional()`; `data.holdRowId`, `data.holdId` (optional strings).
- `DeskListResponse.counts.workstationHolds?: number` (open holds across the user's own active workstations).
- `WorkstationDtoSchema.heldCount?: number` (default 0).
- Card detail: `waitingOnWorkstations?: Array<{ workstationId, workstationName, count, online, deskItemId|null, mine }>`.
- `FloorDigestSchema.localHolds: z.array({ workstation, kind, card: string|null, heldAt, ageMinutes }).default([])`.
- `PUSH_CATEGORIES` + `'workstation_approvals'`; `PUSH_CATEGORY_INFO.workstation_approvals = { label: 'Workstation
  approvals', description: 'Something waits on one of your workstations for your approval (on that computer or with a
  passkey).', defaultOn: true }`. `push/prefs.ts` already fills missing categories from the defaults.
- Runner protocol: `'approval.deny'` in `RunnerCommandNameSchema`; `CommandPayloadSchemas['approval.deny'] =
  z.object({ itemId: z.string().min(1).max(64) })`; `HELD_DENY_CAPABILITY = 'approvals.deny'`.

### 2. Server

#### 2.1 New module `apps/server/src/commands/workstation-holds.ts`

```ts
export async function syncWorkstationHolds(ctx, ws: { id; userId }, items: HeldItem[]): Promise<void>
export async function closeWorkstationHolds(ctx, tx, workstationId, reason): Promise<void>   // retire/unlink
export async function expireWorkstationHolds(ctx): Promise<void>                            // reaper
export async function relayHeldDeny(ctx, user, workstationId, holdId): Promise<{ relayed: true; commandId }>
export async function holdDtosFor(db, runners, rowIds): Promise<Map<string, WorkstationHoldDto>>
export async function openHoldCount(db, userId): Promise<number>
```

`syncWorkstationHolds` (one `withAppendTx`, first statement
`SELECT pg_advisory_xact_lock(hashtextextended('workstation_holds:' || $1, 0))`):
1. `SELECT ... FROM workstation_holds WHERE workstation_id=$1 AND closed_at IS NULL`.
2. Reported item with an open row -> `UPDATE` summary, kind, command_hash, command_id, shift_id, approve_command,
   expires_at, last_seen_at (and card/request/project when shift_id or command_id changed). **No desk event**: the Desk
   shows the row's live values.
3. Reported item without a row -> resolve the subject (2.2), choose the org (2.3), `INSERT` the row, append
   `DeskItemCreated`: `kind 'alert'`, `subkind 'workstation_hold'`, `pinned: true` (urgent, "Needs you first"),
   `blocking: false`, **no `cardId`/`projectId`** (so no blocker and no project-member visibility),
   `affectedCardIds: [card]` when known, `addresseeUserId: ws.userId`, `askedBy: system`,
   `subjectKey: 'workstation_hold:<rowId>'`, `title: 'Waiting for your approval on <ws>: <kind label>'` (max 200),
   `body: summary` (the runner's text, as text), `data: { key: 'hold:<ws>:<holdId>', workstationId, workstationName,
   holdRowId, holdId }`. Store `desk_item_id` on the row.
4. Open row not in the report -> `closed_at = now`, `close_reason = deny_requested_at ? 'denied_from_desk' : 'gone'`;
   append `DeskItemResolved` (`resolution: 'acknowledged'`, `by: system`, note "Refused from the Desk on <ws>." or
   "No longer waiting on <ws>: it was approved, refused or withdrawn there.").

Ordering: `approvalsHeld` is fire-and-forget and runner messages are not handled one at a time, so two reports could
be processed out of order and re-open a hold just closed. Chain per connection:
`conn.heldSync = (conn.heldSync ?? Promise.resolve()).then(() => syncWorkstationHolds(...)).catch(log)` (new optional
field on `RunnerConn`). Lock + chain together guarantee one open row per hold id.

**Offline:** nothing happens on disconnect. Rows and Desk items stay open; the DTO computes `online` from
`runners.isOnline(workstationId)` and the Desk/card show "workstation offline". On reconnect `hello` sends no list
(it only resets `conn.heldItems`); the first `approvals.held` reconciles: still held -> same row and Desk item; gone ->
closed. A server restart behaves the same.

#### 2.2 Subject resolution (`holdSubject`)

1. `shiftId` -> `SELECT card_id, desk_item_id, kind FROM shifts` -> `cardOfShift` (move it out of handlers.ts into a
   small shared helper, or export it); if the shift is a DevOps shift, `devops_requests WHERE shift_id=$1` -> request id,
   its `card_id`, `org_id`.
2. else `commandId` (uuid-shaped) -> `runner_commands WHERE id=$1 AND workstation_id=$2` -> `payload.cardId`,
   `payload.projectId`.
3. else nothing. The Desk then shows "for <kind>" without a link.

#### 2.3 Which organization

Exactly one Desk item per hold: org of the card -> of the DevOps request -> of the project -> else the first of the
workstation's serving/agent orgs (`agentOrgs`, then `workstation_org_serving`) ordered by id. Because the Desk filters
by the active organization, extend `listDesk`'s scope (queries/desk.ts) with
`OR (d.subkind = 'workstation_hold' AND d.addressee_user_id = $1)` so the owner sees every hold on every organization's
Desk, and tighten `DESK_VISIBLE` with `AND (d.subkind IS DISTINCT FROM 'workstation_hold' OR d.addressee_user_id = $1)`
so org Owners/Admins do not (owner-only constraint). Apply the same rule in `getDeskDto` and in the desk counts.

#### 2.4 Wiring in the gateway (`runner-gateway/handlers.ts`)

- `approvalsHeld`: keep `conn.heldItems`/`recordHeldItems` as they are (approvals page); add the chained
  `syncWorkstationHolds(ctx, { id, userId }, msg.items)`.
- `syncLocalSteps`: **drop the `heldItems` part** (local steps only). Existing `held:` notices are then closed by the
  next report through `reconcile()` (they are no longer wanted): no data migration. Keep `heldDenyCommand()` and reuse it
  for `denyCommand` in the hold DTO.
- `hello`: `conn.relaysHeldDeny = (msg.capabilities ?? []).includes(HELD_DENY_CAPABILITY)`.

#### 2.5 Deny relay

Route `POST /api/workstations/:id/approvals/:itemId/deny` (next to the passkey relay route) -> `relayHeldDeny`:
`ownWorkstation`; workstation online else 409 `workstation_offline`; item in the live list else 404
`held_item_not_found`; `conn.relaysHeldDeny` else 409 `deny_not_supported` ("This runner is too old to refuse from the
web. On <ws> run: <deny command>"); `enqueueRunnerCommand(pool, ws, 'approval.deny', { itemId }, now + 5 min)`;
`UPDATE workstation_holds SET deny_requested_at, deny_command_id`; `deliverPending`; append a desk event is not needed
(the runner's next report closes the item). Command result: extend `applyPasskeyCommandResult` (or a sibling in
workstation-holds.ts) so `approval.deny` completes/fails its `runner_commands` row; on failure clear
`deny_requested_at` so the item shows the error (`denyError` from `last_error`) and Deny again.

**No approve route is added.** Generic Desk endpoints must not touch a hold: in `commands/desk.ts` refuse
answer/resolve/dismiss for `workstation_hold` with 409 `decided_on_workstation` ("This request is decided on <ws>:
refuse it here, approve it with a passkey, or open the approvals page."). `push/desk-actions.ts` `pushActionsFor` returns
`[]` for this subkind (no one-tap Approve link).

#### 2.6 Closing paths besides the report

- `Reaper` (dispatcher/reaper.ts), in the hourly block: `expireWorkstationHolds` closes rows with `expires_at <= now`
  (`expired`) and resolves their Desk items (covers a runner that never comes back).
- `retireWorkstation` and `unlinkWorkstationIn`: `closeWorkstationHolds(..., 'workstation_removed')` in their transaction.

#### 2.7 Read side

- `queries/desk.ts`: after building DTOs, batch `holdDtosFor` for items with subkind `workstation_hold` and set
  `item.hold`. `counts.workstationHolds = openHoldCount(db, userId)` (rows open, `expires_at > now`, workstation active
  and owned by the user).
- `queries/misc.ts` `workstationDtos`: one grouped query, `heldCount` per workstation (owner only; 0 for admin views).
- `queries/cards.ts`: `waitingOnWorkstations` from open rows with `card_id = card.id`, grouped by workstation;
  `deskItemId` and `mine` only when the viewer owns that workstation.
- `passkeys.ts` `workstationApprovals`: unchanged (the page keeps working as it is).

#### 2.8 Push (`push/notifier.ts` `onDeskItem`)

Before the `RUNNER_SUBKINDS` branch:

```ts
if (sub === DESK_SUBKIND.workstationHold) {
  const holdRowId = (d.data as { holdRowId?: string } | null)?.holdRowId ?? d.id;
  await notifyUsers(ctx, d.addressee_user_id ? [d.addressee_user_id] : [], {
    ...base, category: 'workstation_approvals', subject: `workstation_hold:${holdRowId}`,
    state: 'open', priority: 'normal',
  });
  return;
}
```

The Desk item is created once per hold, so the push fires once; updates emit no `DeskItemCreated`; the preference gate,
quiet hours and dedupe are the existing ones. The URL is the Desk item.

#### 2.9 Daily report

`ceo/digest.ts` `buildFloorDigest`: `localHolds` = open rows with `org_id = orgId`, `held_at < now - 1h`,
`expires_at > now`, joined with `workstations.name` and `cards.ref`, ordered by `held_at`, limit 20. Render in
`renderFloorReportFallback` as `## Waiting for approval on a workstation (over 1 hour)` with
`<kind> for <card|-> on <workstation>, waiting <age>` (only when non-empty, like the high-risk section), and the same
section in `components/BaNote.tsx`. The CEO report reuses the digest facts, so it appears there too.

### 3. Runner (apps/runner)

The report already carries id, kind, card/request reference (shiftId/commandId), created time, and drops decided or
withdrawn items. Only Deny needs runner code:
- `runner.ts` command switch (next to `approval.passkey`):
  `else if (command === 'approval.deny') { const r = await this.approvals.onRemoteDeny(CommandPayloadSchemas['approval.deny'].parse(payload).itemId); done(r.ok, r, r.ok ? undefined : r.reason); }`
- `policy/approvals.ts` `onRemoteDeny(itemId)`: record must exist, same pairing, `state === 'held'`, else
  `{ ok: false, reason: 'no such held item' }`; then `held.put({ ...r, state: 'denied', decidedAt, decidedBy: 'web' })`,
  log `held <kind> <id> refused from the web`, `await this.tick()` (which refuses, removes and publishes). It never sets
  `approved`.
- `policy/held.ts`: `decidedBy: z.enum(['local', 'passkey', 'web'])`.
- Announce `HELD_DENY_CAPABILITY` in `hello.capabilities`; bump `RUNNER_VERSION` (`apps/runner/src/version.ts`) to 1.10.2.

### 4. Web (apps/web)

- New `components/WorkstationHoldDeskItem.tsx`, rendered by `pages/Desk.tsx` for `subkind === 'workstation_hold'`
  (branch before the generic `ResolveButtons`; no Dismiss, no "Ask DevOps" for this subkind):
  - kind badge, the summary (as text), "for <card ref link /cards/:ref>" or "DevOps request" link, workstation name
    linking to `/workstations?open=<id>`, "waiting <ageLabel(heldAt)>";
  - "Workstation offline: it still waits there and shows here until the workstation reports again." when `!hold.online`;
  - `LocalCommand` with `hold.approveCommand` (kind `held`, `heldId`);
  - **Deny** (always shown): when `canRelayDeny` -> confirm dialog -> `useDenyHeldItem(wsId)` (POST deny), status
    "Refusal sent to <ws>…" while `denyRequestedAt`, error text from `denyError`; when not relayable (offline or old
    runner) the button opens the dialog with the local deny command (`LocalCommand` with `hold.denyCommand`), same as the
    current Dismiss dialog does;
  - **Approve with passkey** only when `hold.passkeyKind && hold.online` and the live approvals query
    (`useWorkstationApprovals(wsId)`) lists the item with `passkeyApprovable` (the runner only sends a challenge when it
    trusts a passkey, which is "the user has a passkey for that workstation");
  - **Open approvals page** (`/workstations/:id/approvals`) always.
- Extract the WebAuthn flow of `HeldPanel.approve` into `usePasskeyHeldApproval(workstationId)` (e.g. in
  `api/queries/passkeys.ts` or `lib/`), used by the approvals page and the Desk item. No behaviour change on the page.
  GWP-31 (A12.5) extends the same hook and `PASSKEY_APPROVABLE_KINDS`; the Desk picks new kinds up automatically.
- `api/queries/passkeys.ts`: `useDenyHeldItem(wsId)`; on success invalidate `['desk']`, `['card']`, `['workstations']`
  and the approvals query.
- `pages/Desk.tsx`: the **Approvals** filter also matches `subkind === 'workstation_hold'`.
- `components/shell/Sidebar.tsx`: `NavCounts.workstationHolds?: number`; a `CountPill` on `entry.id === 'workstations'`
  (title "N waiting for your approval"); `AppShell.tsx` passes `desk.data?.counts.workstationHolds ?? 0`. Hidden at 0
  (CountPill already returns null).
- `pages/Workstations.tsx`: next to the **Approvals** button, a `Badge` "N waiting" linking to
  `/workstations/:id/approvals` when `w.heldCount > 0` (not on admin views).
- `pages/CardDetail.tsx`: a `Callout tone="warning"` per entry of `waitingOnWorkstations`: "Waiting for approval on
  <ws>" (+ "(offline)"), links "Open approvals page" and "Desk item" when `mine`; otherwise "Its owner decides there".
- `components/BaNote.tsx`: the new digest section.
- Notification settings: the new category appears by itself (iterates `PUSH_CATEGORIES`).
- `dismissText` stays for `workstation_local_step`; the held branch becomes unused but harmless.

### 5. Docs

- `apps/web/src/help/articles/desk.md`: a section "Waiting on a workstation" (where holds appear, Deny, Approve with a
  passkey, Open approvals page, offline mark, closes by itself) and the new label in the kind list.
- `apps/web/src/help/articles/workstations-and-installer.md` (#approvals, #passkeys): holds now also show on the Desk,
  the Workstations badge and the card; Deny from the Desk needs runner 1.10.2.
- A What's new entry `apps/web/src/whats-new/entries/<date>-workstation-holds-on-desk.md` (audience `all`, help
  `/help/desk#...`) and a line in `CHANGELOG.md`.

## Acceptance criteria -> design

| AC | Where |
| --- | --- |
| New hold: one Desk item, nav badge +1, row count, card line, within one poll | 2.1 step 3 (`DeskItemCreated` -> desk/card invalidation), 2.7 counts, 4 Sidebar/Workstations/CardDetail |
| Item shows kind, detail, card link, workstation link, age, local command | 2.7 `hold` DTO, 4 `WorkstationHoldDeskItem` |
| Same hold again / updated: one item | unique partial index + advisory lock + per-conn chain; update path writes the row only (2.1 step 2) |
| Deny from the Desk; everything clears | 2.5 + 3 `onRemoteDeny` -> next report -> 2.1 step 4 |
| Approve only for passkey kinds with a passkey, via the relay; otherwise Open approvals page | 4 (live `passkeyApprovable`, shared hook, existing `relayPasskeyApproval`) |
| Decided elsewhere / withdrawn closes | 2.1 step 4 (absent from report), 2.6 expiry |
| Offline: stays open, marked, not duplicated on reconnect | 2.1 Offline paragraph; DTO `online` |
| Exactly one push per new hold, none when off, none on update | 2.8 |
| Daily report lists > 1 h, not younger or closed | 2.9 |
| No way to approve on the server's authority | 2.5 (deny only, generic desk refusals, no push actions), 3 (`onRemoteDeny` never approves) |
| Unit tests | Test plan below |
| Docs and What's new | 5 |

## Test plan for the builder

Server (`apps/server/test/workstation-holds.test.ts`, own database as CLAUDE.md says):
- feed `approvals.held` through the handler: new item -> one row + one `workstation_hold` Desk item (addressee only,
  pinned, no blocker); same report again and a changed summary -> same row, same Desk item, no new `DeskItemCreated`;
  item removed -> row closed `gone`, Desk item resolved; deny requested then removed -> `denied_from_desk`;
- disconnect (registry remove) -> item stays open and the DTO says `online: false`; reconnect + same report -> same item;
- two reports fired back to back (not awaited) -> never two open rows/items;
- counts: `counts.workstationHolds` and `heldCount` per workstation, 0 when none, other users' holds not counted;
  an org Admin who is not the owner does not see the item;
- card detail `waitingOnWorkstations` present while open, gone after close; `deskItemId` only for the owner;
- push: sent once on create (fake push sender), not on update, not when `workstation_approvals` is off;
- digest: hold of 61 min listed, 59 min not, closed not, other org's not;
- deny route: offline 409, unknown item 404, old runner 409 with the deny command, ok -> `runner_commands` row of type
  `approval.deny` and no other type; generic `/desk/:id/answer|resolve|dismiss` on a hold item -> 409; reaper closes
  expired rows.
Runner (`apps/runner/test/`): `approval.deny` sets `denied`, refuses and drops the item from the next report; unknown
id or another pairing -> ok:false; never `approved`; hello announces the capability.
Shared: `FloorDigestSchema` parses an old digest without `localHolds`; renderer shows the section only when non-empty.
Web (vitest): the hold Desk item renders kind/card/workstation/age/command; Approve only with `passkeyApprovable`,
otherwise Open approvals page; Deny posts to the relay (and shows the local command when not relayable); Sidebar pill
and Workstations row count render and hide at 0; card waiting line links to `/workstations/:id/approvals`; notification
settings list "Workstation approvals". Extend `workstation-approvals.test.tsx` to prove the page is unchanged.

E2E/UAT (testers): the card's UAT steps; nothing here needs a browser for the unit tests.

## Risks

- **Out-of-order reports** would duplicate a hold: mitigated by the per-connection chain plus the advisory lock and the
  partial unique index (a duplicate insert fails instead of creating a second item).
- **Older runners** (no capability): Deny falls back to the local command; Approve and visibility work with any 1.10+ runner.
- **Desk scope change** (owner sees holds on every org's Desk; org admins no longer see the owner's holds): intended;
  covered by tests.
- **Overlap with GWP-31 / GWP-27 / GWP-28** (same group): they change the gate kinds and passkey route; this design
  derives Approve from `isPasskeyKind` + the live challenge and uses the kinds the runner reports, so it follows them.
  Whoever builds second rebases the shared passkey hook.
- **Existing `held:` local-step notices** close on the first report after deploy (by design); none are lost because the
  new hold items are created by the same report.
- Size: large (migration, new server module, runner command, five web surfaces). Already recorded on the card.
