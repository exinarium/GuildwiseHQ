# N15a. Server: Desk items "Waiting on you" / "For your information"

## Question

The owner cannot tell from the Desk which items really wait on them. Example: GWP-45 merged at 01:57, but its
`environment_problem` item stayed open as a question. The server must:

1. classify every open Desk item as `waiting` or `fyi`, in one place;
2. say what a waiting item holds;
3. release items automatically when the subject moves on;
4. count only waiting items in the badge, the push and the CEO summaries.

The planning note left one point open: which hook owns the release (the event projection or the command path), so
that the release happens in the same transaction.

## Findings

### Where things are today

| Concern | Code | Today |
|---|---|---|
| Desk list filter | `apps/server/src/queries/desk.ts` `DESK_VISIBLE`, `snoozedForUserSql`, `deskOpenListedSql`, `deskOpenCountedSql` | Open + routed to the manager + not snoozed. Counted = listed minus legacy `ceo_decision`. |
| Badge | `push/sender.ts` `badgeCountFor` | `DESK_VISIBLE AND deskOpenCountedSql`: every open item, alerts included. |
| Desk push | `push/notifier.ts` `onDeskItem` | `decision = d.blocking OR kind='question' OR kind='approval'`. Priority `blocking` when `d.blocking`. |
| CEO brief | `ceo/brief.ts` `NEEDS_OWNER` (around line 362) | `(kind IN ('question','approval','escalation') OR blocking)`, minus four CEO subkinds. |
| Weekly briefing | `commands/weekly-briefing.ts` `gatherBriefing` (line 120) | Every open, manager-routed, visible item except ratings and two health subkinds counts as "waiting". |
| CEO review / decisions | `ceo/review.ts`, `ceo/decisions.ts` | Neither lists Desk items as needing the owner. They work on single CEO-decision items, which `decisions.ts` creates with `blocking: false`. Those become `fyi` with no code change. |
| Card status | `projections/cards.ts`, `projections/util.ts` `mutateCard`/`recordTransition` | Statuses are `draft, queued, claimed, blocked, waiting, held, done, cancelled`. "Merged" is not a status. `CardFinalized` writes `finalize_result.mergeCommit` (in `projections/testing.ts`, which runs **after** the card projector). With manual QA the card is merged but sits in stage `qa_steps`/`manual_qa`, status `queued`/`waiting`. `CardReopened` keeps `finalize_result` as history. |
| Post-event step | `projections/index.ts` `RELEASES_HELD_DESIGNS` + `releaseHeldDesigns` | A projector added **last** for every card event. It is a pure function of projection state and `e.createdAt`, so it is replay-safe. This is the model for our release. |
| In-tx hooks | `eventstore/pg-event-store.ts` `intercept()` | Interceptors run **before** the events are projected, so they cannot see the card's new state. They are not usable for the release. |
| System close pattern | `journeys/wait-effects.ts` `closeWaitDeskItems`, `commands/approval.ts`, `commands/qa.ts`, `commands/workstation-holds.ts`, `release/signing-desk.ts`, `commands/devops-cancel.ts` | The normal decision paths already close their own Desk item with `DeskItemResolved`. |
| Cancel | `projections/desk.ts` `CardCancelled` | Already supersedes the card's open `question` items and deletes its `card_blockers`. |
| Trail | `desk_items.escalation_trail` (`EscalationStepSchema`, `step` is a closed zod enum) | The web parses Desk responses with `DeskListResponseSchema`. Adding a new `step` value would make cached older web clients reject the whole list, so it must not be extended. |
| Org time zone | `ceo/prefs.ts` `reportingOf`, `costs/index.ts` `orgCostCtx` | The org owner's `users.timezone`, `'UTC'` when unset. |

### The literal rule would break the main use case

The card says an item is waiting only when `blocking` is true. But the items the owner most needs to see are all
created with `blocking: false`:

| Item | Created in | kind / blocking |
|---|---|---|
| Approve design / approval step (`approval_step`) | `commands/approval.ts:182` | question / **false** |
| Approve merge (`large_merge`) | `commands/finalize.ts:258` | approval / **false** |
| Manual QA (`manual_qa`) | `commands/qa.ts:114` | question / **false** |
| Workstation hold | `commands/workstation-holds.ts:266` | – / **false** |
| Release signature | `release/signing-desk.ts:130` | – / **false** |
| Journey gate | `journeys/desk.ts` `deskQuestion` | question / **false** |

In this code `blocking` means "this item parked the card": it writes `card_blockers` and sets the card to
`status='blocked'`. An approval does not park the card, because the card is already `waiting`. Applied literally, the
rule would put "approve design" and "merge" under FYI. That contradicts the card's own `holds` actions
(`approve_design`, `merge`, `approve_deploy`, `approve_release`) and the N15c marker.

**Interpretation (recommended, used below):** an item *holds* something when it is `blocking`, **or** it is a decision
item: `kind='approval'`, or its subkind is in a fixed list of decision subkinds. `blocking` is still never written; it
is only one input to `attention`. A non-blocking question or escalation that is not a decision subkind stays `fyi`, as
the card asks. I posted this interpretation on the card so the owner can object.

## Options for the release hook

| | A. Command path (each command that finishes, merges or cancels a card) | B. Interceptor | C. Projector step, last for every card event (like `releaseHeldDesigns`) |
|---|---|---|---|
| Same transaction | yes | yes | yes |
| Sees the card's new state | yes | **no** (it runs before projection) | yes |
| Covers every path | no: about 10 paths (`CardFinalized`, `QaPassed`/`QaSkipped`, terminal `StageCompleted`, `CardMovedByManager`, `CardCancelled`, the feeds/research/testing done paths, ...). Any new path would be missed. | – | yes: one hook for all card events |
| Replay / projection rebuild | the release would have to be its own event | – | reproduced automatically (a pure function of projection state and `e.createdAt`) |
| Trail | `DeskItemResolved` event | – | a row-level trail entry (new column) |

**Recommendation: C.** One projector step, `releaseDeskHolds`, runs last for each card event and for the Desk events
listed below. It decides "subject moved on" with the **same SQL predicate** the classification uses, so the release and
the counts can never disagree. The classification itself is also computed live at read time, so an item whose hook was
missed is still counted correctly. The hook only adds the note, the trail entry and the system close.

## Design

### 1. Data model (additive migration)

New file `apps/server/migrations/3035_desk_attention.sql` (use the next free number):

```sql
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS released_at timestamptz;
-- {at, reason: 'merged'|'done'|'cancelled', cardId, cardRef, eventSeq, source: 'event'|'backfill'}
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS released jsonb;
-- append-only: [{at, kind: 'released'|'closed'|'waiting_again', note, cardId?, eventSeq?}]
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS attention_trail jsonb NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX IF NOT EXISTS desk_items_open_held_cards ON desk_items USING gin (affected_card_ids) WHERE status = 'open';
```

Nothing is deleted. `blocking` is never written. `desk_items` is already in `PROJECTION_TABLES`, so a rebuild
recomputes the new columns through the projector.

### 2. One classification (`apps/server/src/queries/desk.ts`)

Put it in `queries/desk.ts`, or in a `queries/desk-attention.ts` that `desk.ts` re-exports. Every consumer imports these
names and nothing else. All of them use alias `d` and **no parameters**, so they can be put into any query (the badge,
the CEO and the board in N15c).

```ts
/** The cards an item holds: its card and its affected cards. */
const HELD_CARDS = `(d.affected_card_ids || CASE WHEN d.card_id IS NULL THEN '{}'::uuid[] ELSE ARRAY[d.card_id] END)`;

/** A card that moved on: done, cancelled, or merged and waiting only for manual QA. */
export const cardSettledSql = (c: string) =>
  `(${c}.status IN ('done','cancelled') OR (${c}.finalize_result->>'mergeCommit' IS NOT NULL AND ${c}.stage IN ('qa_steps','manual_qa')))`;

/** Decision subkinds: their subject is their own decision, not the card's progress. A null check means "live while open". */
export const DECISION_SUBJECTS: Record<string, string | null> = {
  approval_step: `EXISTS (SELECT 1 FROM cards hc WHERE hc.id = d.card_id AND hc.status NOT IN ('done','cancelled')
                    AND hc.approval->>'state' = 'open' AND hc.approval->>'deskItemId' = d.id::text
                    AND hc.stage = hc.approval->>'stageId')`,
  manual_qa:     `EXISTS (SELECT 1 FROM cards hc WHERE hc.id = d.card_id AND hc.status NOT IN ('done','cancelled')
                    AND hc.stage IN ('qa_steps','manual_qa'))`,
  large_merge:   `EXISTS (SELECT 1 FROM cards hc WHERE hc.id = d.card_id AND hc.status NOT IN ('done','cancelled')
                    AND hc.finalize_state = 'awaiting_approval')`,
  journey_gate: null, workstation_hold: null, devops: null, workstation_local_step: null,
  [RELEASE_SIGNATURE_SUBKIND]: null, ship_release: null,
  [PLATFORM_DESK_SUBKIND.deployApproval]: null, [PLATFORM_DESK_SUBKIND.downtimeApproval]: null,
  ceo_permission: null,
};

/** The item holds something: it parks a card, or it is a decision. */
export const DESK_HOLDS_SQL = `(d.blocking OR d.kind = 'approval' OR COALESCE(d.subkind,'') IN (${list(DECISION_SUBJECTS)}))`;

/** What it holds is still live. */
export const DESK_SUBJECT_LIVE_SQL = `(CASE COALESCE(d.subkind,'')
    ${whenClauses(DECISION_SUBJECTS) /* WHEN 'x' THEN <sql or TRUE> */}
    ELSE (cardinality(${HELD_CARDS}) = 0
          OR EXISTS (SELECT 1 FROM cards hc WHERE hc.id = ANY(${HELD_CARDS}) AND NOT ${cardSettledSql('hc')}))
  END)`;

/** THE classification: Waiting on you. Everything else that is open is For your information. */
export const DESK_WAITING_SQL = `(d.status = 'open' AND d.released_at IS NULL AND ${DESK_HOLDS_SQL} AND ${DESK_SUBJECT_LIVE_SQL})`;
```

The builder checks these points:

- the `approval.stageId` and `finalize_state` values (and, if it is set, add `hc.finalize_desk_item_id = d.id` to
  `large_merge`);
- the exact constants for the deploy-approval subkinds (`delivery/` and `platform-team/`);
- whether any other decision subkind with no card belongs in the list. Use `grep "kind: 'approval'"`; approvals are
  already covered by `kind='approval'`.

Exclude `ceo_decision` (it has `blocking: false` and is not an approval, so it is already excluded; keep the explicit
exclusion in `deskOpenCountedSql`).

Rules this gives:

- **blocking + a live card → waiting.** `released_at` stays null until every held card is settled. This is the
  multi-card AC.
- **blocking + every held card settled → fyi.** True even before the hook runs.
- **non-blocking question / alert / digest / report → fyi.**
- **an approval step after the manager moved the card out of the approval stage → not live**, so the hook closes it.
- Once released, the item stays FYI. `released_at` is sticky: if the card is reopened, an old released question does
  not come back as waiting. It is re-armed only as in §4.

Change the existing helpers:

```ts
export const deskOpenCountedSql = (nowParam: string) =>
  `(${deskOpenListedSql(nowParam)} AND COALESCE(d.subkind,'') <> '${CEO_DECISION_SUBKIND}' AND ${DESK_WAITING_SQL})`;
```

`DESK_VISIBLE`, `snoozedForUserSql` and `deskOpenListedSql` do not change (GWP-43/GWP-48: one filter).
`badgeCountFor` needs **no code change**: it already uses `DESK_VISIBLE AND deskOpenCountedSql`. Update its doc comment.

### 3. DTO (`packages/shared/src/api/desk.ts`, additive)

```ts
export const DeskAttention = z.enum(['waiting', 'fyi']);
export const DeskHoldAction = z.enum(['approve_design','merge','answer_question','approve_deploy','approve_release','other']);
export const DeskHoldSchema = z.object({
  action: DeskHoldAction,
  label: z.string(),                       // "approve design", "merge", "answer question", ...
  subject: z.object({
    kind: z.enum(['card', 'deploy', 'release', 'request', 'other']),
    id: z.string().nullable(),
    ref: z.string().nullable(),            // card ref, release version, ...
  }),
});
export const DeskAttentionStepSchema = z.object({
  at: IsoTime, kind: z.enum(['released', 'closed', 'waiting_again']), note: z.string(),
});
// in DeskItemDtoSchema:
attention: DeskAttention.optional(),
holds: DeskHoldSchema.nullable().optional(),
releasedNote: z.string().nullable().optional(),
attentionTrail: z.array(DeskAttentionStepSchema).optional(),
// in DeskListResponseSchema.counts:
waiting: z.number().int().optional(),
fyi: z.number().int().optional(),
```

The schema fields are **optional** although the server always sets them. Many web and test fixtures build
`DeskItemDto` objects, and this card may not touch `apps/web`. N15b can tighten them later. Old clients strip unknown
keys (zod object, not strict).

`toDeskDto` (the `SELECT` gains two columns):

```sql
${DESK_WAITING_SQL} AS attention_waiting,
(SELECT u.timezone FROM users u WHERE u.id = (SELECT o.owner_user_id FROM organizations o WHERE o.id = d.org_id)) AS org_timezone
```

- `attention: r.attention_waiting ? 'waiting' : 'fyi'`. Closed items get `'fyi'`.
- `holds: r.attention_waiting ? holdOf(r) : null`. `holdOf` maps:
  - `approval_step` with design data → `approve_design` / "approve design";
  - other `approval_step` → `other` / "approve";
  - `large_merge` → `merge` / "merge";
  - `manual_qa` → `other` / "test";
  - deploy-approval subkinds → `approve_deploy` / "approve deploy";
  - `RELEASE_SIGNATURE_SUBKIND`, `ship_release` → `approve_release` / "approve release";
  - `workstation_hold`, `devops`, `workstation_local_step` → `other` / "approve on your computer";
  - any other `kind='question'` (including `environment_problem`) → `answer_question` / "answer question";
  - anything else → `other` / "decide".
  - Subject: the card (`card_id`, else the first affected card) → `{kind:'card', id, ref}`; else
    `data.releaseId` → release; else the deploy id from data (builder confirms the key) → deploy; else
    `data.requestId`/`holdRowId` → request.
- `releasedNote: r.released ? releaseNote(r.released, r.org_timezone ?? 'UTC', now) : null`.
- `attentionTrail: r.attention_trail ?? []`.

`releaseNote` is a pure function in `packages/shared` or `apps/server/src/queries`. It stores no text, only structured
data, so the note always uses the org's *current* time zone:

```ts
// "GWP-45 merged at 01:57, no longer needs you"; when not the same day in the org's zone: "GWP-45 merged on 5 Dec at 01:57, ..."
const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
```

`listDesk`:

- open ordering becomes `ORDER BY attention_waiting DESC, d.pinned DESC, d.blocking DESC, cardinality(...) DESC, d.created_at ASC, d.id`;
- `counts.open` = the number of open items with `attention === 'waiting'` (minus the legacy decisions, as today), so
  it equals `badgeCountFor` for the same tab (AC 4);
- add `counts.waiting` (same number) and `counts.fyi`;
- `counts.blocking` and `counts.urgent` keep their meaning;
- filters, the snoozed view and the CEO-decision rows are unchanged.

`getDeskDto` gets the same fields through `toDeskDto`.

### 4. Automatic release (projector step, same transaction)

New file `apps/server/src/projections/desk-attention.ts`:

```ts
/**
 * Releases the open items that held a subject which moved on. Runs last for its event (see RELEASES_DESK_HOLDS in
 * projections/index.ts). A pure function of projection state and e.createdAt, so a replay gives the same result.
 */
export async function releaseDeskHolds(tx: Tx, e: StoredEvent): Promise<void> {
  const p = e.event.payload as { cardId?: string; deskItemId?: string; intoDeskItemId?: string };
  await releaseStaleHolds(tx, { at: e.createdAt, eventSeq: e.seq.toString(), source: 'event',
                                cardId: p.cardId, deskItemId: p.deskItemId ?? p.intoDeskItemId });
}

export async function releaseStaleHolds(tx, o: { at; eventSeq: string | null; source: 'event'|'backfill';
                                                 cardId?: string; deskItemId?: string }): Promise<number> {
  // candidates: open, not released, holding something whose subject is no longer live
  const stale = await rows(tx, `SELECT d.id, d.kind, d.subkind, ${HELD_CARDS} AS held FROM desk_items d
     WHERE d.status='open' AND d.released_at IS NULL AND ${DESK_HOLDS_SQL} AND NOT ${DESK_SUBJECT_LIVE_SQL}
       AND ($1::uuid IS NULL OR $1 = ANY(${HELD_CARDS})) AND ($2::uuid IS NULL OR d.id = $2)
     FOR UPDATE OF d`, [o.cardId ?? null, o.deskItemId ?? null]);
  for (const d of stale) {
    const last = /* the held card that settled last: max(COALESCE(finalized_at, updated_at)); its ref and reason */;
    // reason: status 'cancelled' -> cancelled; finalize_result.mergeCommit present -> merged; otherwise done
    if (d.subkind in DECISION_SUBJECTS || d.kind === 'approval') {
      // close as resolved by the system: the decision it asked for is no longer needed
      UPDATE desk_items SET status='answered', answer_option='acknowledged',
             answer='Closed by the system: <ref> <reason>; this is no longer needed.', answered_at=$at, updated_at=$at,
             attention_trail = attention_trail || [{at, kind:'closed', note}]
      DELETE FROM card_blockers WHERE desk_item_id = d.id   // as unblock() does; the card stays where it is
    } else {
      UPDATE desk_items SET released_at=$at, released=$json, updated_at=$at,
             attention_trail = attention_trail || [{at, kind:'released', note:'<ref> <reason>, no longer needs you', cardId, eventSeq}]
    }
  }
  return stale.length;
}
```

The trail note stores the event (ref, reason, UTC instant). The DTO formats `releasedNote` in the org's zone, so the
stored trail text should not contain a local time; the DTO formats the trail's `at`.

Register it in `projections/index.ts`, after the `releaseHeldDesigns` block:

```ts
const RELEASES_DESK_HOLDS = new Set([
  ...Object.keys(cardProjectors), 'CardFinalized', 'QaPassed', 'QaSkipped', 'CardMergeVerified',
  ...Object.keys(subworkflowProjectors),       // child cards done
  'QuestionRaised', 'DeskItemCreated',         // an item raised for a card that is already settled is released at once
  'QuestionMerged',
]);
```

Also check that the feeds/research/testing "done" paths (`projections/feeds.ts:44`, `research.ts:34`, `testing.ts:41`)
emit an event type in this set.

How this covers the cases:

- **Merged / done.** `CardFinalized`, `QaPassed`/`QaSkipped`, a terminal `StageCompleted` and
  `CardMovedByManager` → done all run the step after the testing projector has written `finalize_result`. Blocking
  questions, `environment_problem` and escalations become FYI with a note and a trail entry.
- **Cancelled.** The existing `CardCancelled` desk projector still supersedes the card's open **questions**. Keep this:
  changing it would change what a rebuild produces for existing events, and the card itself allows "it moves to FYI
  ... or it closes". Blocking items that are not questions are released to FYI. The step runs last, so the superseded
  questions are no longer open when it runs. To keep their "why" in History, add the same trail entry inside the
  `CardCancelled` desk projector (`kind:'closed'`, "<ref> cancelled, no longer needs you").
- **Approval or gate decided elsewhere.** For example, the manager moves the card past the approval stage, the card is
  finalized without the merge approval, or the card is cancelled with an open `large_merge`. The decision item's
  subject check turns false, so it is closed as resolved by the system: `answer` holds the reason and
  `attention_trail` gets a `closed` entry.
  - Decision items with no card (journey gates, workstation holds, DevOps, release signatures) are already closed by
    their own paths: `closeWaitDeskItems`, `workstation-holds.ts`, `signing-desk.ts`, `devops-cancel.ts`. Their
    subject check is "live while open", so this card does not change them. When the builder finds one of their decide
    paths that leaves the item open, reuse `closeWaitDeskItems` / `resolveDeskEvent` there with the note
    `"Closed by the system: <reason>"`.
- **Several held cards.** The candidate query needs `NOT DESK_SUBJECT_LIVE_SQL`, so the item is released only when the
  last held card settles.
- **Waiting again** (requirement 5). In the `QuestionMerged` desk projector, when the survivor has `released_at` set
  and the duplicate is blocking and holds a live card, clear `released_at`/`released` and append a `waiting_again`
  trail entry. `DESK_WAITING_SQL` then says waiting again.

Why the projection closes items directly instead of appending a `DeskItemResolved` event: projectors cannot append
events. The interceptor runs before projection. Adding a post-projection append hook to `PgEventStore` would be new
infrastructure with recursion risk. Direct closes in a projector already happen (`CardCancelled` supersedes
questions). A rebuild reproduces them because they are derived from replayed events.

### 5. Push (`push/notifier.ts`)

`onDeskItem` reads the one predicate instead of computing its own:

```ts
const d = await one(ctx.pool, `SELECT d.*, ..., ${DESK_WAITING_SQL} AS waiting FROM desk_items d LEFT JOIN cards c ... WHERE d.id=$1`, [id]);
```

- Platform deploy and downtime approvals (`platform_deploys`) and workstation holds (`workstation_approvals`) are
  decision subkinds, so they are waiting. Send them only when `d.waiting`.
- Replace `const decision = d.blocking || question || approval` with `if (!d.waiting) return;`. Use
  `priority: 'blocking'` for these (they wait on the person), not `d.blocking`.
- `runner_alerts` and `platform_bugs` are FYI items in categories the person opted into. **Decision: keep them**, but
  as `priority: 'normal'`, which respects quiet hours and is never high urgency. They are not Desk-decision pushes, and
  people switched these categories on to hear about a runner going offline. The "no alerting push for FYI" AC is met
  because none of them uses `desk_blocking` or `blocking` priority. If the owner wants them silent too, it is a
  one-line change.
- Add `case 'QuestionMerged':` that calls `onDeskItem` for `intoDeskItemId`, only when it became waiting again
  (`state: \`waiting:${e.seq}\`` so the 24-hour dedupe does not swallow it).
- `QuestionEscalated` keeps calling `onDeskItem`, now gated on `waiting`.
- The payload already carries `badge: await badgeCountFor(...)`, which is now the waiting count.

### 6. CEO summaries

`ceo/brief.ts`, `buildOwnerBrief`:

- Alias the three queries as `desk_items d`.
- The open list and the `changed` probe use `DESK_WAITING_SQL` (minus the four CEO subkinds, as today). `changed` also
  turns true when `d.released_at > $2` (a release changes the list).
- The "closed since" list keeps `DESK_HOLDS_SQL`; the classification only applies to open items.
- Render a `[waiting]` tag instead of `[blocking]`.
- Add one line: "For your information: N open items that do not need the owner". N =
  `count(*) WHERE org_id AND status='open' AND routed_to='manager' AND NOT DESK_WAITING_SQL`.

`commands/weekly-briefing.ts`, `gatherBriefing`:

- Add `AND ${DESK_WAITING_SQL}` to the `waiting` query.
- Add `fyi: { count }` to `BriefingData` (find the type and the mail template; the server renders it).
- Render "N for your information" and never list FYI items as waiting.

`ceo/review.ts`, `ceo/decisions.ts`: no list of Desk items as needing the owner exists there, so no change. Grep
`apps/server/src/ceo/` for any other "needs the owner" list (`chat-state.ts:52`, `report.ts`) and apply
`DESK_WAITING_SQL` if one lists items as needing the owner.

### 7. Backfill (`apps/server/src/data-migrations/desk-attention-release.ts`)

`DESK_ATTENTION_RELEASE_MIGRATION = 'desk-attention-release-2026-12'`, in the style of `design-held-status.ts`:

- a `data_migrations` guard and an advisory lock with a new id;
- one transaction calling `releaseStaleHolds(tx, { at: settle time, eventSeq: null, source: 'backfill' })` with no
  card or item filter;
- for the backfill, `at` per item is the last held card's `COALESCE(finalized_at, updated_at)`. Pass `at` as a
  function, or let `releaseStaleHolds` take the time from the card when `source === 'backfill'`. That gives the real
  "merged at 01:57" for GWP-45;
- a report `{ released: [{id, ref}], closed: [{id, ref}] }`, then insert into `data_migrations`;
- register it in `data-migrations/index.ts` and wherever the others are called at boot.

It is idempotent by construction: it only picks `status='open' AND released_at IS NULL`, and a second run of the core
finds nothing. The guard makes the second boot a no-op anyway. The test calls the core twice.

A rebuild reproduces the result without the backfill: the step runs on every replayed card event, and on
`QuestionRaised`/`DeskItemCreated` for items raised after their card settled.

## Acceptance criteria → design

| AC | Where |
|---|---|
| A merged card's open blocking question / environment_problem becomes FYI with "GWP-45 merged at 01:57, no longer needs you", not closed | §4 step on `CardFinalized`/terminal transitions; §3 `releaseNote` in the org zone |
| An approval or gate decided elsewhere is closed by the system, with the reason in the trail | §4 decision-subject branch (`answer` + `attention_trail` `closed`) |
| An item holding two cards stays waiting until both settle | §2 `DESK_SUBJECT_LIVE_SQL` (EXISTS any unsettled); §4 candidate filter |
| `badgeCountFor` equals the Desk's waiting count | §2 `deskOpenCountedSql` includes `DESK_WAITING_SQL`; §3 `counts.open`/`counts.waiting` from the same predicate |
| FYI creation sends no alerting push; waiting creation does | §5 |
| brief / weekly briefing list only waiting items | §6 |
| DTO has `attention`, `holds`, `releasedNote`; old clients work | §3 (optional schema fields, nothing renamed) |
| After the backfill no open item is waiting with a moved-on subject; a second run changes nothing | §7 + the live predicate |

## Tests (`apps/server/test`, unit level, modelled on `desk-snooze.test.ts`, `desk-journey-data.test.ts`)

1. `desk-attention.test.ts`, classification table:
   - blocking + live card → waiting;
   - non-blocking question → fyi;
   - blocking with every card done / cancelled / merged-in-QA → fyi;
   - one of two cards live → waiting;
   - `approval_step` open vs. card moved out of the stage;
   - `large_merge` awaiting vs. card done;
   - `manual_qa` on a merged card → waiting (it is a decision);
   - alert / digest → fyi.
2. Release on merge: blocking question on X, finalize X with `mergeCommit` at 01:57 UTC, org owner tz e.g.
   `Africa/Johannesburg` → item open, fyi, `releasedNote` "X merged at 03:57, no longer needs you", one trail entry.
   Repeat for done (terminal `StageCompleted`) and cancelled (question superseded with a trail entry; blocking
   escalation released).
3. Move the card past the approval stage with `CardMovedByManager` → the `approval_step` item is closed, the
   `answer` holds the reason, and there is a `closed` trail entry.
4. Badge: a mix of waiting, FYI and snoozed items → `badgeCountFor === listDesk(...).counts.open === counts.waiting`.
5. Push (extend `push.test.ts`): an FYI item creation does not touch `desk_blocking`; a waiting one does.
   `QuestionMerged` re-arm pushes once.
6. CEO: `buildOwnerBrief` and `gatherBriefing` with mixed items list only waiting items, plus the FYI count.
7. Backfill: seed stale items, run the core twice → the first run releases or closes, the second returns 0.
8. Run the server unit suite. Update the existing tests that assumed every open item counts (`desk-order.test.ts`,
   `push.test.ts`, `weekly-briefing.test.ts`, the brief tests).
9. Projection rebuild test, if one exists for desk items: after a rebuild the new columns match.

Docs: update the Desk section of `docs/USER-GUIDE.md`: the two kinds, what the badge counts, the automatic release
with the note, the system close.

## Risks

- **Badge and count change.** Alerts and non-blocking questions no longer raise the badge or the push. This is the
  point of the card, but it is visible; document it in the USER-GUIDE.
- **The holds interpretation** (§ "The literal rule would break the main use case"). If the owner rejects it, only
  `DESK_HOLDS_SQL` changes.
- **Decision-subject checks** depend on the `cards.approval` / `finalize_state` / stage values. A wrong check closes a
  live approval. Cover each one with a table test, and keep "live while open" for any subkind that is not sure.
- **Projector cost.** The step runs on every card event, but it is filtered to that card's items through the GIN
  index on `affected_card_ids` (`$1 = ANY(...)`); also add a `card_id` index check.
- **Projector order.** The step must run after `testingProjectors` (`finalize_result`). Registering it in
  `buildProjectors` after all domains guarantees that, like `releaseHeldDesigns`.
- **Reopen.** A released item stays FYI after a reopen. This is intended: the agent asks again if the question still
  stands.
