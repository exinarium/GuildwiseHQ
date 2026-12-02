# A28. Snoozed Desk items leave the Desk until the snooze ends

## The question

Today **Snooze** only holds an item's reminder back. The item stays in the Desk list and in every count. The owner wants a snoozed
item to leave the Desk of the person who snoozed it until the time they chose, and then come back by itself. A **Snoozed (n)**
view lists the snoozed items and offers **Unsnooze**. An item that changes in a way that needs the person again comes back at
once. Snooze applies per person: everyone else keeps seeing the item.

## Findings (code as of `96748049`)

### Where the snooze lives

- `snoozeDeskItem` (`apps/server/src/commands/follow-up.ts:54`) checks `DESK_VISIBLE` and `canAnswerItem`, and refuses an item
  after `FOLLOW_UP_MAX_SNOOZES` snoozes. It then appends `DeskItemSnoozed {deskItemId, orgId, projectId?, until, by}`.
- The projector (`apps/server/src/projections/agent-ux.ts:68`) upserts `desk_follow_ups` **keyed by `desk_item_id` only**
  (`migrations/2530_agent_ux.sql:39`). The snooze is therefore **per item, not per person**: the latest snooze from anyone
  overwrites the previous one. The event already carries `by`, so per-person state can be rebuilt from history.
- The limit check counts every `DeskItemSnoozed` on the item's stream, from all users. Its doc comment in
  `packages/shared/src/agent-ux/follow-up.ts:30` says "A person may snooze one item at most this many times".
- `followUpSweep` (`follow-up.ts:134`) reads `desk_follow_ups.snoozed_until`. The pure `followUpAction` returns `null` while
  that time is in the future, so one person's snooze stops reminders for **all** recipients.
- The Desk DTO carries `followUp {nudgedAt, nudgeCount, snoozedUntil}` from a subquery in `SELECT` (`queries/desk.ts:32`).
  `ReminderBadges` shows "Snoozed until ...".

### Where the Desk is listed and counted

- `listDesk` (`queries/desk.ts:406`) is the only list. `GET /api/desk` (`routes/desk.ts:49`) is its only caller.
  `counts.open/blocking/urgent` are derived from the rows it returns.
- Every web count comes from `useDesk()` → `listDesk` counts: the sidebar pill (`Sidebar.tsx` `DeskPill`), the mobile tab
  badge (`MobileTabBar.tsx`), the app-icon badge (`AppShell.tsx:257` `setAppBadge`), the Desk header and chips, the palette
  and Releases. No separate "things need you" home query exists. That count is the shell's `counts.open`. If `listDesk`
  filters, all of these agree without any change on their side.
- The push badge `badgeCountFor` (`push/sender.ts:74`) is a separate `count(*)` over `DESK_VISIBLE`. It is used by
  `push/notifier.ts:89` and `routes/push.ts:108`.
- `DESK_VISIBLE` is also the **authorisation** fragment for `commands/desk.ts`, `commands/devops.ts`, `ceo/decisions.ts`,
  `follow-up.ts` and `weekly-briefing.ts`. It must **not** gain a snooze filter, or a snoozed item could no longer be answered,
  approved or acknowledged.
- `getDeskDto` and `loadDeskRow` fetch **one** item. They are used after every Desk action, for deep links and for command
  authorisation. They are not lists or counts.

### What can and cannot be snoozed today

- The server refuses no subkind. Size exceptions are protected only by the web (`Desk.tsx:499` hides `SnoozeSelect` for
  `SIZE_EXCEPTION_SUBKIND`, test `size-exception-desk.test.tsx:47`) and by the sweep (`FOLLOW_UP_SKIP_SUBKINDS`). A direct
  `POST /api/desk/:id/snooze` on a size exception succeeds today. Once a snooze hides items, a hidden size exception could lapse
  unseen, so requirement 6 needs a **server** refusal.
- The server also accepts a snooze on a closed item.

### Events that mean "this needs the person again"

| Event | Projector today | Meaning |
|---|---|---|
| `QuestionEscalated` | `projections/desk.ts:224` (sets `routed_to`) | the item was escalated (or re-routed) |
| `QuestionMadeBlocking` | `projections/question-flow.ts:11` (sets `blocking`, `pinned`, blocks the card) | a waiting question ran out of time and now blocks its card |
| `DeskItemRepeated` | `projections/desk.ts:215` (`repeat_count`) | the same question or notice was raised again: a new answer is asked for |
| `QuestionMerged` | `projections/desk.ts:267` (the survivor takes over the duplicate's cards, `blocking`, `pinned`) | another card now waits on the surviving item |
| `QuestionReopened` | `projections/ceo.ts:445` (status back to open, its cards blocked again) | an answered question was taken back and needs an answer again |

Commands append these events: `escalation.ts` (`escalateEvents`, `mergeEvents`), `question-flow.ts` (`QuestionMadeBlocking`,
`DeskItemRepeated`), `desk-coalesce.ts` (`DeskItemRepeated`) and the CEO reopen path. Every path goes through the projector.

## Options

### A. Where the per-person snooze is stored

1. **A new projection table `desk_snoozes (desk_item_id, user_id)`** with the until time. `desk_follow_ups` keeps only the
   reminder state (`last_nudge_at`, `nudge_count`). *Recommended.* It is clean and indexable, and a rebuild produces it from the
   existing `DeskItemSnoozed` events, because they already carry `by`.
2. Change the key of `desk_follow_ups` to `(desk_item_id, user_id)`. This mixes item-level reminder state with per-person
   snoozes, so the nudge upsert and the DTO join become awkward. Rejected.
3. A JSON map on `desk_follow_ups`. It cannot be indexed and is hard to filter in SQL. Rejected.

### B. Where the filter is applied

1. **Only in `listDesk` (the open list and its counts) and `badgeCountFor`**, through one shared SQL fragment.
   `DESK_VISIBLE`, `getDeskDto`, `loadDeskRow`, sweeps, the CEO and weekly briefing are left alone. *Recommended.*
2. Inside `DESK_VISIBLE`. This breaks answering and approving a snoozed item and CEO acknowledgement. Rejected.
3. Also in `getDeskDto`. The card's requirement 1 names it, but filtering it would make every action route 404 on a snoozed
   item. A `#desk-item-<id>` link would also get nothing. `getDeskDto` fetches one item and is not a list. It returns the
   person's own `snoozedUntil` instead, so the UI knows. Rejected, and the PR must say why.

### C. How a change ends the snooze

1. **In the projectors of the five events above**. A handler in `projections/agent-ux.ts` deletes every `desk_snoozes` row of the
   item. *Recommended.* It is one place, no command path can forget it, and no new event is needed for each wake. It is
   replay-safe because events replay in order: a snooze before the escalation is removed, a snooze after it stays. It does not
   touch `commands/question-flow.ts`, so it does not conflict with GWP-24.
2. Append a `DeskItemUnsnoozed` event in every command that escalates, re-raises, merges, reopens or blocks. That is five or
   more call sites in several files, and the next new path will forget it. Rejected.

The card says to clear the snooze "where those changes are written (e.g. the escalation and question-flow commands)". In this
event-sourced server the projector is where those changes are written. The PR lists the five events.

### D. Reminders (the sweep) with per-person snoozes

1. **Leave out recipients who have snoozed.** The sweep subtracts users with an active snooze from `recipientsOf`. If every
   recipient has snoozed, the item counts as snoozed (no `DeskItemNudged`, exactly as today). If some remain, only they are
   reminded. *Recommended.* It is per person and keeps today's behaviour for a lone owner. Once a snooze has ended the sweep
   behaves exactly as today (requirement 2).
2. Keep an item-level "reminders held until" next to the per-person hide. One manager's snooze would then still silence the
   owner, which contradicts "snooze is per person". Rejected.

## Recommendation and design

### Data model: migration `apps/server/migrations/3028_desk_snoozes.sql`

Use the next free number; check `ls apps/server/migrations | tail` at build time.

```sql
-- Per-person snooze of a desk item (projection of DeskItemSnoozed / DeskItemUnsnoozed; a later escalation, re-raise,
-- merge, reopen or block of the item deletes its rows). Replaces desk_follow_ups.snoozed_until.
CREATE TABLE IF NOT EXISTS desk_snoozes (
  desk_item_id uuid        NOT NULL,
  user_id      uuid        NOT NULL,
  org_id       uuid        NOT NULL,
  until        timestamptz NOT NULL,
  snoozed_at   timestamptz NOT NULL,
  PRIMARY KEY (desk_item_id, user_id)
);
CREATE INDEX IF NOT EXISTS desk_snoozes_user ON desk_snoozes (user_id, until);

-- Keep every snooze that is still running, for the person who set it (the latest DeskItemSnoozed of the item, which
-- is the one desk_follow_ups holds today).
INSERT INTO desk_snoozes (desk_item_id, user_id, org_id, until, snoozed_at)
SELECT f.desk_item_id, (last.payload->>'by')::uuid, f.org_id, f.snoozed_until, last.created_at
  FROM desk_follow_ups f
  JOIN LATERAL (SELECT e.payload, e.created_at FROM events e
                 WHERE e.stream_id = 'desk-' || f.desk_item_id::text AND e.type = 'DeskItemSnoozed'
                 ORDER BY e.seq DESC LIMIT 1) last ON true
 WHERE f.snoozed_until > now()
ON CONFLICT DO NOTHING;

-- The column is no longer read or written.
UPDATE desk_follow_ups SET snoozed_until = NULL WHERE snoozed_until IS NOT NULL;
```

- Keep the `desk_follow_ups.snoozed_until` column for now. Dropping it adds deploy risk for no gain. Stop reading and writing
  it.
- Add `'desk_snoozes'` to `PROJECTION_TABLES` (`projections/index.ts:373`).
- Put the backfill in this SQL migration. It fills a projection table from existing events, exactly what a rebuild produces,
  so it is not an event-level data fix for `data-migrations/`.

### Events: `packages/shared/src/events/agent-ux.ts`

- `DeskItemSnoozed`: unchanged. Its meaning narrows to "`by` hid this item from their Desk until `until`". Update the doc
  comment.
- New `DeskItemUnsnoozed`:
  `z.object({ deskItemId: Id, orgId: Id, projectId: Id.optional(), by: Id })` on stream `desk-<id>`. A user appends it with
  Unsnooze.

### Projector: `apps/server/src/projections/agent-ux.ts`

```ts
DeskItemSnoozed: async (tx, e) => {
  const p = (e.event as EventOf<'DeskItemSnoozed'>).payload;
  await exec(tx,
    `INSERT INTO desk_snoozes (desk_item_id, user_id, org_id, until, snoozed_at) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (desk_item_id, user_id) DO UPDATE SET until=EXCLUDED.until, snoozed_at=EXCLUDED.snoozed_at`,
    [p.deskItemId, p.by, p.orgId, p.until, e.createdAt]);
},
DeskItemUnsnoozed: async (tx, e) => {
  const p = (e.event as EventOf<'DeskItemUnsnoozed'>).payload;
  await exec(tx, 'DELETE FROM desk_snoozes WHERE desk_item_id=$1 AND user_id=$2', [p.deskItemId, p.by]);
},
// A change that needs the person again ends every snooze of the item (A28).
QuestionEscalated: (tx, e) => wakeSnoozes(tx, (e.event as EventOf<'QuestionEscalated'>).payload.deskItemId),
QuestionMadeBlocking: (tx, e) => wakeSnoozes(tx, (e.event as EventOf<'QuestionMadeBlocking'>).payload.deskItemId),
DeskItemRepeated: (tx, e) => wakeSnoozes(tx, (e.event as EventOf<'DeskItemRepeated'>).payload.deskItemId),
QuestionReopened: (tx, e) => wakeSnoozes(tx, (e.event as EventOf<'QuestionReopened'>).payload.deskItemId),
QuestionMerged: (tx, e) => wakeSnoozes(tx, (e.event as EventOf<'QuestionMerged'>).payload.intoDeskItemId),
```

`wakeSnoozes = (tx, id) => exec(tx, 'DELETE FROM desk_snoozes WHERE desk_item_id=$1', [id])`. `buildProjectors` appends handlers
to each event type's list (`projections/index.ts:176`), so these handlers run next to the existing desk and question-flow
handlers in the same transaction. Do not edit those handlers.

### Shared constants: `packages/shared/src/agent-ux/follow-up.ts`

```ts
/** Items that must stay in sight: a size exception lapses after 2 working days, so it is never snoozed (A28). */
export const SNOOZE_REFUSED_SUBKINDS = ['size_exception'] as const;
export const canSnoozeSubkind = (subkind: string | null | undefined): boolean =>
  !(SNOOZE_REFUSED_SUBKINDS as readonly string[]).includes(subkind ?? '');
```

Use `canSnoozeSubkind` on the server and in `Desk.tsx:499`, which replaces the inline `SIZE_EXCEPTION_SUBKIND` check. Behaviour
does not change.

### Commands: `apps/server/src/commands/follow-up.ts`

`snoozeDeskItem` keeps its visibility check, `canAnswerItem` and the limit, and adds:

- `if (item.status !== 'open') throw conflict('not_open', 'this item is closed')`.
- `if (!canSnoozeSubkind(item.subkind)) throw conflict('not_snoozable', 'this item cannot be snoozed: decide it')`. The
  refusal is now enforced by the server, as requirement 6 asks.
- Limit per person, as the constant's comment says:
  `... WHERE stream_id=$1 AND type='DeskItemSnoozed' AND payload->>'by' = $2`. The PR mentions this.

New `unsnoozeDeskItem(ctx, user, itemId): Promise<{ unsnoozed: boolean }>`:

- Runs in the same `withAppendTx`, uses the same `DESK_VISIBLE` select and the same `canAnswerItem` check (otherwise
  `notFound` / `forbidden`).
- `SELECT 1 FROM desk_snoozes WHERE desk_item_id=$1 AND user_id=$2 AND until > $3` with `ctx.clock.now()`. With no active
  snooze it returns `{ unsnoozed: false }` and appends nothing (idempotent, no error).
- Otherwise it appends `DeskItemUnsnoozed` with `userActor(user.id)` and `itemScope(item)`, and returns `{ unsnoozed: true }`.

`followUpSweep`: in the per-item transaction, replace the `f.snoozed_until` column with the per-person rule:

```ts
const snoozed = await rows<{ user_id: string; until: Date }>(tx,
  'SELECT user_id, until FROM desk_snoozes WHERE desk_item_id=$1 AND until > $2', [r.id, now]);
const everyone = routedTo === 'manager' ? await recipientsOf(tx, r) : [];
const awake = everyone.filter((u) => !snoozed.some((s) => s.user_id === u));
// every recipient snoozed it: held back exactly as an item snooze was before
const heldUntil = everyone.length > 0 && awake.length === 0
  ? new Date(Math.min(...snoozed.map((s) => new Date(s.until).getTime()))) : null;
const action = followUpAction({ ..., snoozedUntil: heldUntil, routedTo }, now, Number(r.days));
...
const recipients = action === 'nudge' ? awake : [];
```

Keep the `LEFT JOIN desk_follow_ups f` for `last_nudge_at`/`nudge_count`. `followUpAction` stays as it is (pure, already
tested). A requeue (an agent-owned item) ignores snoozes, which matches today in practice: an agent-owned item is not on
anyone's Desk, and escalating it wakes it anyway.

### Query: `apps/server/src/queries/desk.ts`

- Add a column to `SELECT`. `$1` is the user in every caller of `SELECT` (`listDesk`, `getDeskDto`, `loadDeskRow`):
  `(SELECT s.until FROM desk_snoozes s WHERE s.desk_item_id = d.id AND s.user_id = $1::uuid) AS my_snoozed_until`.
  Change the `follow_up` subquery to `json_build_object('nudgedAt', f.last_nudge_at, 'nudgeCount', f.nudge_count)
  ... WHERE f.nudge_count > 0`. `toDeskDto` builds
  `followUp = { nudgedAt, nudgeCount, snoozedUntil: iso(r.my_snoozed_until) }` when either is present. Clients already ignore
  a past `snoozedUntil` (`ReminderBadges` compares it with now). The DTO schema stays the same, but its meaning becomes "your
  snooze". Update the comment at `packages/shared/src/api/desk.ts:301`.
- Export one fragment, used by `listDesk` and `badgeCountFor`:

  ```ts
  /** The item is snoozed by the person `$1` until after `nowParam` (A28): hidden from that person's Desk list and counts
   *  only. Never part of DESK_VISIBLE: answering, approving, sweeps and the CEO still see it. */
  export const snoozedForUserSql = (nowParam: string) =>
    `EXISTS (SELECT 1 FROM desk_snoozes s WHERE s.desk_item_id = d.id AND s.user_id = $1 AND s.until > ${nowParam})`;
  ```

- `listDesk(db, userId, orgId, opts: { projectId?, status, snoozed?: boolean, now?: Date })`. The parameters become
  `[userId, projectId, orgId, opts.now ?? new Date(), [...SNOOZE_REFUSED_SUBKINDS]]`. The route passes `ctx.clock.now()` so
  tests with a pinned clock agree with `snoozeDeskItem`.
  - **Normal open list**: add the filter to the open-item branch only, so unreviewed CEO decisions are unaffected:
    `((d.status = 'open' AND d.routed_to = 'manager' AND NOT ${snoozedForUserSql('$4')}) OR (...decision branch...))`.
    `counts.open/blocking/urgent` then exclude snoozed items with no further change.
  - **`counts.snoozed`** (new, optional int): one `count(*)` with the same `scope`, `d.status='open' AND d.routed_to='manager'
    AND COALESCE(d.subkind,'') <> ALL($5::text[]) AND ${snoozedForUserSql('$4')}`. Set it whenever the open list is built
    (`status` open or all). It respects the project filter and the organisation tab just like `open`.
  - **`snoozed: true`**: skip the open and closed queries and return the snoozed items:
    `${SELECT} WHERE ${scope} AND d.status='open' AND d.routed_to='manager' AND COALESCE(d.subkind,'') <> ALL($5::text[])
    AND ${snoozedForUserSql('$4')} ORDER BY my_snoozed_until ASC, d.id`. They go through the same `toDeskDto` /
    `withDigest` / `withPhase` / `withRelease` chain. `counts` = `{ open: 0, blocking: 0, urgent: 0, snoozed: items.length }`
    (document that this list only feeds the Snoozed view).
- `getDeskDto` and `loadDeskRow`: no filter (see option B3). They now carry the person's own `snoozedUntil`.

### Push badge: `apps/server/src/push/sender.ts`

```ts
`SELECT count(*) AS n FROM desk_items d WHERE d.status='open' AND ${DESK_VISIBLE} AND NOT ${snoozedForUserSql('$2')}`,
[userId, ctx.clock.now()]
```

`badgeCountFor` still counts `routed_to='agent'` items and legacy `ceo_decision` items, which the Desk list does not. That
difference already exists and this card does not widen it. Leave it, and use only manager-routed items in the badge-vs-list
test. It is suggested as a backlog item.

### Shared API: `packages/shared/src/api/desk.ts` and `api/agent-ux.ts`

- `DeskQuerySchema`: `snoozed: z.enum(['true', 'false']).optional()` (the repo's querystring boolean pattern, as in
  `ledger.ts:76`). Convert it to a boolean in the route.
- `DeskListResponseSchema.counts`: `snoozed: z.number().int().optional()`.
- `api/agent-ux.ts`: `UnsnoozeResponseSchema = z.object({ unsnoozed: z.boolean() })`. Add a `SnoozeResponseSchema` too if it
  is wanted (today the snooze route has no response schema).

### Routes

- `routes/desk.ts:49`: pass `{ ...req.query, snoozed: req.query.snoozed === 'true', now: ctx.clock.now() }` to `listDesk`.
- `routes/agent-ux.ts`: add `POST /api/desk/:id/unsnooze` next to `/snooze` (`requireUser`, `IdParamsSchema`, response
  `UnsnoozeResponseSchema`) → `unsnoozeDeskItem(ctx, s.user, id)`.

### Web

- `api/queries/desk.ts`: `useDesk(opts: { projectId?, status?, snoozed?: boolean, enabled?: boolean })`. The key is
  `['desk', projectId ?? 'all', status, ...(snoozed ? ['snoozed'] : [])]` and `qs` sends `snoozed: 'true'`. Invalidating
  `['desk']` still covers it.
- `api/queries/agent-ux.ts`: `useUnsnoozeDeskItem()` beside `useSnoozeDeskItem`. It posts `/desk/${id}/unsnooze` and
  invalidates `['desk']`.
- `components/SnoozeReminder.tsx`:
  - The `SnoozeSelect` label becomes `Snooze ${item.title}`. The toast becomes `Snoozed until ${formatDateTime(snoozedUntil)}.
    Find it under Snoozed.` (from the mutation result). It returns `null` when `!canSnoozeSubkind(item.subkind)`, so the check
    lives in one place.
  - New `UnsnoozeButton({ item })`: a small button labelled **Unsnooze** (`aria-label="Unsnooze <title>"`) with the toast
    "Back on your Desk".
- `pages/Desk.tsx`:
  - Add `'snoozed'` to `FilterKey`, with a chip labelled **Snoozed** and `count = open.data?.counts.snoozed ?? 0`. Show the chip
    when the count is above 0 or the filter is active, like the CEO chips. Show the sticky filter bar also when
    `counts.snoozed > 0`, even if nothing else is open.
  - `const snoozed = useDesk({ status: 'open', snoozed: true, enabled: filterKey === 'snoozed' })`.
  - When the filter is active, hide the grouped list, the CEO decisions section and the "Nothing matches" empty state.
    Render `data-testid="desk-snoozed"`: one compact row per item (kind badge, title, card ref, "Back
    <formatDateTime(followUp.snoozedUntil)>" with `data-testid="snoozed-until"`, `<UnsnoozeButton/>`), on desktop and phone
    alike. Answer forms are not needed there. When the list is empty, show "Nothing is snoozed".
  - Line 499 becomes `<SnoozeSelect item={item} />` (the subkind check moves into the component).
  - No other changes to the page (size S).
- Sidebar, `MobileTabBar`, `AppShell`, palette and Releases need **no change**. They read `listDesk` counts.

### Docs

- `docs/USER-GUIDE.md` line 967 (section 4.5, "Reminders for open items"): a snooze **hides the item from your own Desk and
  counts** (and the app badge) until the time you chose, then it comes back and reminds you as before. Others who see the item
  still see it. Snoozed items are under the **Snoozed (n)** filter, where they show when they come back and offer
  **Unsnooze**. An item comes back early when it is escalated, asked again, merged with a question that blocks more work,
  reopened, or turns blocking. Size exceptions cannot be snoozed. Line 778 already says size exceptions have no Snooze.
- `apps/web/src/help/articles/desk.md` line 63: the same text, shorter. Add **Snoozed** to the filter list on line 8.
- `docs/ARCHITECTURE.md` line 2933: replace "`DeskItemSnoozed` ... only holds nudges back" with the per-person model
  (`desk_snoozes`, `DeskItemUnsnoozed`, the five wake events, the list filter, and recipients who snoozed are skipped).
- `FollowUpPanel.tsx:28` "Anyone can snooze an item." can stay.

## Risks and traps

- **Do not touch `DESK_VISIBLE`.** It authorises answering, approving, CEO acknowledgement and DevOps approvals.
- **Clock.** The list and the badge take `now` from `ctx.clock`, the same clock as `snoozeDeskItem`. Do not use SQL `now()`
  there. The existing `follow-up.test.ts` ages rows (`snoozed_until - interval`), so it must now age `desk_snoozes.until`. Its
  helper on line 49 updates `desk_follow_ups`: change that.
- **Tests that read `desk_follow_ups.snoozed_until`.** `agent-ux-rebuild.test.ts:30` (also compare `desk_snoozes` before and
  after the rebuild), `follow-up.test.ts:39/49/98/130/168`, `helpers/size-exception.ts:37` (also clear `desk_snoozes`), and
  `packages/shared/test/agent-ux.test.ts` (unchanged, since `followUpAction` is unchanged).
- **Nudge semantics change for shared items.** Before, a snooze from anyone silenced the reminder for every recipient. Now
  only the snoozers are skipped. That is intended (per person), and the PR states it.
- **Deep links** (`/desk#desk-item-<id>` from a reminder or a blocked card) to an item the person snoozed land on the Desk
  without the item. That is acceptable for size S. Optional: when the hash item is missing and `counts.snoozed > 0`, the page
  may switch to the Snoozed filter.
- **Lost access** (the planner's open question). A user who loses access no longer sees the item at all (`DESK_VISIBLE`).
  Their `desk_snoozes` row has no effect and expires. If they regain access before it ends, the item is still snoozed for them.
  No cleanup is needed.
- **Closed items**: rows stay but only filter open items. `QuestionReopened` wakes them.
- **GWP-24** also edits `commands/question-flow.ts`. This design changes no command in that file, only projector handlers in
  `projections/agent-ux.ts`, so there is no conflict.
- No new dependencies. No runner change.

## Acceptance criteria → design

| Acceptance criterion | Where |
|---|---|
| Snoozing removes the item from the list, sidebar count, home count and push badge for the snoozer | `snoozedForUserSql` in `listDesk` open branch (all shell counts derive from it) and in `badgeCountFor` |
| It returns when `snoozed_until` passes, and the reminder fires as before | the filter compares `until > now`, so no job is needed; the sweep reminds non-snoozed recipients, and when every snooze has ended it behaves exactly as before |
| "Snoozed (n)" count, list with return time, Unsnooze brings it straight back | `counts.snoozed`, `GET /api/desk?snoozed=true`, `DeskItemUnsnoozed` + `POST /api/desk/:id/unsnooze`, Desk Snoozed filter, `UnsnoozeButton`, `['desk']` invalidation |
| Another user still sees it and counts it | `desk_snoozes` keyed by `(desk_item_id, user_id)`; the filter uses `s.user_id = $1` |
| A new answer request, escalation or more urgent block brings it back and removes it from Snoozed | wake handlers on `QuestionEscalated`, `DeskItemRepeated`, `QuestionMadeBlocking`, `QuestionMerged` (survivor), `QuestionReopened` |
| Non-snoozable items are still refused | `SNOOZE_REFUSED_SUBKINDS` + `conflict('not_snoozable')` in `snoozeDeskItem`; excluded from the Snoozed list and count |
| Server tests: filter, counts, snoozed list, unsnooze, wake-up; web: Snoozed view and Unsnooze | see the test plan below |
| Docs updated | USER-GUIDE 4.5, `help/articles/desk.md`, ARCHITECTURE 38.13 |

## Test plan for the builder

Unit tests only, with the hang limit. The server tests need their own database, as described in `CLAUDE.md`.

Server (`apps/server/test/follow-up.test.ts`, or a new `desk-snooze.test.ts` using the same world helpers):

1. User A snoozes an item. A's `listDesk` leaves it out and `counts.open/blocking` drop. User B (another project owner or
   manager who can see it) still has it, with the same counts as before.
2. `badgeCountFor(A)` drops by one, `badgeCountFor(B)` does not. For a fixture of manager-routed items, the badge equals the
   list's open count.
3. Age `desk_snoozes.until` into the past (or pass a later `now`): the item is back in A's list and counts. Run `followUpSweep`
   past the window: A is among the `DeskItemNudged` recipients.
4. While A has it snoozed and B has not, the sweep reminds B only. When A is the only recipient, there is no nudge (as today).
5. `listDesk(..., { snoozed: true })` returns only A's snoozed open items, ordered by return time, and nothing for B.
   `counts.snoozed` matches.
6. `unsnoozeDeskItem` appends `DeskItemUnsnoozed`, and the item is back in A's list. A second call returns
   `{ unsnoozed: false }` and appends nothing. A user who cannot answer gets 403.
7. Wake-up: on a snoozed item, append each of `QuestionEscalated`, `DeskItemRepeated`, `QuestionMadeBlocking`,
   `QuestionMerged` (snooze on the survivor) and `QuestionReopened`, through the real commands where practical. After each, the
   item is back in the list and gone from the snoozed list.
8. A snooze on a size exception (use `helpers/size-exception.ts`) gets 409 `not_snoozable`. A closed item gets 409
   `not_open`. The limit counts only the caller's own snoozes.
9. Migration backfill: a `desk_follow_ups` row with a future `snoozed_until` plus its `DeskItemSnoozed` event becomes a
   `desk_snoozes` row for `by`. Rebuild parity is covered by `agent-ux-rebuild.test.ts`, which compares `desk_snoozes` before
   and after.
10. The existing `size-exception-lapse.test.ts` still passes.

Web (`apps/web/src/test/agent-ux.test.tsx`, plus a Desk page test with mocked `/desk` responses):

1. With `counts.snoozed: 2`, the Desk shows a **Snoozed** chip with count 2. Clicking it requests `/desk?status=open&snoozed=true`
   and lists the items with "Back <time>".
2. **Unsnooze** posts `/api/desk/<id>/unsnooze` and invalidates the Desk queries.
3. `SnoozeSelect` renders nothing for a size exception (the existing `size-exception-desk.test.tsx` still passes) and shows the
   new toast.
4. `palette.test.tsx` mocks `useDesk`: check it still type-checks with the new optional `counts.snoozed`.

Manual on UAT (for the tester): snooze an item for 1 day and check that it leaves the Desk, the sidebar, the tab badge and the
app badge. A second user still sees it. Open Snoozed (1), Unsnooze it, and it is back. Snooze again and age it, or wait, and it
returns and reminds.

## Not in scope (follow-ups)

- `badgeCountFor` counting agent-routed and legacy CEO decision items that the Desk list does not show (an existing
  difference).
- Shorter snooze options (hours) for the UAT "short time" test. The options stay 1 day to 2 weeks, as the constraints require.
