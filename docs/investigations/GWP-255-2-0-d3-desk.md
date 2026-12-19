# GWP-255 2.0 D3: Desk — design

## 1. Question

Rebuild the owner's Desk in the 2.0 shell: boards w-04 to w-09, w-22, p-02 to p-04, GW2-01-SPEC section 5.9 (D1, D6, D7, D8) and GW2-prototype.html. The Desk has a list and one item at a time. Each item shows who asks, the question, Ada's recommendation, its actions and its level. "Nothing needs you" shows when the Desk is empty. A history lists every decision and the device it was made on. Item creation and resolve logic stay as they are. Every old Desk path keeps working.

## 2. Findings

### 2.1 What the boards and the prototype draw

- **Computer (w-04 to w-07, w-09, w-22):** page header "Desk" / "Decisions that are yours. Everything else, the team handles." Two columns (prototype: `grid-template-columns: minmax(260px,340px) minmax(0,1fr)`):
  - **List card:** header "{n} waiting" with a "History" button on the right. Each row has the asker's avatar, the title (one line, ellipsis), "{asker} · {PROJECT} · {age}" and a level icon (watch = Routine, fingerprint = Needs your passkey). The selected row is highlighted.
  - **Item card:** large avatar, "{asker}, {role} · {PROJECT} · {age}", title (h2), a kind chip at the top right ("Question", "Tool install", "Access", "Release"), the body, the release or merge fact tiles (w-09), the recommendation box ("Ada recommends: {option | approve}" plus the reason), the action buttons, a separator, then the level chip and its sentence. On w-09 the line "You approve exactly version c41d07b" follows; that line belongs to C3 (GWP-259).
  - `/desk` with items selects the first item. `/desk/:id` selects that item.
- **Empty (w-08):** "Nothing needs you" / "The team is working. New decisions reach your watch and phone." / button "See what you decided". The prototype varies the sentence: "...reach your watch and phone." / "...reach your phone." / "...reach your Desk.", and "Decisions from your team will appear here once a project is running." when the organization has no project. The button shows only when something was decided.
- **Phone (p-02, p-03, p-04):** `/desk` is the list only ("Desk" / "Decisions that are yours.", "{n} waiting", "History"). `/desk/:id` is the item on its own page with a back button "All {n}" above it.
- **History (prototype modal `history`):** title "What you decided". Each line has an icon (cross for no, tick otherwise), the item title, and "{answer} · on your {device}". With no entries it says "Nothing yet." No board draws history, so this design makes it a page (the card says "a history view").
- **Not drawn anywhere:** the Desk loading state, the Desk failed state, the "no recommendation" wording, next/previous controls, filters, snoozed, closed/restore, CEO decisions, FYI, and how a system or user asker looks. The design notes (GW2-03 line 108) say the round-1 merge detail stays for merge items, and round 2 only adds the level, the other kinds and the empty state.

### 2.2 Current code (working branch `c1ede9519`)

- `apps/web/src/pages/Desk.tsx` (1667 lines). `Desk` renders every item in full as `DeskItem` articles in two sections ("Waiting on you" / "For your information"), with filter chips, sort, a "Answered and closed" `<details>` (Restore), `CeoDecisionsSection`, the Snoozed view, and a full-screen `BottomSheet` on phone (`DeskCard` rows). `DeskItem` holds all per-kind bodies and per-kind action components (AnswerForm, ResolveButtons, ApprovalDeskItem, PhaseDeskItem, JourneyDeskItem, ShipReleaseItem, WorkstationHoldDeskItem, ...). Deep links use `#desk-item-<id>` (push `notifier.ts:160`, follow-up, owner-pending, card pages, intake, and more). The palette uses `/desk#<id>` without the prefix (`CommandPalette.tsx:313`), which does not scroll today.
- Ada's recommendation is `item.ceo.recommendation` (`option | text`, `reason`, `confidence`), rendered by `CeoRecommendation` in `components/ceo/DeskCeo.tsx`. For questions it sits inside `AnswerForm` with an "Accept recommendation" button. `item.recommendation` is the asker's recommended option, not Ada's.
- Server: `commands/desk.ts` — `answerDeskItem` → `QuestionAnswered`; `resolveDeskItem`/`dismissDeskItem` → `closeItem` → `closeLockedItemIn` → `DeskItemResolved{by:{kind:'user'}}`; `markDeskItemsRead` uses the same close path; `restoreDeskItems` → `DeskItemRestored`. About 40 other modules append `DeskItemResolved` (card approval, QA, phases, CEO, hygiene, system closes).
- Projection `projections/desk.ts:256-303` writes `status, answer, answer_option, answered_by, answered_at` onto `desk_items`. Restore clears them.
- One-tap link: `routes/desk.ts:110` `POST /api/m/desk/:token/apply` → `push/desk-actions.ts applyDeskAction` → `resolveDeskItem`/`answerDeskItem` as the signed-in user.
- Passkey relay (GWP-31): `POST /api/workstations/:id/approvals/:itemId/passkey` → `commands/passkeys.ts relayPasskeyApproval` enqueues the runner command `approval.passkey` (status done/failed via `applyPasskeyCommandResult`). The server approves nothing itself.
- Workstation hold close: `commands/workstation-holds.ts:291-323`. When the runner stops reporting a hold, `resolvedEvent` appends `DeskItemResolved{resolution:'acknowledged', by:{kind:'system'}}`. It says "Refused from the Desk" when `deny_requested_at` is set, and "approved, refused or withdrawn there" otherwise.
- The event store already supports **interceptors** (`PgEventStore.intercept`, e.g. `costs/stamp.ts`) and an AsyncLocalStorage context for the CEO acting as the user (`eventstore/acting.ts`). Both are used here.
- `listDesk` (`queries/desk.ts:661`) returns closed items as the 100 newest by `updated_at`. Nothing pages them.
- The highest migration is `3048_integration_install_requests.sql`, so the next free number today is 3049. Re-check at build time.
- `useIsMobile` breakpoint: `(max-width: 767.98px)`. API client headers: `x-aom-org` convention in `api/client.ts`.

## 3. Options compared

### 3.1 Where the device class is recorded

| Option | How | Pros | Cons |
| --- | --- | --- | --- |
| A. Pass `device` through every command signature | add a parameter to answer/resolve/dismiss/QA/approval/phase... | explicit | touches about 40 emitters; a missed path silently records nothing (fails AC "every resolve path") |
| **B. Request context + event-store interceptor (chosen)** | AsyncLocalStorage holds the class for the request; one interceptor stamps `device` on every `DeskItemResolved`/`QuestionAnswered` whose actor is a user | one place covers every user resolve path, present and future; the same pattern as `acting.ts` and `costs/stamp.ts` | needs care with Fastify + ALS (use `als.run(store, done)` in `onRequest`, which is the pattern of `@fastify/request-context`); system paths that know better set `device` explicitly |
| C. Store the class on the session | session created on phone/computer | no header | a session lives across rotations and resizes; one-tap and passkey are paths, not sessions |

### 3.2 What the history reads

- **Projection column (chosen):** the events carry `device` (additive optional field), and the projector writes `desk_items.decided_device`. A projection rebuild restores it. Old events have no field, so the column is NULL and the UI shows "device not recorded".
- A separate `desk_decisions` table was rejected: `desk_items` already keeps the last decision, and a restore reopens the item, so the history is the item's last close.

### 3.3 Layout

- **Master–detail on computer, list → item page on phone (chosen),** as the boards draw it. The per-kind bodies and action components move unchanged into the item pane.
- Keeping the long list and only restyling would not meet "one item at a time".

## 4. Recommendation and design

### 4.1 Shared (`packages/shared`)

1. `events/desk.ts`:
   ```ts
   /** Coarse class of where a person made a Desk decision. Never a user-agent, IP or fingerprint. */
   export const DeskDecisionDevice = z.enum(['computer', 'phone', 'watch', 'one_tap_link', 'passkey', 'computer_itself']);
   ```
   Add `device: DeskDecisionDevice.optional()` to the `DeskItemResolved` and `QuestionAnswered` payloads (additive; old events keep their meaning). `watch` is in the enum for C2/C4 (GWP-260/258). No path in this card sets it.
2. `api/desk.ts`:
   - `DeskItemDto` gets `project: { key: string } | null` (the board's "PAW"; today only `card.projectKey` exists), `askedBy.userName: string | null` (a colleague who asks), and **from C1**, the level fields as C1 defines them (assumed `level` + `levelReason`, see section 7). D3 adds no level type.
   - New:
     ```ts
     export const DeskDecision = z.enum(['answered', 'approved', 'rejected', 'acknowledged', 'dismissed']);
     export const DeskHistoryEntrySchema = z.object({
       id: z.uuid(), kind: DeskItemKind, subkind: z.string().nullable(), title: z.string(),
       askedBy: /* same shape as DeskItemDto.askedBy */,
       project: z.object({ key: z.string() }).nullable(),
       card: z.object({ ref: z.string(), title: z.string() }).nullable(),
       decision: DeskDecision,
       answer: z.string().nullable(),          // answer text or chosen option label, max 500 chars
       decidedBy: z.object({ kind: z.enum(['user', 'agent', 'system']), name: z.string().nullable(),
                             userId: z.uuid().nullable(), agentId: z.uuid().nullable(), avatar: UserAvatarSchema.nullable() }),
       decidedAt: IsoTime,
       device: DeskDecisionDevice.nullable(),  // null + decidedBy.kind 'user' => "device not recorded"
       restorable: z.boolean(),
     });
     export const DeskHistoryQuerySchema = z.object({ cursor: z.string().max(200).optional(),
       limit: z.coerce.number().int().min(1).max(50).default(25), projectId: z.uuid().optional() });
     export const DeskHistoryResponseSchema = z.object({ entries: z.array(DeskHistoryEntrySchema), nextCursor: z.string().nullable() });
     ```
3. `deskDeviceLabel(device)` lives in shared (C4 will name the same devices). The words are pending owner confirmation, see 4.5.

### 4.2 Server (`apps/server`)

1. **Migration `30xx_desk_decision_device.sql`** (next free number at build time):
   ```sql
   ALTER TABLE desk_items ADD COLUMN decided_device text
     CHECK (decided_device IN ('computer','phone','watch','one_tap_link','passkey','computer_itself'));
   ALTER TABLE workstation_holds ADD COLUMN deny_device text
     CHECK (deny_device IN ('computer','phone','watch','one_tap_link','passkey','computer_itself'));
   CREATE INDEX IF NOT EXISTS desk_items_history_idx ON desk_items (answered_at DESC, id DESC) WHERE status IN ('answered','dismissed');
   ```
   Old rows keep NULL. No backfill.
2. **`desk/decision-device.ts`** (new):
   - an `AsyncLocalStorage<{ device: DeskDecisionDevice }>`;
   - `deviceHint(req)`: reads the header `x-aom-device`. It accepts only `computer` | `phone` and gives `computer` for anything else (absent, unknown, garbage). The raw value is never stored or logged;
   - `withDecisionDevice(device, fn)` to override the class for a path (inner `run` wins);
   - `currentDecisionDevice()`.
   In `app.ts`, register `fastify.addHook('onRequest', (req, _r, done) => store.run({ device: deviceHint(req) }, done))` **before** the routes.
3. **Interceptor `createDecisionDeviceInterceptor()`**, registered with the others in `app.ts:471-475`. For each input:
   - `DeskItemResolved` with `by.kind === 'user'`, or `QuestionAnswered` with `answeredBy.kind === 'user'`;
   - `payload.device === undefined`, and `actingAgent()` is undefined (a CEO action done "as the user" is Ada's decision, not a device);
   - then it sets `payload.device = currentDecisionDevice()` when a context exists. No context (scheduler, runner gateway) means no device.
   Explicit `device` values are kept.
4. **Path overrides:**
   - one-tap link: in `routes/desk.ts` `/api/m/desk/:token/apply`, wrap `applyDeskAction(...)` in `withDecisionDevice('one_tap_link', ...)`;
   - passkey approval of a Desk item (C3, GWP-259, "enforced inside the Desk resolve transaction"): wrap the verified-passkey resolve in `withDecisionDevice('passkey', ...)`. Whichever of D3/C3 merges second adds this line (see section 7);
   - workstation hold deny: `relayHeldDeny` stores `deny_device = currentDecisionDevice()` next to `deny_requested_at`;
   - workstation hold close (`resolvedEvent`, runner-gateway context, no ALS): set `device` explicitly. If `deny_requested_at` is set, use `deny_device ?? 'computer'`. Else, if an `approval.passkey` runner command for this workstation and hold id has status `done`, use `'passkey'`. Otherwise use `'computer_itself'` (approved or refused on the computer, in the Guildwise app, the local page or the terminal). `by` stays `system`. The history shows the hold's addressee as the decider when a device is set (only the computer's owner can deny, relay a passkey or approve locally).
5. **Projector** (`projections/desk.ts`): `QuestionAnswered` and `DeskItemResolved` write `decided_device = $n` (`p.device ?? null`). `DeskItemRestored` sets `decided_device = NULL`.
6. **History query** `listDeskHistory(db, userId, orgId, { cursor, limit, projectId })` in `queries/desk.ts`:
   - `WHERE ${deskScopeSql} AND d.status IN ('answered','dismissed') AND d.answered_at IS NOT NULL`, CEO-decision review items excluded as in the closed list, `ORDER BY d.answered_at DESC, d.id DESC`. Keyset cursor = base64url of `answered_at|id`.
   - "May act on": filter each row with the existing `canAnswerItem(row, userId, projectRole, orgRole)` (via `rolesOf`/`orgRolesOf`). Fetch batches of `limit + 1` and keep scanning until the page is full (at most 5 batches). `nextCursor` is the last **scanned** row, so filtered rows are not re-read.
   - `decision`: `status='dismissed'` → `dismissed`; `answer_option IN ('approved','rejected','acknowledged')` and kind not question/escalation → that value; else `answered` (the answer text, or the option label from `options`).
   - `decidedBy`: `answered_by` user (name, avatar) → `user`; `answered_by_agent_id` → `agent` (Ada or another agent); a hold with a device → the addressee user; else `system`.
   - It never calls a model and returns no user-agent or IP.
   - Route `GET /api/desk/history` (`requireUser`, `resolveOrgId`, schema `DeskHistoryQuerySchema`, response `DeskHistoryResponseSchema`).
7. `toDeskDto`: add `project.key` (join `projects`) and `askedBy.userName`. The C1 level fields come from C1's code.
8. Nothing changes in who may act, step-up (`STEP_UP_APPROVALS`), passkey kinds (ledger 5d152360), or the runner held-action list (ledger 97e1ccbc).

### 4.3 Web (`apps/web`)

Split `pages/Desk.tsx` into a folder. Moving the code is fine; per-kind behaviour must not change.

- `pages/desk/words.ts`: every word the boards do not draw, in one file, marked "pending owner confirmation" (the B4/B6 rule, ledgers fcf7c081, 39070e2c, c5ebe328).
- `pages/desk/DeskPage.tsx` (route element for `/desk`, `/desk/:id`, and hash links):
  - `PageHeader` title "Desk", sub "Decisions that are yours. Everything else, the team handles." (phone: "Decisions that are yours."). The existing header actions (Add to ledger, Intake, Chat) stay.
  - The selected id is `params.id` ?? the id from `#desk-item-<id>` ?? the id from `#<uuid>` (palette) ?? the first item in the shown order. **Do not rewrite hash URLs** (the e2e asserts `/desk#desk-item-` after the card-blocker link).
  - Computer: `grid md:grid-cols-[minmax(260px,340px)_minmax(0,1fr)] gap-4`, page width `max-w-6xl`.
    - Left column: the filter chip row and sort, kept as today but compact above the list. Then the `DeskList` card: header "{n} waiting" + "History" link to `/desk/history`, the waiting rows, a "For your information" sub-list with `MarkAllReadButton`, then `CeoDecisionsSection` (rows open in the right pane).
    - Right column: `DeskItemView` for the selected item.
  - Phone (`useIsMobile`): `/desk` shows the list only. `/desk/:id`, or a hash, shows `DeskItemView` on its own with a back button "All {n}" (p-03). This replaces the `BottomSheet`.
  - Next/previous: two icon buttons in the item header (words: "Previous", "Next" as aria-labels). They move through the shown order (waiting, then FYI, then CEO decisions). Keys `j`/`k` are optional.
  - **Auto-advance:** remember the index of the selected item. When a refetch drops it from the open list (any action, a hold closing, another device), navigate `replace` to the item now at that index, or the one before it. If none is left, go to `/desk`.
  - Filters, sort, `?card=` filter, the Snoozed view (`SnoozedList`), CEO decisions, `MarkAllReadButton`, `ReadDismissButton`, `SnoozeSelect` and the badges keep their code. Only their placement changes. The "Answered and closed" `<details>` moves to the History page (with `RestoreButton`). The two CEO filters keep their counts from `useDesk({status:'closed'})` as today.
- `DeskListRow` (replaces `DeskCard` on both widths): a `<button>` or `<Link to=/desk/:id>` with `id="desk-item-<id>"` only when **not** selected (the pane carries it when selected, so ids stay unique), `data-testid="desk-card-<id>"`, the avatar (`AgentAvatar`/`UserAvatar`; system: a Guildwise mark), the title, "{asker} · {PROJECT} · {age}" (`ageLabel`), the level icon (Watch for routine, Fingerprint for passkey, from C1's value) with `aria-label` = C1's level name, and Urgent/Blocking badges as small dots or chips.
- `DeskItemView` (wraps today's `DeskItem` content in the board frame; keeps `<article aria-label={title} data-testid="desk-item-<id>" id="desk-item-<id>">`):
  1. Header: large avatar, "{asker}, {role} · {PROJECT} · {age}", h2 title, the kind chip (`deskKindLabel`, existing `data-testid="desk-kind"`), next/previous. The existing badges, snooze, affected count and `asked-by`/`item-card`/`item-doing` test ids stay in this header.
  2. Body: everything `DeskItem` renders today between the title and the actions (body, CI block, release facts, CEO report, BA note, hints, dedup, escalation trail, ...), unchanged.
  3. `AdaRecommends`: when `item.ceo?.recommendation` exists, a `.rec` box with "{ceoName} recommends: {option label | text}" and the reason. When there is none, one muted line from `words.ts` (`NO_RECOMMENDATION`) and **no box**. For questions, `AnswerForm` keeps its "Accept recommendation" button but stops rendering its own `CeoRecommendation` box (prop `showRecommendation={false}`), so it is not shown twice. The recommendation is read from the stored item only, never generated.
  4. Actions: the same per-kind branch as today (`WorkstationHoldDeskItem`, `ApprovalDeskItem`, `PhaseDeskItem`, `AnswerForm`, `ResolveButtons`, ...), unchanged labels and calls. The existing "read only" text stays.
  5. Footer (separator): C1's level chip ("Routine" / "Needs your passkey") and C1's sentence. A passkey-level item whose kind already has a passkey flow (workstation holds today, merge/release once C3 lands) uses that flow, which is unchanged. The other passkey-level kinds keep their password/code step-up (ledger 5d152360). The footer only says the level.
- `DeskEmpty` (w-08): tick tile, "Nothing needs you", and the sentence:
  - organization has no project: "Decisions from your team will appear here once a project is running.";
  - else, a push subscription exists for this browser/user: "The team is working. New decisions reach your phone.";
  - else: "The team is working. New decisions reach your Desk.";
  - "...reach your watch and phone." once C4 (GWP-258) gives the server a watch.
  The button "See what you decided" (link to `/desk/history`) shows when the closed list is not empty. Keep `data-testid="desk-empty"`. The words are verbatim from the prototype. The section 4 table has no sentence for this state, so the prototype is the source. The "Nothing matches this filter" and Snoozed empty states stay.
- Waiting and failed states: no board draws them for the Desk. Keep today's `DeskSkeleton`, reshaped into the two columns (`role="status"`, sr-only "Loading the desk..."), and today's `ErrorBox` with `onRetry={() => open.refetch()}`. **Fix:** today the page renders the error box *and* the "All clear" empty state when the list fails. The failed state must not also show the empty state, so render `DeskEmpty` only when `open.isSuccess`.
- `pages/desk/DeskHistory.tsx`, route `/desk/history` (add before `/desk/:id` in `router.tsx`):
  - title "What you decided" (prototype); `useDeskHistory()` = `useInfiniteQuery` on `GET /api/desk/history`; a "Show more" button (words.ts) while `nextCursor`;
  - each entry: icon (x for rejected/dismissed, check otherwise), title, asker and project, then "{decision words or answer} · {decidedBy name} · {formatDateTime(decidedAt)} · {deskDeviceLabel(device)}". With `device === null` and `decidedBy.kind === 'user'`, show "device not recorded". For agent/system deciders, show no device. `RestoreButton` when `restorable`;
  - `data-testid="desk-history"`, entries `desk-history-<id>`, device span `desk-history-device`;
  - empty: "Nothing yet." (prototype); loading: skeleton; failed: `ErrorBox` with retry.
- `api/client.ts`: send `x-aom-device: phone|computer` on every request, from `matchMedia('(max-width: 767.98px)')` (the `useIsMobile` breakpoint). This is a coarse hint only.
- Router: `/desk`, `/desk/history`, `/desk/:id` (all `DeskPage`/`DeskHistory`), plus the existing `/m/desk/:token`. Breadcrumbs: add `/desk/history` → Desk › What you decided. `MobileTabBar` already treats `/desk/*` as Desk.
- Palette (`CommandPalette.tsx:313`): change `/desk#${d.id}` to `/desk/${d.id}`. The old form still works because the page accepts `#<uuid>`.
- `help/articles/desk.md`: change only the lines the new layout makes wrong ("Answered and closed" → History, the phone sheet → the item page). `page-help-content.ts['/desk']` controls are updated the same way.

### 4.4 Rare cases (note in the card thread; no backlog items)

- Two devices resolve at once: the row lock in `lockItem` already lets one win, and the other gets `already_answered`. The device recorded is the winner's.
- Unknown or missing hint: `computer`.
- A hold that disappears because the agent withdrew it reads `computer_itself` (the server cannot tell withdrawn from decided locally).
- A passkey relay that the runner accepted and the user also approved locally: `passkey`. Either way, the decision was made with the passkey path available.
- A CEO action performed as the user: no device (Ada decided).
- A user-actor close that is a side effect (card moved by a manager dismisses its items) is stamped with the device of that request, which is true.

### 4.5 Words not drawn (one file, pending owner confirmation)

`pages/desk/words.ts`:
- `NO_RECOMMENDATION`: "Ada has no recommendation for this one."
- `PREVIOUS`/`NEXT`: "Previous" / "Next".
- `SHOW_MORE`: "Show more".
- `DEVICE_NOT_RECORDED`: "device not recorded".
- Decision words: approved "Approved", rejected "Not now", acknowledged "Noted", dismissed "Dismissed", answered → the answer.
- Device labels: "on your computer", "on your phone", "on your watch", "with a one-tap link", "with your passkey", "on the computer itself".
- `SYSTEM_ASKER`: "Guildwise".

Everything drawn (titles, "{n} waiting", "History", "All {n}", "Nothing needs you" sentences, "See what you decided", "What you decided", "Nothing yet.") is used verbatim.

## 5. Acceptance criteria → design

| AC | Where |
| --- | --- |
| List: who asks, question, level, age, existing order, w-04..w-07, p-02 | `DeskListRow` + `DeskPage` grid; order = `sortDeskItems`/`splitByAttention` unchanged |
| One item: who, full question, Ada / no-rec wording, actions, level; next/prev; auto-advance | `DeskItemView`, `AdaRecommends`, next/prev buttons, index-based auto-advance |
| Level from C1 only, C1 default for unclassified, no hard-coded list | renders C1's DTO fields and C1's shared labels; no level constant in apps/web |
| Actions unchanged (calls, step-up, passkey); existing unit tests and e2e pass with selector updates only | per-kind branch moved verbatim; `STEP_UP_APPROVALS` untouched; `e2e-change` recorded |
| Empty w-08 verbatim; loading/failed; failed retries | `DeskEmpty`; skeleton + `ErrorBox onRetry`; empty not shown on error |
| Device recorded on web, phone, one-tap, passkey, local runner; history shows decision/who asked/who decided/when/device; old → "device not recorded" | ALS + interceptor; one-tap and passkey overrides; hold close explicit device; projector column; `DeskHistory` |
| No UA/IP/fingerprint stored | header mapped to an enum before use; CHECK constraint on both columns; test asserts no other client field |
| History: mayActOn + scope, newest first, paged | `listDeskHistory` keyset + `canAnswerItem` filter |
| Snoozed, dismissed/restore, mark all read, badge counts, palette, one-tap deep links | kept components; Restore on History; hash links accepted; `/m/desk/:token` untouched; `counts` untouched |
| No model call, no sign-in stored | the server only reads stored rows; no new secrets |

## 6. Files

- shared: `events/desk.ts`, `api/desk.ts`, `index` exports, tests `desk-history.test.ts`.
- server: migration `30xx_desk_decision_device.sql`; `desk/decision-device.ts` (new); `app.ts` (hook + interceptor); `projections/desk.ts`; `queries/desk.ts` (`listDeskHistory`, DTO additions); `routes/desk.ts` (history route, one-tap wrap); `commands/workstation-holds.ts` (`relayHeldDeny` line ~476 writes `deny_device` next to `deny_requested_at`; `resolvedEvent` gets the close device); tests `desk-decision-device.test.ts`, `desk-history.test.ts`, updated `workstation-holds` tests.
- web: `pages/desk/{DeskPage,DeskList,DeskListRow,DeskItemView,AdaRecommends,DeskEmpty,DeskHistory,words}.tsx|ts` (moved from `pages/Desk.tsx`, which can stay as a re-export for imports in tests); `api/queries/desk.ts` (`useDeskHistory`); `api/client.ts` (header); `router.tsx`; `components/shell/Breadcrumbs.tsx`; `components/palette/CommandPalette.tsx`; `components/ceo/DeskCeo.tsx` (prop to hide the box); `help/articles/desk.md`, `help/page-help-content.ts`; tests.

## 7. Assumptions about unlanded dependencies

- **C1 (GWP-261)** puts the level on every `DeskItemDto` from the server: a value `'routine' | 'passkey'` and one sentence, plus a shared label/sentence source (the "Routine" / "Needs your passkey" names and the "Can be decided on: ..." line). Unclassified kinds come back as C1's default (passkey, fail-safe) already resolved, so the web never decides a default. If C1 names the fields differently, only `DeskListRow`/`DeskItemView` change. If C1 does not send a "could not work out" state, the footer shows nothing extra. C1 is open on a question about FYI notices; D3 renders whatever C1 returns.
- **D1 (GWP-234)** provides the 2.0 shell (sidebar with the Desk badge, phone tab bar with Desk, the `PageHeader`) and keeps `/desk` as the Desk route. D3 renders inside the shell's content area and adds `/desk/:id` and `/desk/history`. If D1 changes the content width or header component, only the page frame changes.
- **C3 (GWP-259, not a dependency)** adds the passkey resolve for merge/release kinds inside the Desk resolve transaction. Whichever card merges second wraps that verified resolve in `withDecisionDevice('passkey', ...)`. Until then, the passkey device comes only from workstation holds (GWP-31).
- **C2 (GWP-260)** builds notification-button answers. It should reuse `withDecisionDevice('one_tap_link' | 'watch', ...)`. Suggested group order: C1 → D3 → C2, because both D3 and C2 touch `push/desk-actions.ts`/`routes/desk.ts`.

## 8. Tests

- shared: `DeskDecisionDevice` rejects other strings; old `DeskItemResolved`/`QuestionAnswered` payloads without `device` still parse; history schemas.
- server:
  - (1) answer, resolve, dismiss and mark-read with `x-aom-device: phone` store `phone`; no header stores `computer`; `x-aom-device: Mozilla/5.0...` stores `computer`;
  - (2) one-tap apply stores `one_tap_link` even with a phone header;
  - (3) held deny then hold gone → the deny device; passkey command done then gone → `passkey`; gone otherwise → `computer_itself`;
  - (4) a CEO action as the user stores no device; system closes store none;
  - (5) restore clears the device;
  - (6) the `desk_items` row has no other new client column. Assert the column list of the migration, and that `events.payload` for these events holds only the enum value;
  - (7) history: scope (another org's items absent), `canAnswerItem` (a member who may only see is not shown read-only items), newest first, cursor paging with filtered rows, superseded excluded, NULL device on pre-migration rows;
  - (8) the projection rebuild keeps the device.
- web: list row content and order; selection by `/desk/:id`, `#desk-item-<id>` and `#<id>`; next/prev; auto-advance after resolve (mock refetch) and to `/desk` when the last item goes; recommendation box vs. the no-recommendation line (no empty box); level icon and footer from the DTO; empty state sentences and the button; skeleton; error with retry and no empty state; phone list → item → "All {n}"; history rows, "device not recorded", Show more, Restore; existing desk tests (`desk.test`, `desk-sections`, `desk-snoozed`, `desk-ceo-decisions`, approval-step, design-gate-panel, releases, automations, help, mobile-shell, safe-area) updated only for markup.
- E2E (tester): see the recorded e2e change. The browser E2E may be waived when the tester has no Playwright browser (ledger bdccd8c0 and earlier); say so plainly.

## 9. Risks

- Fastify + ALS: if `run(store, done)` in `onRequest` does not propagate to a handler (for example a plugin that breaks the async chain), the interceptor finds no context and stores nothing. Mitigation: a server test per route type, and the one-tap/passkey paths wrap explicitly anyway.
- Moving 1667 lines of `Desk.tsx`: keep `DeskItem`'s per-kind branch byte-for-byte and move it as a unit. Review with `git diff -M`.
- Unique DOM ids: only one element may carry `id="desk-item-<id>"` (the pane when selected, the row otherwise).
- Page width grows from `max-w-3xl` to two columns. Check the long per-kind bodies (CI block, release sheet) at 1024 px.
