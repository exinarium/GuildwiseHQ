# N15b. Desk UI: "Waiting on you" and "For your information", Dismiss, Mark all as read, Restore

> **Revision (assumption review against the landed N15a, `f9f8bbb7`).** Assumptions 1, 3, 4, 5 and 6 hold. Assumptions 2 and 7 did not:
> - **2.** `holds.subject` is `{ kind: 'card'|'deploy'|'release'|'request'|'other', id, ref }`, not `{ cardRef?, cardId?, deployId?, releaseId? }`. Only `holdsText()` changes (§7).
> - **7.** `counts.open` and `counts.blocking` are still there, but **`counts.open` now *is* the waiting count** (N15a also adds `counts.waiting` and `counts.fyi`). `counts.blocking` still counts stored `blocking`, which includes released FYI items. So the header "N open · M blocking" and the shell tooltips "M blocking, N open" now read wrong. They change (§7a).
>
> Also corrected:
> - The migration number is **3036**, because 3035 is used twice (`3035_ci_run_started.sql`, `3035_desk_attention.sql`).
> - Restore must keep `released_at`/`released`, so a released item comes back as FYI with its note (§3).
>
> The section "Assumption review" at the end gives the evidence for each assumption.

## Question

How do we split the Desk page into **Waiting on you** and **For your information**, driven only by the server `attention` field from N15a? Within that we also need to:

- give FYI items a one-click **Dismiss**, and the FYI section a **Mark all as read**;
- keep dismissed items in History, with **Restore** and toast **Undo**;
- make a new event on the same subject show the item again.

The server must never dismiss an item that is waiting when the request runs.

## Findings (code as of `bc063178`, rechecked at `f9f8bbb7`)

### Server

- `apps/server/src/commands/desk.ts`
  - `dismissDeskItem` calls `closeItem(ctx, user, id, 'dismissed', note)`.
  - `closeItem` locks one item (`lockItem`, `FOR UPDATE OF d`, 404 when the item is not visible). It checks `status === 'open'` and `mayAct`, then runs a long chain of per-subkind branches **in the same transaction**. Then it appends one `DeskItemResolved` event on `desk-<id>` and does more work after the commit.
  - **Many branches give "dismissed" a domain effect.**
    - A DevOps approval is rejected.
    - `release_failed` abandons the release (`dismissReleaseShipIn`).
    - `ceo_recommendation` calls `rejectRecommendation`.
    - `batch_question` calls `batchDismissedEvents`.
    - `pr_review_timed_out_twice` calls `resolveTimedOutTwice`.
    - The phase items call `resolvePhaseDeskItemIn`.
    - The gate, pack assignment, playbook workstation, definition, outbound, ship release, repo create, size exception and platform approval resolvers also receive `dismissed`.
    - `workstation_hold` refuses with a 409.
- **Many approvals are stored with `blocking: false`.** Examples: `large_merge`, `ship_release`, `outbound`, `gate`, `size_exception`, `repo_create`, `definition`, `pack_assignment`, `playbook_workstation`, `ceo_recommendation`, `ceo_blog_topics`, `standing_order` and `taste_rule`.
  - N15a classifies every open `kind='approval'` item as waiting (see the assumption review).
  - Several **non-approval** items with effects are FYI under N15a: the `release_failed` and `pr_review_timed_out_twice` alerts, `batch_question`, `unmapped_ticket`, and a non-blocking `working_branch`.
  - **"Mark all as read" must therefore never be a blind dismiss of FYI items.**
- `apps/server/src/projections/desk.ts`
  - `DeskItemResolved` sets `status` to `dismissed` or `answered` and runs `unblock()`.
  - There is no reopen event today.
- N15a (`queries/desk-attention.ts`, `projections/desk-attention.ts`) adds columns to `desk_items`:
  - `released_at`, `released` (jsonb) and `attention_trail`;
  - the parameter-free SQL fragment `DESK_WAITING_SQL` over alias `d`: open, not released, holds something (`blocking` or a decision) and the held subject is still live;
  - `attentionOf(r)` in `queries/desk.ts`, which reads `r.attention_waiting`.
- Release by N15a:
  - Items that hold cards stay open as FYI, with a release record.
  - Decision items whose decision is no longer needed are closed by the system as `answered` / `acknowledged`, never `dismissed`.
  - `CardCancelled` marks questions `superseded`.
  - None of these becomes restorable.
- Item creation de-duplicates **against open items only**:
  - `raiseOrCoalesce` / `openItemForSubject` (desk-coalesce.ts), `raiseDeskNotice` / `upsertDeskNotice` (delivery/notices.ts), `ceo/notify.ts`, `pr-size-check.ts` and the `card_id + subkind + status='open'` checks in question-flow.ts;
  - `environmentProblemGate` (env-questions.ts) suppresses a new question only for an open item or an `answered` one. A `dismissed` item does not suppress.
  - The only deliberate exceptions:
    - hygiene `not_pushed` keys (one item per sha, in any status);
    - `pack-follow.ts` (a cool-down on a declined pack assignment, which is an approval and never read-dismissed).
  - **So resurfacing as a new item already happens.** What is missing is a test, and a guard so that Restore cannot create two open items for one subject.
- `apps/server/src/queries/desk.ts`
  - `listDesk` returns open items (waiting first since N15a) and up to 100 closed items.
  - The scope expression is inline in `listDesk`.
  - `toDeskDto` builds the DTO and spreads `attentionOf(r)`.
  - `canAnswerItem` is the "may act" rule.
- `apps/server/src/routes/desk.ts` has the single-item routes: `/api/desk/:id/answer`, `/resolve` and `/dismiss`.
- The event schema is in `packages/shared/src/events/desk.ts` and the DTOs in `packages/shared/src/api/desk.ts`.

### Web

- `apps/web/src/pages/Desk.tsx`
  - It shows `sortDeskItems(open.items without CEO decisions)`, filtered by `FILTERS` chips.
  - In "priority" sort the items are grouped into `GROUPS` (`<section aria-label>` with `<h3>`). Item titles are `<h2>` inside `<article>`.
  - On a phone it uses `DeskCard` and a BottomSheet.
  - The closed list is `<details data-testid="desk-closed">`, "Answered and closed (N)".
  - `DismissButton` (confirm dialog, "You cannot undo this") is used in `AnswerForm` and `ResolveButtons`.
  - The header is `<span data-testid="desk-counts">{counts.open} open · {counts.blocking} blocking</span>`.
- `components/shell/Sidebar.tsx` (`DeskPill`) and `components/shell/MobileTabBar.tsx` (`Badge`) show `counts.open` with the title `` `${counts.blocking} blocking, ${counts.open} open` ``.
- **The Desk page has no project filter control.** The project filter exists only as `projectId` on `GET /api/desk` and `useDesk({ projectId })`.
- `useToast().success(message, { label, onClick })` supports an action button.
- `useDeskAction` invalidates `desk`, `board`, `card` and `ledger`.

### Docs and E2E

- USER-GUIDE `### 4.5 The desk, the ledger and standing orders`. N15a added a short Waiting on you / For your information paragraph there.
- `packages/shared/src/release/user-guide.ts` only cares about heading lines.
- `apps/web/src/help/articles/desk.md` (`#desk-items`, `#blocking`, `#answering`). `apps/web/src/help/page-help-content.ts` has the Desk controls and the tip "Items are grouped by priority".
- E2E:
  - `e2e/video/desk.spec.ts` scrolls to `getByRole('region', { name: 'Heads-up' })`. **This breaks.**
  - `e2e/tests/desk.spec.ts` uses `getByText(/Answered and closed/)` (keep that text) and the N15a API test (`counts.open` equals the waiting count; unaffected).
  - `e2e/tests/intake.spec.ts` expects a `Dismiss` button on a `repo_create_failed` alert. That alert is FYI and read-safe, so it keeps a button named "Dismiss".

## Options

### A. How bulk dismiss chooses items

| Option | For | Against |
|---|---|---|
| **A1. Visible ids** (`{ ids }`) | Dismisses exactly what the owner sees. Works with every client chip. | The client sends the ids. |
| A2. The list filter | A short request. | The chips are client-only. It dismisses items the owner never saw. |

**A1.** The server re-checks every id.

### B. What "Dismiss" may close

| Option | For | Against |
|---|---|---|
| B1. Any FYI item | Simple. | Abandons releases, declines batch questions, and more. Not acceptable. |
| **B2. Read-safe FYI items** (the server decides and sends a DTO flag) | Safe. The web app does not classify. | Non-read-safe FYI items are not cleared by Mark all as read. |

**B2.**

### C. Resurfacing

**C1. A new item.** This is what the creation paths already do. Add tests, and add the Restore `superseded` guard. The alternative was reopening the old item, which would change every creation path.

### D. Restore marker

**D1. A column `desk_items.read_dismissed_at`**, set from `read: true` on `DeskItemResolved`. The alternative was to allow Restore on any dismissed item. That would reopen declined questions and approvals whose decision already ran.

## Recommendation and design

### 1. Shared types (`packages/shared`)

`src/events/desk.ts`:

```ts
// DeskItemResolved payload: additive, optional
read: z.literal(true).optional(), // dismissed as read (Dismiss on an FYI item / Mark all as read); may be restored

defineEvent('DeskItemRestored', z.object({
  deskItemId: Id,
  by: DeskActorSchema,
  note: z.string().max(500).optional(),
})),
```

`src/api/desk.ts` (N15a already has `attention`, `holds`, `releasedNote`, `attentionTrail`, `counts.waiting` and `counts.fyi`):

```ts
/** Open FYI item that Dismiss (one click) and Mark all as read may close: closing it does nothing else. */
markReadable: z.boolean().optional(),
/** Closed item that was dismissed as read: Restore puts it back. */
restorable: z.boolean().optional(),

export const DeskIdsRequestSchema = z.object({ ids: z.array(z.uuid()).min(1).max(1000) });
export const DeskSkipSchema = z.object({
  id: z.uuid(),
  reason: z.enum(['waiting', 'needs_decision', 'not_allowed', 'not_open', 'not_found', 'not_restorable', 'superseded']),
});
export const MarkDeskItemsReadResponseSchema = z.object({
  dismissed: z.array(z.uuid()),        // closed by this request (Undo restores exactly these)
  alreadyDismissed: z.array(z.uuid()),
  skipped: z.array(DeskSkipSchema),
});
export const RestoreDeskItemsResponseSchema = z.object({
  restored: z.array(z.uuid()),
  alreadyOpen: z.array(z.uuid()),
  skipped: z.array(DeskSkipSchema),
});
```

Register `DeskItemRestored` everywhere `DeskItemRepeated` is registered: the event union, the projectors, and `projections/agent-ux.ts` `wakeSnoozes`. Also check any event catalog or audience list (grep `DeskItemRepeated`). Do **not** add it to N15a's `DESK_RELEASE_EVENTS` or the push notifier (§5, assumption 6).

### 2. Migration

Add `apps/server/migrations/3036_desk_read_dismissed.sql`. Take the next free number if 3036 is gone by build time.

```sql
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS read_dismissed_at timestamptz;
```

### 3. Projection (`apps/server/src/projections/desk.ts`)

- `DeskItemResolved`: also set `read_dismissed_at = CASE WHEN resolution='dismissed' AND read THEN e.createdAt ELSE NULL END`.
- `DeskItemRestored`:

  ```sql
  UPDATE desk_items SET status='open', answer=NULL, answer_option=NULL, answered_by=NULL, answered_at=NULL,
         read_dismissed_at=NULL, updated_at=$2
   WHERE id=$1 AND status='dismissed' AND read_dismissed_at IS NOT NULL
  ```

  - **Leave `released_at`, `released` and `attention_trail` untouched.** A released item then comes back as FYI with its `releasedNote`.
  - It never re-inserts `card_blockers` and never changes a card.
  - `DESK_WAITING_SQL` gives the section. Only FYI items can be read-dismissed, so a restored item is FYI unless its stored state changed.
- Projection rebuild must reproduce both. Extend `apps/server/test/desk-rebuild.test.ts`.

### 4. Read-safety and DTO flags (`apps/server/src/queries/desk.ts`)

```ts
/** Closing this item as dismissed does nothing but close it (no decision, no abandon, no reject). Keep in step with closeItem. */
export function dismissOnlyCloses(r: { kind: string; subkind: string | null; data?: unknown }): boolean
```

It returns false for:

- `kind === 'approval'`;
- the subkinds `workstation_hold`, `workstation_local_step`, `release_failed`, `BATCH_QUESTION_SUBKIND`, `PR_TIMED_OUT_TWICE_SUBKIND`, `manual_qa`, `approval_step`, `ceo_permission`, `ceo_recommendation`, `TOPICS_DESK_SUBKIND`, `SIZE_EXCEPTION_SUBKIND`, `UNMAPPED_TICKET_SUBKIND` and `WORKING_BRANCH_SUBKIND`;
- `isPhaseDeskSubkind(subkind)` and `JOURNEY_DESK_SUBKINDS`;
- CEO decision items.

Everything else returns true.

- **When in doubt, leave it out.** Add a comment in `closeItem` that a new branch giving `dismissed` an effect must be added here.
- Questions are read-safe. Under N15a a **non-blocking** open question is FYI, so it gets one-click Dismiss and Mark all as read declines it, the same as a single Dismiss today. Restore brings it back. Say this in the guide.
- Export `deskScopeSql` (`$1` user, `$2` project, `$3` org) so the bulk commands use the list's scope.
- `toDeskDto` adds:
  - `markReadable = status==='open' && attention==='fyi' && canAnswer && dismissOnlyCloses(r)`, where `attention` comes from `attentionOf(r)` (the `attention_waiting` column);
  - `restorable = status==='dismissed' && r.read_dismissed_at != null && canAnswerItem(r, …)`.

### 5. Commands (`apps/server/src/commands/desk.ts`)

Split `closeItem` without changing behaviour:

- `lockItem` stays.
- The in-transaction body moves to `closeLockedItemIn(ctx, tx, user, item, mayAct, resolution, opts)`. It returns the after-commit work: `mergeInto`, `workstationToDeliver`, `cleanupWorkstations`, `ceoItem`, `topicsItem`, `playbookRun`, `packWorkstation` and the `devops`/`phases` trigger.
- `closeItem` becomes: lock, `closeLockedItemIn`, commit, after-work.
- `opts.read === true` adds `read: true` to `DeskItemResolved`.

```ts
export async function markDeskItemsRead(ctx, user, orgId: string | null, ids: string[]): Promise<MarkDeskItemsReadResponse>
```

1. Run one `withAppendTx`. Lock the rows:
   `SELECT d.*, c.ref AS card_ref, …, ${DESK_WAITING_SQL} AS attention_waiting FROM desk_items d LEFT JOIN cards c ON c.id = d.card_id … WHERE d.id = ANY($4) AND ${deskScopeSql} ORDER BY d.id FOR UPDATE OF d`.
   - `DESK_WAITING_SQL` is N15a's one classification, an SQL fragment over alias `d` with no parameters. Evaluated in the locking query, it gives the attention of the locked row. Never copy the rule.
2. Decide each id:
   - not returned: `not_found`;
   - `status==='dismissed' && read_dismissed_at`: `alreadyDismissed`;
   - other non-open status: `not_open`;
   - `attention_waiting === true`: **`waiting`**;
   - `!dismissOnlyCloses`: `needs_decision`;
   - `!canAnswerItem`: `not_allowed`.
3. For each remaining item, call `closeLockedItemIn(…, 'dismissed', { read: true })` in the same transaction. That gives one `DeskItemResolved` per item on its own `desk-<id>` stream.
4. Run the after-commit work (none is expected).
5. Return the lists. The command is idempotent.

The pre-filter must make every application-level throw in `closeLockedItemIn` unreachable. If one still throws, the whole request rolls back.

The single **FYI Dismiss** uses the same command with `ids: [id]`. `POST /api/desk/:id/dismiss` stays unchanged as the confirm-first "decline" path.

```ts
export async function restoreDeskItems(ctx, user, orgId: string | null, ids: string[]): Promise<RestoreDeskItemsResponse>
```

1. Run one transaction and lock the rows the same way.
2. Decide each id:
   - `open`: `alreadyOpen`;
   - not `dismissed` or no `read_dismissed_at`: `not_restorable`;
   - `!canAnswerItem`: `not_allowed`;
   - another open item has the same `org_id` and `subject_key`: `superseded`.
3. Append one `DeskItemRestored` per remaining item. It is idempotent.

No push on restore: the N15a notifier handles only the events it lists, and DeskItemRestored is not one of them.

### 6. Routes (`apps/server/src/routes/desk.ts`)

```ts
app.post('/api/desk/mark-read', { schema: { body: DeskIdsRequestSchema, response: { 200: MarkDeskItemsReadResponseSchema } } }, async (req) => {
  const s = await requireUser(ctx, req);
  const orgId = await resolveOrgId(ctx, s, requestedOrgId(req));
  return markDeskItemsRead(ctx, s.user, orgId, req.body.ids);
});
app.post('/api/desk/restore', { schema: { body: DeskIdsRequestSchema, response: { 200: RestoreDeskItemsResponseSchema } } }, …restoreDeskItems);
app.post('/api/desk/:id/restore', { schema: { params: DeskItemParamsSchema } }, async (req) => { /* restoreDeskItems([id]); return dto(...) */ });
```

The static paths have a different segment count from `/:id/...`, so they do not collide. No step-up is needed.

### 7. Web

`apps/web/src/lib/desk.ts`:

```ts
/** Split the (sorted) items into the two sections by the server's `attention`. Missing attention counts as waiting. */
export function splitByAttention<T extends Pick<DeskItemDto, 'attention'>>(items: readonly T[]): { waiting: T[]; fyi: T[] }

/** "Holds GWP-45: merge" from `holds` (null when the item has none). REVISED for the landed shape. */
export function holdsText(item: DeskItemDto): string | null {
  const h = item.holds;
  if (!h) return null;
  const { kind, ref } = h.subject;
  const what =
    kind === 'card' && ref ? ref
    : kind === 'release' ? (ref ? `release ${ref}` : 'a release')
    : kind === 'deploy' ? (ref ? `deploy ${ref}` : 'a deploy')
    : kind === 'request' ? 'a request'
    : null;
  return what ? `Holds ${what}: ${h.label}` : `Waiting on you: ${h.label}`;
}
// card without ref -> "Holds a card: merge" is acceptable too; never show the raw id.

/** Which dismiss control an open item gets. */
export function dismissControlFor(item: DeskItemDto): 'read' | 'decline' | 'none'
//  markReadable                                     -> 'read'
//  attention==='waiting' && (question|escalation)   -> 'decline' (existing ConfirmDialog, labelled "Decline")
//  attention==='waiting'                            -> 'none'
//  otherwise (FYI but not read-safe)                -> 'decline' (existing confirm-first Dismiss, unchanged)
```

`sortDeskItems` does not change. Partition after sorting.

`apps/web/src/api/queries/desk.ts`:

- `useMarkDeskItemsRead()` posts `/desk/mark-read` with `{ ids }`.
- `useRestoreDeskItems()` posts `/desk/restore` with `{ ids }`.
- Both go through `useDeskAction`.

`apps/web/src/pages/Desk.tsx`:

- Replace `GROUPS` with two `<section aria-labelledby>` blocks, each with an `<h2>` heading and a count pill:
  - **Waiting on you** (`desk-waiting`) first;
  - **For your information** (`desk-fyi`) below it.
  - Keep `desk-list` as the wrapper. Item titles stay `<h2>` in `<article>`.
- `shown` (chips, sort, snoozed and CEO exclusions unchanged) is split with `splitByAttention`.
- The **Blocking** chip tests `attention === 'waiting'`. Keep its label.
- Waiting empty state:
  - unfiltered: "Nothing is waiting on you" (`desk-waiting-empty`);
  - filtered: "No waiting items match this filter".
  - Hide FYI when it is empty. The whole-page empty state stays.
- `DeskItem` and `DeskCard`:
  - Show the Blocking badge and amber border only when `attention === 'waiting'`.
  - Waiting items get `holdsText` (`desk-holds`). FYI items get `releasedNote` (`desk-released-note`).
  - When `dismissControlFor(item) === 'read'`, show a one-click **Dismiss** in the header row (`desk-dismiss-read`, `aria-label="Dismiss <title>"`). It sends `useMarkDeskItemsRead([id])` and shows the toast "Dismissed" with Undo, which restores `[id]`.
  - `AnswerForm` and `ResolveButtons` render `DismissButton` only for `'decline'`, labelled **Decline** when the item is waiting.
  - The per-type components are untouched.
- FYI header, **Mark all as read** (`desk-mark-all-read`, `<Button>`):
  1. `ids = fyiShown.filter(i => i.markReadable).map(i => i.id)`. The button is disabled when the list is empty.
  2. Send **one** request.
  3. Toast `` `${n} ${n===1?'item':'items'} marked as read` `` with `{ label: 'Undo', onClick: () => restore.mutate(res.dismissed) }`. When anything was skipped, append " (k left: they need you or a decision)". When n = 0, show `toast.info('Nothing to mark as read')`.
  4. No confirmation dialog.
- History (`desk-closed`):
  - Keep "Answered and closed (N)".
  - Show `status==='dismissed'` as **Dismissed**.
  - Show **Restore** (`desk-restore-<id>`) when `i.restorable`. Toast "Restored". On `superseded`, show the info toast "A newer item about the same thing is already on your desk".
- Keep the CEO decisions section, Snoozed, the chips and the BottomSheet.

#### 7a. Counts (REVISED: assumption 7)

`counts.open` is now the waiting count (= `counts.waiting` = the badge). `counts.blocking` counts stored `blocking`, which includes released FYI items, so it can be larger than `open`.

- `Desk.tsx` header (`desk-counts`): `{counts.waiting ?? counts.open} waiting on you · {counts.fyi ?? 0} for your information`. Drop "blocking": "waiting" is the meaning now.
- `components/shell/Sidebar.tsx` `DeskPill` and `components/shell/MobileTabBar.tsx` `Badge`:
  - The count stays `counts.open`.
  - The title becomes `` `${counts.open} waiting on you` ``.
  - The Sidebar tone becomes `counts.open > 0 ? 'danger' : 'accent'` instead of `counts.blocking > 0`.
- Update the unit tests that assert the old text:
  - `desk-ceo-decisions.test.tsx`: `'1 open'` / `'0 open'` become `'1 waiting on you'` / `'0 waiting on you'`;
  - `releases-badge-shell.test.tsx`: the title `'0 blocking, 2 open'` becomes `'2 waiting on you'`;
  - check `mobile-shell.test.tsx`.

`apps/web/src/help/page-help-content.ts`: update "Dismiss button", add "Mark all as read" and "Restore", and replace the tip "Items are grouped by priority".

### 8. Docs

- `docs/USER-GUIDE.md` §4.5: rewrite the grouping paragraph and extend N15a's Waiting/FYI paragraph. **Do not add or rename a heading**, so the section map does not change. Cover:
  - the two sections and the "Holds" line;
  - automatic release (N15a's note);
  - Dismiss (one click, undoable) versus Decline;
  - non-blocking questions are FYI;
  - Mark all as read (only what is shown, never waiting items or items that need a decision; Undo);
  - Restore from "Answered and closed";
  - a new event brings the item back;
  - the header counts.
- `apps/web/src/help/articles/desk.md`: update the intro, `#desk-items`, `#blocking` and `#answering`. Add `## Mark all as read and Restore {#mark-all-as-read}`.

## Data model summary

| Change | Where |
|---|---|
| `desk_items.read_dismissed_at timestamptz` | migration 3036 |
| `DeskItemResolved.read?: true` | shared events |
| `DeskItemRestored { deskItemId, by, note? }` | shared events and projector |
| `DeskItemDto.markReadable?`, `restorable?` | shared api |
| `DeskIdsRequest`, `MarkDeskItemsReadResponse`, `RestoreDeskItemsResponse` | shared api |

## Risks

1. **Read-safety drift.** Mitigations: the comment in `closeItem`, and a test per denylisted subkind that expects `needs_decision`.
2. **Non-approval FYI items with effects** (`release_failed`, `pr_review_timed_out_twice`, `batch_question`, `unmapped_ticket`, non-blocking `working_branch`). They stay in FYI after Mark all as read and keep their own controls. So "empties FYI" holds for read-safe items. Approvals are all waiting under N15a, so they are not in FYI.
3. **Non-blocking questions** are FYI and read-safe. Mark all as read declines them; Restore undoes that.
4. **Dismiss removed from waiting items.** Waiting questions get Decline. Waiting approvals keep Reject.
5. **History cap of 100.** Undo uses the returned ids, so it is unaffected.
6. **Concurrency.** Locks are taken in id order. `DESK_WAITING_SQL` is evaluated in the locking query. Everything that makes an item waiting (`QuestionMadeBlocking`, re-arm on merge) updates the item row, so it serializes with the lock.
7. **Projection rebuild.** Extend the rebuild test.

## Acceptance criteria and where the design covers them

| AC | Design |
|---|---|
| Waiting on you above FYI, holds text, releasedNote | §7 sections, `splitByAttention`, `holdsText`, `desk-released-note` |
| Mark all as read empties FYI within the filter, Waiting untouched | §7 ids are the shown FYI `markReadable` items; §5 the server skips `waiting` |
| The bulk endpoint never dismisses an item that is waiting when it runs | §5 `DESK_WAITING_SQL` on the locked rows, `waiting` skip |
| Dismiss on FYI, none on waiting | §7 `dismissControlFor` |
| Dismissed in History, Restore; Undo restores the batch | §3/§5 `read_dismissed_at`, `DeskItemRestored`; §7 History Restore, Undo restores `res.dismissed` |
| A new event on the same subject shows the item again | creation paths dedupe only open items, plus tests; `superseded` guard |
| Project filter, snoozed list, CEO decisions still work | ids-based bulk; Snoozed and CEO untouched; `deskScopeSql` honours `projectId` |
| Docs and section map test | §8, no heading change |

## Test plan for the builder

Server (`apps/server/test/desk-mark-read.test.ts`):

1. Mark-read with one waiting item, three FYI alerts and one FYI `release_failed` alert: the three alerts are dismissed; the waiting item is skipped as `waiting` and `release_failed` as `needs_decision`.
2. A waiting id sent explicitly is skipped.
3. An id from another org gives `not_found`.
4. Repeat: everything comes back as `alreadyDismissed`, with no new events.
5. One `DeskItemResolved` per item, carrying `read: true`.
6. Restore:
   - reopens the item and is idempotent;
   - a declined dismissal gives `not_restorable`;
   - a released item comes back FYI with its `releasedNote`.
7. Resurfacing: `raiseOrCoalesce` and `upsertDeskNotice` after a read-dismiss create a new item, and the environment question is raised again. Restoring the old item then gives `superseded`.
8. One test per denylisted subkind expects `needs_decision`.
9. Projection rebuild.
10. The badge (`badgeCountFor`) is unchanged by mark-read and restore of FYI items.

Web (`apps/web/src/test/desk-sections.test.tsx`):

1. Section order and counts.
2. `holdsText` for card, release and deploy subjects.
3. `releasedNote`.
4. Dismiss only on `markReadable` items, and Decline or nothing on waiting items.
5. Mark all as read sends one request with the shown ids.
6. The toast and Undo.
7. The empty state.
8. History shows Dismissed and Restore.
9. The header counts (§7a).
10. Update the tests that relied on the groups and on the old count text.

Run `packages/shared/test/user-guide.test.ts`.

E2E: tester-owned. `e2e/video/desk.spec.ts`: the region `'Heads-up'` becomes `'For your information'`.

## Assumption review (against `f9f8bbb7`)

1. **Holds.** `DeskItemDto.attention: 'waiting' | 'fyi'` is optional in the schema. `toDeskDto` always spreads `attentionOf(r)`, which is computed once on the server from `DESK_WAITING_SQL` (`attention_waiting`). Closed items get `'fyi'`.
2. **Did not hold.** `holds = { action: 'approve_design'|'merge'|'answer_question'|'approve_deploy'|'approve_release'|'other', label, subject: { kind, id, ref } }` (`DeskHoldSchema`, `holdOf`). Only `holdsText` changed (§7).
3. **Holds.** `releasedNote: string | null` ("GWP-45 merged at 01:57, no longer needs you"), formatted in the org time zone.
4. **Holds.** `DESK_WAITING_SQL` is an SQL fragment over alias `d` with no parameters, built for any query. The lock query selects it as `attention_waiting`.
5. **Holds.** Every open `kind='approval'` item (outside the decision subkinds) is waiting, whatever happens to its card. `ship_release` and the platform approvals are waiting while open. `large_merge` is waiting while finalize waits on it, and the release closes it as `answered` otherwise. The fallback still covers the non-approval items with effects (Risk 2).
6. **Holds.** The badge and `counts.open` use `DESK_WAITING_SQL`. The notifier's switch handles only the events it lists, so a new `DeskItemRestored` is not pushed. Restore keeps `released_at`.
7. **Did not hold in meaning.** The fields remain, but `counts.open` is now the waiting count, and `counts.waiting` and `counts.fyi` were added. The header and shell tooltips change (§7a).
