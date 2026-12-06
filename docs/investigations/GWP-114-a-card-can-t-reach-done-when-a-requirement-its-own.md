# GWP-114: a card can't reach done when a required requirement was not delivered

## Question

A card can be finalized (merged, done) while a requirement that its own text calls required was never delivered. GWP-65 merged without its required Chromium digests, and its follow-up (GWP-69) had to be written by hand. How do we make the reviewer and the BA judge every requirement and acceptance criterion, record the result in a form the server can read, stop finalize when a required item is missing, and let the owner either keep the card open or finish it with an automatic, linked follow-up?

## Findings (current code)

- **Two finalize paths, one shared tail.** The owner/API path is `requestFinalize` (`apps/server/src/commands/finalize.ts:322`, route `apps/server/src/routes/testing.ts:24`). The BA path is `baFinalizeEvents` (`apps/server/src/commands/ba-finalize.ts:97`), called from the `CardFinalized` outcome case in `apps/server/src/commands/shifts.ts:943`. Both run the same steps in the same order: `effectiveCompletionAction`, then `ownerApprovalLapse` (send back to the approval step), then `mergeGate` (with `mergeApprovalEvents` putting a `large_merge` Desk approval on the card), then `queueExecute` with `FinalizeRequested` and a thread message. The two copies are duplicated, not shared.
- **Waiting at finalize.** `FinalizeApprovalRequested` (projector `apps/server/src/projections/testing.ts:237`) sets `status='waiting'`, `finalize_state='awaiting_approval'` and `finalize_desk_item_id`. `requestFinalize` refuses a card that is not `queued` at finalize, so a card already waiting cannot be finalized a second time. `finalize_state` has a CHECK (`'awaiting_approval','running','failed'`, migration `0401_cards_testing.sql`).
- **Back to Build from Finalize.** There is a precedent: `InternalRefInHistory` (projector `apps/server/src/projections/code-v6.ts:144`) moves the card to `build`/`queued`, adds 1 to `rework_round`, and clears the evidence, approvals, finalize state and claim.
- **How Desk approvals are resolved.** `closeLockedItemIn` (`apps/server/src/commands/desk.ts:385`) sends each subkind to its own handler. For example `large_merge` goes to `resolveLargeMergeIn` (`finalize.ts:396`) with `approved` or `rejected`. Approvals are never closed by Mark all as read (`dismissOnlyCloses`, `apps/server/src/queries/desk.ts:173`). Decision subkinds are listed in `DECISION_SUBJECTS` (`apps/server/src/queries/desk-attention.ts:28`); when their card settles (done or cancelled), the system closes them. `DeskItemCreated` has a `subjectKey`. In the web app, `ResolveButtons` (`apps/web/src/pages/Desk.tsx:1306`) already sets the approve label per subkind (`large_merge` shows "Approve merge"), and the reject label works the same way.
- **What the reviewer reports.** `aom review approve|changes` (`apps/runner/src/aom/aom-cli.ts:2016`) sends `ReviewData` (`packages/shared/src/cards/types.ts:208`): score, reasons, `criteriaMissed` as a flat list of strings, and the risk call. Nothing records a verdict per requirement. The runner supervisor already refuses a reviewer report that has no risk call (`apps/runner/src/shifts/supervisor.ts:5745`). That is the precedent for enforcing a new report field in the runner while the server stays tolerant of older runners.
- **What the BA reports.** `aom finalize --note` sends no data (`aom-cli.ts:2495`), and the server reads only `action` (`FinalizeReportDataSchema`, `packages/shared/src/intake/index.ts:21`).
- **The role text the agents read.** Reviewer and BA instructions live in `packages/shared/src/roles/builtin.ts`: `REVIEWER_INSTRUCTIONS` (l.69, role `reviewer` v12, asserted in `packages/shared/test/lean-v6.test.ts:334`) and the BA's "## Finalize (background)" section (l.184, role `ba` v18). The command lines shown in the shift prompt come from `packages/shared/src/prompt/commands.ts` (approve l.31, changes l.33, finalized l.46). `apps/runner/src/review/instructions.ts` is the pull-request review bot for forge pull requests, not the card reviewer, so it needs **no change**.
- **Backlog.** `addBacklogItemIn` (`apps/server/src/commands/backlog.ts:131`) appends `BacklogItemAdded`. The table already has `source_card_id` and `source_card_ref`, but they are only filled for the `agent` source (`packages/shared/src/events/backlog.ts:20`, projector `apps/server/src/projections/backlog.ts:19`). Every active project has a backlog, so the "no backlog, create a card" fallback never applies; only an archived project refuses, and an archived project cannot finalize anyway.
- **Mock runtime.** `apps/runner/src/adapters/mock-agent.ts` sends `aom review approve` with an inline `--risk-analysis` (l.198) and `aom finalize` (l.234, l.245). If the runner starts requiring the checklist, the mock agent has to send one, or the mock E2E runs break.
- **Many server tests finalize without any checklist** (`ba-finalize.test.ts`, `finalize.test.ts`, `full-suite*.test.ts`, `manual-qa.test.ts`, and others). The server must therefore treat a missing checklist as "no gate".

## Options

### Where the checklist is stored

| Option | For | Against |
|---|---|---|
| A. Only inside the handoff data (`card_handoffs.data`) | No new event | The gate must search handoffs by role and stage. The reviewer's and the BA's checklists sit in different shapes and places. It is hard to show on the card. |
| **B. A dedicated card event `RequirementChecklistRecorded`, projected into `cards.requirement_checklist` (the latest one)** | One readable place for the gate, the card page and later tooling. It can be replayed. The reviewer and the BA write the same shape. | Needs a migration and a new event |
| C. A separate non-terminal command `aom checklist --file` | Decoupled from the outcome | The agent can forget it. The runner can only enforce it by tracking state across commands. |

**Choice: B.** The checklist travels with the terminal report (`aom review approve ... --checklist-file`, `aom finalize ... --checklist-file`). The server appends `RequirementChecklistRecorded` in the same batch as the report.

### What the gate does with a not-met item at Finalize

The card says finalize either sends the card back to build or creates the Desk item. AC1 requires the Desk item for a required item marked "not met". **Choice:** at Finalize the server always asks the owner with one Desk item. "Back to build" happens in two places:

- earlier, at review: the reviewer brief now says that a required item the builder can deliver is a `review changes --reason missed_requirement`;
- through the owner's "Keep it open".

This keeps one predictable path at Finalize and still stops a builder from inventing values it cannot have (the GWP-65 case).

### Required or optional

The agent states the class. The server accepts `optional` only when the item text contains optional wording: `if possible`, `nice to have`, `optional`, `where feasible` (case-insensitive). Otherwise it treats the item as `required`. The server never derives `optional` from the wording alone, because "add an optional flag" is a required item. So:

- an agent cannot avoid the gate by labelling a required item optional;
- an "if possible" item is never blocked when the agent labels it correctly.

### Owner agreement for "deferred"

A "deferred" item counts as agreed only when the server can verify the agreement:

1. The item carries `agreement: "<desk item id or ledger entry id>"`. The server resolves a ledger id through `ledger_entries.source_desk_item_id`. The Desk item must:
   - belong to the card (`card_id = card.id` or the card is in `affected_card_ids`);
   - be answered or resolved by a person (`answered_by` / `resolved_by` IS NOT NULL; agent and CEO answers do not count).
2. Or the item's normalised text is in `cards.requirement_agreements`, which a "Finish anyway" on this card wrote earlier. This also covers a re-finalize after a rebase conflict, so the owner is not asked twice.

## Recommendation and design

### 1. Shared: checklist schema and evaluation (`packages/shared/src/cards/requirement-checklist.ts`, new; export from `cards/index.ts`)

```ts
export const ChecklistVerdict = z.enum(['met', 'not_met', 'deferred']);
export const ChecklistClass = z.enum(['required', 'optional']);
export const ChecklistItemSchema = z.object({
  kind: z.enum(['requirement', 'acceptance']),
  text: z.string().trim().min(1).max(500),          // the item as the card words it
  class: ChecklistClass,
  verdict: ChecklistVerdict,
  reason: z.string().trim().min(1).max(500),
  agreement: z.string().max(64).optional(),         // desk item or ledger entry id (deferred only)
});
export const RequirementChecklistSchema = z.object({ items: z.array(ChecklistItemSchema).min(1).max(60) });
export const OPTIONAL_WORDING = /\b(if possible|nice to have|optional|where feasible)\b/i;
export const effectiveClass = (i: ChecklistItem) =>
  i.class === 'optional' && OPTIONAL_WORDING.test(i.text) ? 'optional' : 'required';
export const normaliseItemText = (t: string) => t.trim().replace(/\s+/g, ' ').toLowerCase();
/** Pure: the required items that would be missing. `agreedRefs`: the agreement ids the server verified. */
export function missingRequired(items, agreedTexts: Set<string>, agreedRefs: Set<string>): ChecklistItem[]
// an item is missing when effectiveClass==='required' and (verdict==='not_met' or verdict==='deferred')
// and its normalised text is not in agreedTexts and !(verdict==='deferred' && agreement && agreedRefs.has(agreement))
export function requirementGapTitle(ref: string, missing: ChecklistItem[]): string
// `${ref} would finish without: ${a}; ${b} (and N more). Finish anyway, or keep it open?`, each text cut to ~120, total <= 300
```

- Add `checklist: RequirementChecklistSchema.optional()` to `ReviewData` (`cards/types.ts:208`) and to `FinalizeReportDataSchema` (`intake/index.ts:21`).
- Add `DESK_SUBKIND.requirementGap = 'requirement_gap'` (`packages/shared/src/testing/index.ts:24`).
- Unit tests in `packages/shared/test/requirement-checklist.test.ts`: the class rule, deferred with and without an agreement, optional-only items, text normalisation, and the title cap.

### 2. Events (`packages/shared/src/events/card.ts`) and migration

New card events (each payload has `cardId`):

- `RequirementChecklistRecorded { cardId, stage, agentId, role: 'reviewer' | 'ba', items }`
- `RequirementGapRaised { cardId, deskItemId, action, missing: ChecklistItem[], requestedBy, via: 'ba' | 'manager' }`
- `RequirementGapAccepted { cardId, deskItemId, acceptedBy, items: [{ text, kind, reason, backlogItemId }] }`
- `RequirementGapKeptOpen { cardId, deskItemId, keptBy, note? }`

Backlog: widen the owner source to `{ kind: 'owner', userId, cardId?: Id, cardRef?: string }`. This is additive; older events stay valid.

Migration (the next free number, currently `3037_requirement_checklist.sql`):

```sql
ALTER TABLE cards
  ADD COLUMN requirement_checklist  jsonb,
  ADD COLUMN requirement_agreements jsonb NOT NULL DEFAULT '[]'::jsonb;
```

`finalize_state` keeps its CHECK: the gate reuses `awaiting_approval`, so no constraint change is needed.

Projectors:

- `RequirementChecklistRecorded`: `requirement_checklist = {stage, agentId, role, at, items}`. The latest checklist wins.
- `RequirementGapRaised`: the same update as `FinalizeApprovalRequested` (`status='waiting'`, `finalize_action`, `finalize_state='awaiting_approval'`, `finalize_desk_item_id`), wrapped in `mutateCard`.
- `RequirementGapAccepted`: append `{text: normalised, deskItemId, at}` per item to `requirement_agreements`; set `finalize_state=NULL`, `finalize_desk_item_id=NULL`. The finalize events in the same batch then set the new state.
- `RequirementGapKeptOpen`: copy `InternalRefInHistory` (back to `build`/`queued`, `rework_round+1`, `review_approvals=0`, `build_evidence=NULL`, finalize and claim cleared).
- Backlog projector: fill `source_card_id` and `source_card_ref` from the owner source too.

The card timeline / transitions must show the two stage-changing events, as they do for `InternalRefInHistory`.

### 3. Recording the checklist (`apps/server/src/commands/shifts.ts`)

- In the `ReviewApproved` and `ChangesRequested` cases: when `payloadData.checklist` is present and the stage is not `pre_review`, push `RequirementChecklistRecorded` (role `reviewer`) to `followUps`. It gets no thread message, so cards where every item is met keep the same visible thread.
- In the `CardFinalized` case: pass `payloadData.checklist` to `baFinalizeEvents`, which prepends `RequirementChecklistRecorded` (role `ba`) to its events, so the record lands whatever the gate decides.

### 4. The gate, shared by both paths (`apps/server/src/commands/finalize.ts`)

Add:

```ts
/** The required items finalize would skip (empty: no gate). `fresh`: a checklist sent with this finalize (BA), else the stored one. */
export async function requirementGap(db: Queryable, card: Row, fresh?: RequirementChecklist): Promise<ChecklistItem[]>
//  items = fresh?.items ?? card.requirement_checklist?.items; none -> []  (legacy cards, older runners, no review stage)
//  agreedTexts from card.requirement_agreements; agreedRefs = ids of items[].agreement verified in one query
//  (desk_items by id, or via ledger_entries.source_desk_item_id; card link; answered_by/resolved_by IS NOT NULL)

export async function requirementGapEvents(tx: Tx, card: Row, missing: ChecklistItem[], action, who):
  Promise<{ deskItemId: string; events: AppendInput[] }>
//  if an open desk item (subkind requirement_gap, card_id=card.id) exists -> return it with events: [] (no duplicate)
//  else DeskItemCreated{ kind:'approval', subkind:'requirement_gap', title: requirementGapTitle(...),
//       body: one line per missing item "- [requirement|acceptance criterion] <text>: <verdict>, <reason>" + "Finish anyway
//       finalizes as usual and files one backlog item per line, linked to <ref>. Keep it open sends <ref> back to Build.",
//       blocking:false, pinned:true, cardId, projectId, affectedCardIds:[card.id], askedBy:{kind:'system'},
//       subjectKey:`requirement_gap:${card.id}`, data:{ missing } }
//  + RequirementGapRaised + cardMessage(system, "<title> The decision is on the Desk.")
```

Extract the tail that both paths share into one function. The goal is that the all-met case produces **exactly** today's events, in today's order:

```ts
export async function finalizeTail(tx, card, action, who: { requestedBy; actor; by; noteSuffix: string }):
  Promise<{ state: 'awaiting_approval' | 'running'; deskItemId: string | null; events: AppendInput[]; workstationId?: string }>
//  mergeGate -> mergeApprovalEvents | queueExecute + FinalizeRequested + cardMessage (texts as today per caller)
```

The order inside both `requestFinalize` and `baFinalizeEvents`:

1. lapse check (unchanged);
2. **requirement gate** (new);
3. `mergeGate` and the rest (unchanged).

When the gate raises the item:

- `requestFinalize` returns `{ state: 'awaiting_approval', deskItemId, gate: 'requirement_gap' }`. Add the optional `gate` field to `FinalizeOutcome` and its API schema, so the card page can say why.
- `baFinalizeEvents` returns `ok: true` with the message `"Recorded. <ref> would finish without required items: the owner decides on the Desk. Finish now."`.

The gate is skipped on the `finalizeWithoutGit` path: an investigation-only card whose report is in the vault has nothing to merge, and its "requirements" are the questions the report answers. An investigation card whose report is in the repository goes through the normal path and is gated when it has a checklist.

Duplicates: a card the gate holds is `waiting`, so `requestFinalize` refuses it (`not_finalizable`) and the BA cannot claim it. The open-item lookup in `requirementGapEvents` is a second guard, for example for a project whose BA re-queues the card.

### 5. The owner's decision (`finalize.ts` + `desk.ts`)

`resolveRequirementGapIn(ctx, tx, user, item, resolution, note)`. In `closeLockedItemIn`, add the branch `item.kind === 'approval' && item.subkind === 'requirement_gap'` next to `large_merge`. `dismissed` and `acknowledged` are refused with `badRequest('wrong_resolution', 'decide it: Finish anyway or Keep it open')`, so the card is never left waiting without an owner. Load the card `FOR UPDATE`. If it is no longer `waiting` / `awaiting_approval` with `finalize_desk_item_id = item.id`, return `null`; this makes the handler idempotent.

- **`approved` (Finish anyway)**
  1. For each missing item, `addBacklogItemIn(ctx, tx, { kind: 'owner', user, cardId, cardRef }, card.project_id, ...)` with:
     - `title`: `Follow-up to <ref>: <item text>`, cut to 300;
     - `description`: `<ref> (<title>) was finished on <date> without this <requirement|acceptance criterion>, by <owner>'s decision on the Desk.\n\nReason given at finalize: <reason>`;
     - `priority: 'normal'`, `tags: ['follow-up']`, `flagged: false`.
     
     Extend `BacklogActor` with an optional card on the owner variant, or pass the source explicitly.
  2. `RequirementGapAccepted` with the item texts and backlog ids.
  3. A thread message listing the follow-ups.
  4. Then `ownerApprovalLapse` (if it fires, append the lapse events and stop) and `finalizeTail(tx, card, card.finalize_action ?? effective, { requestedBy: user.id, actor: userActor(user.id), by: user.displayName })`.
  
  The usual merge gate still applies: a large merge then gets its `large_merge` approval as today. Return the workstation id, so `afterClose` delivers the pending runner command, as `large_merge` does.
- **`rejected` (Keep it open)**: `RequirementGapKeptOpen` plus a thread message `"<owner> kept <ref> open: <desk title>. <note>. The card is back in Build."`. Push an affinity event to the last builder, as the `ChangesRequested` case does, so the same builder resumes. The builder brief shows the thread; a builder that needs owner values asks with `aom question` (instruction below).

Desk attention (`apps/server/src/queries/desk-attention.ts`): add to `DECISION_SUBJECTS`:

```ts
requirement_gap: `EXISTS (SELECT 1 FROM cards hc WHERE ${CARD_OPEN} AND hc.finalize_desk_item_id = d.id)`
```

The item then counts as "Waiting on you" while the card waits, and the system closes it when the card is cancelled. If the Desk hold-action label map requires an entry, map it to `'merge'` (or add a "decide finish" label).

### 6. Card ↔ follow-up link (visible from both sides)

- Backlog → card: the owner source now carries `cardRef`. Extend `backlogItemDto` and `BacklogItemDto` so the owner variant shows `cardRef` (the Backlog page already renders `source.cardRef` for agents; render it for owners too).
- Card → backlog: add `followUps: [{ backlogItemId, title, status, cardRef }]` to `CardDetailResponseSchema` (`packages/shared/src/api/cards.ts:286`), filled in `getCardDetail` (`apps/server/src/queries/cards.ts:278`) with `SELECT id, title, status, card_ref FROM backlog_items WHERE source_card_id=$1 ORDER BY created_at`. Render a small "Follow-ups" list on `apps/web/src/pages/CardDetail.tsx`. The thread message from step 5 also names them.

### 7. Runner: CLI, enforcement, mock agent

- `aom-cli.ts`:
  - `review approve|changes` and `finalize` accept `--checklist-file <json in scratch>` or `--checklist '<one-line json>'`. Use the same pattern as `--risk-file` and `--risk-analysis`: the inline flag is for single-line text only.
  - Parse the JSON, validate it with `RequirementChecklistSchema`, and send it as `data.checklist`. On invalid JSON, throw a `UsageError` that names the field.
  - Update the usage text (l.3140) and `packages/shared/src/prompt/commands.ts` (l.31, l.33, l.46) with `--checklist-file <checklist.json>`.
- `supervisor.ts`, next to the risk check (l.5745). Refuse with a teaching message:
  - a reviewer `approve` at stage `review` (not `pre_review` or `merge_review`) without `checklist`;
  - a BA `finalized` outcome without `checklist`, unless the card is investigation-only or has neither `fields.requirements` nor `fields.acceptanceCriteria`.
  
  The server stays tolerant: no checklist means no gate. This covers older runners, tests and legacy cards.
- `mock-agent.ts`: add `--checklist '{"items":[{"kind":"acceptance","text":"mock criterion","class":"required","verdict":"met","reason":"mock"}]}'` to the approve (l.198) and to both finalize calls. A `mock.checklist` override on the card fields lets an E2E spec drive a not-met case later; this is optional.

### 8. Role and brief text (`packages/shared/src/roles/builtin.ts`; bump `reviewer` 12→13, `ba` 18→19; update `lean-v6.test.ts:334`)

Reviewer, a new step between 3 and 4 (and a line in `REVIEWER_CORE_RULES`):

> Requirement checklist: list every requirement and every acceptance criterion of the card, each quoted as the card words it, with its class and verdict, and a one-line reason. Class: `optional` only when the card words it as optional ("if possible", "nice to have", "optional", "where feasible"); everything else is `required`. Verdict: `met`, `not_met` or `deferred` (`deferred` only with the owner's agreement: put the Desk item or ledger entry id in `agreement`). Write it as JSON in your scratch directory (`{"items":[{"kind":"requirement|acceptance","text":"…","class":"required|optional","verdict":"met|not_met|deferred","reason":"…","agreement":"<id, optional>"}]}`) and pass it with `--checklist-file`. A required item the builder can deliver that is not met: request changes (`missed_requirement`). A required item that needs a value or decision only the owner can give (an approved hash, a credential, a product choice): never accept an invented value; mark it `not_met` with the reason, and finalize will ask the owner.

BA "## Finalize (background)": the same checklist before `aom finalize --note "<note>" --checklist-file <checklist.json>`, judged against the merged result (the handoffs, the reviewer's checklist, the docs). Add: "If a required item is not met or is deferred without the owner's agreement, the server does not finalize: it asks the owner on the Desk (Finish anyway / Keep it open). Do not ask the owner yourself as well."

Builder instructions, one line: "Never invent a value the owner has to approve (a hash, a pin, a credential): ask with `aom question` and leave the requirement open."

Brief tests: in `packages/shared/test/prompt.test.ts`, the rendered prompt of a reviewer at `review` and of a BA at `finalize` contains `--checklist-file` and the words `met`, `not_met`, `deferred`, `required`, `optional`. A role-text test asserts the checklist paragraph in `REVIEWER_INSTRUCTIONS` and in the BA Finalize section.

### 9. Web (`apps/web/src/pages/Desk.tsx`)

- In `ResolveButtons`, for `requirement_gap`: `approveLabel = 'Finish anyway'` and reject label `'Keep it open'`. No Dismiss button: hide it for this subkind, since the server refuses it.
- The body (the missing list) renders as today.
- Toasts: "Finishing; follow-ups filed" and "Kept open: back to Build".
- Component test `apps/web/src/test/desk-requirement-gap.test.tsx`: both buttons render, no Dismiss, each sends the right resolution.

### 10. Docs

- `docs/USER-GUIDE.md`: after the **Finalize** paragraph (l.1271), add a **Requirement checklist** paragraph covering:
  - the reviewer and the BA judge each item: met, not met or deferred, required or optional;
  - the gate: only required items block;
  - the Desk item and its text;
  - Finish anyway: follow-ups on the backlog, linked both ways;
  - Keep it open: back to Build.
- Mirror the paragraph in the matching part under `docs/guide/parts` if that section is duplicated there.
- `docs/SPEC.md` "Finalize": one paragraph on the gate's order (lapse, then requirement gate, then merge gate).

## Acceptance criteria → design

| AC | Where | Test (apps/server/test, needs the test Postgres) |
|---|---|---|
| Required not-met item: finalize refused on both paths, not merged, one Desk item with the text | §4 `requirementGap`, `requirementGapEvents`, both callers | `requirement-gate.test.ts`: BA path through the `CardFinalized` report with a checklist; API path through `requestFinalize` with a stored reviewer checklist. Assert no `finalize.execute` queued, no `FinalizeRequested`, exactly one `requirement_gap` item, and that the title matches `requirementGapTitle`. |
| Deferred without agreement refused; with a verified agreement not blocked | §1 `missingRequired`, §4 agreement query | The same file: deferred with no `agreement`, with an agreement answered by an agent (still refused), and with an agreement on a Desk item a person answered on this card (finalizes). |
| A second finalize does not create a second item | §4 waiting state plus the open-item lookup | Call the gate again (requestFinalize gets 409 `not_finalizable`; a direct `requirementGapEvents` call returns the same id and `events: []`). Count the items: 1. |
| "Finish anyway" records the agreement, finalizes as today, one linked follow-up per missing item, visible from both sides | §5 approved branch, §6 | Resolve `approved`. Expect `RequirementGapAccepted`, then `FinalizeRequested` with `finalize.execute` queued (or `large_merge` for a large card), N backlog items with `source_card_id`, card detail `followUps` of length N, and the backlog DTO `source.cardRef`. |
| "Keep it open": not finalized, back to Build, decision on the thread | §5 rejected branch | Resolve `rejected`. The card is at `build`/`queued`, `rework_round+1`, a thread message names the owner and the item, no `FinalizeRequested`. |
| Only optional items unmet: as today | §1 class rule | The checklist has an "if possible" item marked `optional`/`not_met`: no Desk item, `FinalizeRequested`. Also: an item marked `optional` without optional wording is treated as required (refused). |
| Every item met: exactly as today | §4 `finalizeTail` | A snapshot of the event types and thread texts of the finalize batch, with a met checklist and with none (legacy), equal to today's sequence. Run it for small and large merges. Keep `ba-finalize.test.ts` and `finalize.test.ts` green, unchanged. |
| Briefs carry the checklist instruction | §8 | `prompt.test.ts` and the role-text assertions |
| Docs | §10 | Reviewed by the writer |

Also: CLI tests in `apps/runner/test/aom-cli.test.ts` (`--checklist-file` and `--checklist` parsed and validated; invalid JSON is refused) and supervisor tests for the two refusals. Leave to testers: the mock-runtime E2E and the manual replay of a GWP-65-like card on a local deploy.

## Risks

- **Event-order regression on the all-met path (high impact).** Extracting `finalizeTail` must keep each caller's thread text: the BA path says `requested by <agent> (BA) and <waiver>: <note>`, while the API path says `requested by <name>: <waiver>.`. Keep the texts as parameters, and pin the sequence with a snapshot test before refactoring.
- **Stale checklist.** The stored checklist is the latest one. After "Keep it open" and a rework, the next review replaces it. On a workflow with no review after the rework, the BA's fresh checklist at Finalize replaces it. With the API path and a stale checklist, the worst case is an unneeded Desk item that the owner can finish.
- **Agents mis-quoting items.** The agreement match uses normalised text. An agent that rewords an agreed item on a later re-finalize causes a second question. That is acceptable: it never lets a gap through silently.
- **Runner/server skew.** A new runner with an old server: `checklist` is stripped by the zod objects, which is harmless. An old runner with a new server: no checklist means no gate, as today. A stale runner therefore means the gate is not enforced until the runner updates. This is documented, and it matches how the risk call was rolled out.
- **Mock E2E.** If `mock-agent.ts` is not updated, every mock review and finalize is refused by the supervisor. This is in scope for the builder (runner source, not a spec).
- **Desk dismiss.** Refusing dismiss for this subkind is new behaviour. `dismissOnlyCloses` already excludes approvals, so Mark all as read is unaffected.
- **Cards finalized before this change** are never re-evaluated. Cards in flight that have no checklist pass as today.

## Out of scope

- The post-shift guard `HEAD moved` refusals at Finalize (see the ledger). They are unrelated, but finalize tests may run into them.
- Applying the gate to investigation-only cards whose report is in the vault.
- A finalize-time "back to build without asking" for builder-deliverable gaps: the reviewer already does this at review.
