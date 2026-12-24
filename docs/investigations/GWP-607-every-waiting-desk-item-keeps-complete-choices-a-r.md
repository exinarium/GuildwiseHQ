# GWP-607: every waiting Desk item keeps complete choices, a recommendation and its buttons

## The question

Every Desk item that asks the owner something must:

1. carry a closed, complete set of choices, so that no answer needs free text (a note stays optional);
2. mark one choice as recommended, with a one-line reason;
3. keep its buttons and its state when Ada (or any agent) adds a note;
4. be decidable from the Desk for every item kind, with no console work-around.

The choices and the recommendation must also be in the Desk API, so Ada (GWP-609), notifications (GWP-608) and the
watch (GWP-610) can read them. The server must refuse to create a waiting decision item that has no choices.

## Findings

### 1. The GWP-387 fix has landed. A note no longer hides an item.

Commit `78c837f05` (and `1eba3f605`) implemented option C of
`docs/investigations/GWP-387-desk-an-item-ada-annotated-disappears-from-the-own.md`:

- `ceo/engine.ts` `reviewEvents` no longer writes `data.ceoDecision` on an item that is still open.
- `queries/desk.ts` `IS_CEO_DECISION_SQL` / `isCeoDecisionRow`, and web `isCeoDecision`, ignore the block on open
  items and on items a person resolved.
- `packages/shared/src/desk/recommendation.ts` maps a recommendation to a choice for four subkinds
  (`requirement_gap`, `large_merge`, `approval_step`, `manual_qa`). `GoWithAda.tsx` shows the one-tap button.

Ada's three note paths keep the item's state today:

| Path | What it writes | State |
|---|---|---|
| `desk.triage do:'annotate'` (`ceo/actions.ts` ~l.490) on an item that is not held | `DeskItemAnnotated`, so only `ba_note`/`ba_note_at` (`projections/reporter.ts` l.44) | unchanged |
| `desk.triage do:'annotate'` on a held item (`triage='pending'`) | `DeskItemTriaged outcome:'passed'`, so `triage='passed'`, `ba_note`; `status` stays `COALESCE(null, status)` | unchanged; the item now reaches the owner |
| `aom ceo recommend --item` (`recommendOnItem`) | `desk_items.ceo_recommendation` | unchanged |

So **requirement 3 holds for the four GWP-387 subkinds, but only those have a test.** No test goes through every
item kind. This card adds that test, so the bug cannot come back for another kind.

### 2. The Desk has no single list of choices. Each component draws its own buttons.

`apps/web/src/pages/Desk.tsx` `DeskItem` (l.991-1040) picks one renderer per kind/subkind. Each renderer hard-codes
its buttons and calls its own endpoint:

| Renderer | Item kinds | Buttons → server call | Free text **required** today |
|---|---|---|---|
| `ResolveButtons` (Desk.tsx l.1567) | every `approval` not listed below; alerts | Approve / Reject (labels per subkind) → `POST /api/desk/:id/resolve`; Dismiss; for alerts: Acknowledge, Retry, Raise budget, Hire tester | no |
| `AnswerForm` (Desk.tsx l.1295) | `question`, `escalation` (not `vault_conflict`) | radio options + Answer → `POST /api/desk/:id/answer`; Dismiss | **yes when `options` is empty** ("Choose an option or write an answer") |
| `ApprovalDeskItem` | `approval_step` | Approve (passkey) → `/api/cards/:id/approval/approve`; Send back | **yes: send back needs a comment** (`ApprovalSendBackRequestSchema.comment.min(1)`) |
| `QaDeskItem` | `manual_qa` | Pass / Skip / Send back → `/api/cards/:id/qa/*` | **yes: send back** (`QaSendBackRequestSchema.comment.min(1)`) |
| `PhaseDeskItem` | `phase_proposal`, `phase_done`, `phase_results` | Confirm/Reject, Approve follow-ups/Reject/Reopen, Acknowledge; Dismiss | **yes: Reopen phase** (`ReopenPhaseRequestSchema.reason.min(1)`) |
| `JourneyDeskItem` | `journey_gate`, `journey_wait_escalated`, `journey_wait_link` | Approve/Reject; Wait 1 more day/Continue/Cancel; Make a new link | **yes: gate Reject** (`journeys/gates.ts` l.92 `note_required`) |
| `MappingForm` | `unmapped_ticket` | one radio per project → answer; Dismiss | no, but the submit is disabled when `options` is empty |
| `WorkingBranchQuestion` | `working_branch` | branch radios, "other" text | no |
| `SizeExceptionDeskItem`, `OutboundApproval`, `ShipReleaseItem`, `ToolDeskItem`, `PermissionDeskItem`, `WorkstationHoldDeskItem`, `PlaybookWorkstationActions`, `CiBlockedActions`, `DevopsSwitchBlock` | their subkinds | their own buttons | no |

The server knows none of these lists. The DTO has `options` (the asker's list, empty on most items) and `recommendation`
(an option id of the asker). Ada's recommendation `ceo.recommendation` is free text plus an optional option id.
GWP-387 added `ceo.recommendation.choice` for four subkinds only.

### 3. Some waiting items have no complete choices

The system creates these blocking escalations with `options: []`. Today the owner can only answer them in free text:

| Subkind | Creator | Today |
|---|---|---|
| `loop_parked` | `commands/loop-breaker.ts` l.174-181 | `options: []`, escalation → AnswerForm, text only |
| `repeat_question`, `repeat_loop` | `commands/question-flow.ts` l.111-118, l.218-225 | `options: []`, text only |
| `conflict_unresolved` | `commands/conflict-attempts.ts` l.87-94, l.199-206 | `options: []`, text only |
| `stop_loss` | `commands/stop-loss.ts` l.425 | one option ("Go on") + free text for anything else |
| agent questions | `commands/questions.ts` `raiseQuestion` | `--option` and `--recommend` are optional; many questions have none |
| `batch_question` | `commands/intake-batch.ts` l.714 | no options (non-blocking) |

Items that already have complete options: `tester_loop` (builder/tester/cancel), `needs_split` (continue/ba_again/cancel),
the architect's `needs_split_question` (split/build, recommended), `backlog_triage`, `environment_problem`,
`working_branch` (with a recommendation), `unmapped_ticket` (one option per project) and `journeyGate` (approve/reject).

### 4. Most kinds have no recommendation

Only items where an asker passed `--recommend`, the four GWP-387 subkinds with an Ada recommendation, and `tool`
(the web hard-codes "Ada recommends: approve" when `onList`) carry one. Approvals, phases, journeys, CI gates, releases
and alerts have none.

### 5. Where a "creation guard" can live

`PgEventStore.append` runs interceptors (`store.intercept(...)` in `app.ts` l.526-532) inside the append transaction,
whichever path appends. One example is `desk/decision-device.ts` `createDecisionDeviceInterceptor`. Most server tests
build the app, so they get the interceptors too.

### 6. Item-kind inventory

About 90 server files create Desk items (`grep "'DeskItemCreated'\|'QuestionRaised'" apps/server/src`), with about 130
subkinds. Most are FYI notices. The scope of this card is **every item that asks the owner something**, which is:

- every item the server classifies as Waiting on you (`queries/desk-attention.ts` `DESK_WAITING_SQL`). That means
  every `approval`, every `DECISION_SUBJECTS` subkind (`approval_step`, `large_merge`, `requirement_gap`, `manual_qa`,
  `journey_gate`, `workstation_hold`, `workstation_local_step`, `devops`, `release_signature`, `ship_release`,
  platform deploy/downtime approvals, `ceo_permission`, `ci_blocked`) and every `blocking` item;
- every `question` and `escalation` (they ask by definition, even when FYI);
- `tool` items, and the phase and journey items.

Plain FYI notices (`kind:'alert'`, not blocking, not a decision subkind) ask nothing. They keep Acknowledge/Dismiss and
are out of scope.

## Options

### A. Fix each component and each creator one by one

Make the notes optional and add recommendation text in the components. Add options to the five creators above.
This is cheap, but nothing ties the server, the web, Ada and notifications to one list. The "test lists every kind"
criterion cannot be met, because no list exists. The next new subkind will drift again. **Rejected.**

### B. Store complete choices on every item at creation, and migrate existing rows

Every creator (about 90 files) writes `options` + `recommendation`, and a data migration backfills open rows. This
touches every creator, so it is far too large. Approvals and QA items also do not answer through options: their
effect is a resolve or a card action, not `answerOption`. The card also forbids dropping existing items, and a
backfill would have to guess. **Rejected.**

### C. (Recommended) One shared choice registry, derived when the item is read; a creation guard; an optional single "decide" path

- **Shared registry** (`packages/shared/src/desk/choices.ts`). For each kind/subkind it gives the closed choice list
  (id, label, the effect, whether a passkey is needed, the note rule) and a default recommendation with its reason. It
  generalises GWP-387's `RECOMMENDABLE_CHOICES`.
- **Server derivation** (`apps/server/src/desk/choices.ts` `deskDecisionOf(row, live)`). It combines the registry with
  the item's own stored options (questions, playbook workstations, mapping projects) and with Ada's or the asker's
  recommendation. `toDeskDto` emits the result as `decision`. Existing waiting items get their choices at read time,
  so **no data migration is needed and nothing is dropped**.
- **Creation guard** (`desk/choices-guard.ts` interceptor). It refuses a `QuestionRaised`/`DeskItemCreated` that would
  ask the owner something but has no complete choices or no recommendation.
- **One decide path** (`POST /api/desk/:id/decide {choiceId, note?, passkey?}`). It dispatches to the **existing**
  command of each choice, so the permission and passkey checks are unchanged. The per-kind test then proves that
  every choice can be carried out without the console. GWP-606 (the owner's word), GWP-609 (Ada in conversation) and
  GWP-610 (the watch) call the same function instead of each re-mapping the 20 renderers.
- **Web**: make the three required notes optional, mark the recommended button and show the reason line. The
  renderers keep their own mutations. The only behaviour change is the optional notes.

## Recommendation: option C

### Data model and API (shared)

**New `packages/shared/src/desk/choices.ts`** (export it from the package index; `recommendation.ts` becomes a thin
re-export or is folded in, and keeps `recommendedChoiceOf`, `choiceLabel` and `GO_WITH_ADA_LABEL` for its callers):

```ts
/** What pressing a choice does: the existing server call it maps to (never a new decision path). */
export const DeskChoiceEffectSchema = z.discriminatedUnion('via', [
  z.object({ via: z.literal('answer'), optionId: z.string().optional(), text: z.string().optional() }), // POST /answer
  z.object({ via: z.literal('resolve'), resolution: z.enum(['approved', 'rejected', 'acknowledged']),
             scope: z.enum(['once', 'always']).optional(), workstationId: z.string().optional() }),       // POST /resolve
  z.object({ via: z.literal('dismiss') }),                                                             // POST /dismiss
  z.object({ via: z.literal('approval'), action: z.enum(['approve', 'send_back']) }),                  // cards/:id/approval/*
  z.object({ via: z.literal('qa'), action: z.enum(['pass', 'skip', 'send_back']) }),                   // cards/:id/qa/*
  z.object({ via: z.literal('journey_gate'), decision: z.enum(['approved', 'rejected']) }),
  z.object({ via: z.literal('journey_wait'), action: z.enum(['extend', 'continue', 'cancel', 'resend-link']) }),
  z.object({ via: z.literal('phase_reopen') }),
  z.object({ via: z.literal('workstation_hold'), action: z.enum(['approve', 'deny']) }),
  z.object({ via: z.literal('ci'), action: z.enum(['run_ci', 'fix_card']) }),
  z.object({ via: z.literal('budget'), action: z.literal('override') }),
]);
export const DeskChoiceSchema = z.object({
  id: z.string().min(1).max(80),          // stable: an option id, or a registry id such as 'approved', 'send_back'
  label: z.string().min(1).max(120),      // the button text the Desk shows
  description: z.string().max(300).optional(),
  effect: DeskChoiceEffectSchema,
  /** Needs the owner's passkey (from the server's existing rules: passkeyApproval / requiresPasskey / hold.passkeyKind). */
  passkey: z.boolean(),
  /** A note is never required: 'optional' or 'none'. */
  note: z.enum(['optional', 'none']),
  /** Decided on the workstation itself (a held item without a relay): the Desk shows the way there. */
  onWorkstation: z.boolean().optional(),
});
export const DeskRecommendedSchema = z.object({
  choiceId: z.string(),
  /** One line (max 200 chars, no line breaks). */
  reason: z.string().min(1).max(200),
  /** Who recommends: Ada (ceo_recommendation), the asker (--recommend), or the kind's standing default. */
  by: z.enum(['ada', 'asker', 'rule']),
});
export const DeskDecisionSchema = z.object({
  choices: z.array(DeskChoiceSchema).min(1),
  recommended: DeskRecommendedSchema,
});

/** One registry entry: the fixed choices of a kind/subkind and its default recommendation. */
export interface DeskChoiceSpec {
  match: { kind?: DeskItemKind; subkind?: string };
  /** Fixed choices; `fromOptions` adds the item's stored options first (questions, playbook workstations, mapping). */
  choices: ReadonlyArray<Omit<DeskChoice, 'passkey'> & { passkey?: 'item' | boolean }>;
  fromOptions?: 'answer' | 'resolve_workstation';
  /** At least this many choices (2 for decisions, 1 for a blocking notice). */
  min: 1 | 2;
  default: { choiceId: string | 'first_option'; reason: string };
}
export const DESK_CHOICE_SPECS: ReadonlyArray<DeskChoiceSpec>;
/** Every subkind the registry knows (the list test iterates it). */
export const DESK_CHOICE_SUBKINDS: readonly string[];
```

**`packages/shared/src/api/desk.ts` `DeskItemDtoSchema`**, additive:

```ts
/** What the owner can decide and what is recommended. Set on every open item that asks something; null on plain notices and closed items. */
decision: DeskDecisionSchema.nullable().optional(),
```

`options`, `recommendation` and `ceo.recommendation(.choice)` stay as they are, for old clients and the existing
components.

**New request `DecideDeskItemRequestSchema`** = `{ choiceId: string, note?: string(max 2000), passkey?: DeskPasskeyAssertionSchema, release?: ShipReleaseApprovalSchema }`.
Response = `{ item: DeskItemDto }`.

**`packages/shared/src/protocol/ipc.ts` QuestionReport**: add `recommendWhy: z.string().max(200).optional()`.
**Events** `QuestionRaised` / `DeskItemCreated`: add an optional `recommendationReason: z.string().max(200).optional()`
(additive; the projection stores it in `data.recommendationReason`, so no new column is needed).

**Optional notes** (requirement "no answer needs free text"):
- `ApprovalSendBackRequestSchema.comment` and `QaSendBackRequestSchema.comment`: `.min(1)` → `.optional()`.
- `ReopenPhaseRequestSchema.reason`: optional.
- `journeys/gates.ts` `decideGate`: drop `note_required`, and the `GATE_OPTIONS` description "A note is required."
  (`journeys/gates.ts` l.19, `journeys/waits.ts` l.53).
- When no note is given, the server uses a fixed default text: "Sent back from the Desk without a note." /
  "Rejected on the Desk." / "Reopened from the Desk." When the owner goes with Ada's recommendation, it uses Ada's
  reason instead (the rule GWP-387 already uses for Go with Ada). Check every reader of the comment: the builder brief
  rework note (`personSendBack`), the QA thread message and the journey reject handoff. Each must still read well with
  the default.

### The registry: every kind that asks something

The labels are the existing button labels, so the Desk does not change wording. **`default`** is the standing
recommendation (`by:'rule'`). Ada's or the asker's recommendation replaces it when one is present (see the
precedence below). The defaults are a proposal for the owner to approve with this design. Each reason is one honest
line and claims no fact the server has not checked.

| Kind / subkind | Choices (id → effect) | Default (reason) |
|---|---|---|
| `approval` / `requirement_gap` | `approved` Finish anyway → resolve approved · `rejected` Keep it open → resolve rejected | `rejected`: "Nothing is skipped: the card goes back to Build for the missing requirement." |
| `approval` / `large_merge` | `approved` Approve merge (passkey: item) · `rejected` Reject | `approved`: "Review and the merge checks passed; the merge is what the card waits for." |
| `approval_step` (design gate or other step) | `approved` Approve → approval approve (passkey: item) · `send_back` Send back (note optional) | `approved`: "The card reached this step with its checks done; the summary is above." |
| `manual_qa` | `pass` Pass · `skip` Skip the test · `send_back` Send back (note optional) | `pass`: "Pass once the steps above work for you." |
| `approval` / `ceo_recommendation` | `approved` Do it · `rejected` Not now | `approved`, by `ada`, reason from the item's own reason (`data.reason` / body first line) |
| `approval` / `taste_rule`, `standing_order` | `approved` Approve (edited text optional) · `rejected` Reject | `approved`: "Proposed by {asker}; you can edit the wording first." |
| `approval` / `repo_create` | `approved` Create repository · `rejected` Reject | `approved`: "A card needs this repository to start." |
| `approval` / `pack_assignment` | `approved` Allow the pack · `rejected` Decline | `approved`: "Requested for this project's work." |
| `approval` / `playbook_workstation` | one choice per stored option `ws:<id>` Start it on {label} → resolve approved + workstationId · `rejected` Decline | `first_option`: "Your first workstation that can run it." |
| `approval` / `devops` (switch) | `once` Allow once → resolve approved scope once · `always` Always allow (only when `data.allowAlways`) · `rejected` Reject | `once`: "Runs this one command; nothing else changes." |
| `approval` / `ceo_permission` | `approved` Allow · `rejected` Deny (the `PermissionDeskItem` labels) | `rejected`: "Nothing runs until you allow it." |
| `approval` / `size_exception` | `approved` Approve (stays one PR) · `rejected` Reject (sent back) | `approved`: "The architect asked to keep it as one PR." |
| `approval` / `outbound` | `approved` Approve (post as shown) · `rejected` Reject (note optional) | `approved`: "The update is ready; you can edit it first." |
| `approval` / `ship_release` | `approved` Approve release (passkey: item; the proposal's recommended version when none is given) · `rejected` Reject | `approved`: "Releases version {release.recommended.version} as proposed." |
| `approval` / platform deploy & downtime approvals, `GATE_DESK_SUBKIND`, `definition` | `approved` Approve (passkey: item) · `rejected` Reject | `approved`: "Requested by {asker}; checks are in the item." |
| `approval` (any other subkind: fallback) | `approved` Approve · `rejected` Reject | `rejected`: "Nothing changes until you approve it." |
| `release_signature` | `sign` Sign it → link to the release sheet (passkey there; `onWorkstation:false`, effect `resolve approved` stays refused, so the Desk opens the sheet) · `dismissed` Not this release → dismiss | `sign`: "This release waits only for your signature." (see risk 4) |
| `tool` | `approved` Approve (disabled when `needsPasskey`: `passkey:true`) · `rejected` Not now | on list: `approved` "On the trusted list; stays inside the sandbox." · off list: `rejected` "Not on the trusted list." |
| `workstation_hold` | `approve` Approve (passkey: `hold.passkeyKind`; `onWorkstation` when the hold cannot be relayed) · `deny` Deny | `deny` unless Ada recommended: "Nothing runs until you approve it on the computer." |
| `workstation_local_step` | `acknowledged` Done: I ran it · `dismiss` Not now | `acknowledged`: "The workstation waits for this one command." |
| `ci_blocked` | `run_ci` Run CI again · `fix_card` Create a fix card (only when the live env status offers it) · `acknowledged` Leave it: it closes when CI passes | `fix_card` when offered, else `run_ci`: "CI fails on {repos}; the environment cannot update until it passes." |
| `phase_proposal` | `approved` Confirm phase · `rejected` Reject | `approved`: "The phase was proposed from the cards above; you can edit it first." |
| `phase_done` (approval) | `approved` Approve the follow-ups · `rejected` Reject · `reopen` Reopen phase (note optional) | `approved` |
| `phase_done` (alert), `phase_results` | `acknowledged` Acknowledge · `reopen` Reopen phase (phase_done only) | `acknowledged` |
| `journey_gate` (`journeyGate`) | `approve` Approve · `reject` Reject (note optional) | `approve`: "The record reached this step; open the journey to check it first." |
| `journey_wait_escalated` | `extend` Wait 1 more day · `continue` Continue the journey (not for `waitKind:'gate'`) · `cancel` Cancel the journey | `extend`: "One more day loses nothing." |
| `journey_wait_link` | `resend` Make a new link · `dismiss` Done | `resend` |
| `question` (any asker) | the asker's options (`answer` optionId) · `own_judgement` "Use your own judgement" → answer text "Go on with your best judgement; note the assumption on the card." · `dismiss` "Not needed any more" | the asker's `recommendation` (by `asker`, reason `data.recommendationReason` or "{asker} recommends this option.") |
| `escalation` / `tester_loop`, `needs_split`, `needs_split_question`, `backlog_triage`, `environment_problem`, `working_branch`, `unmapped_ticket` | their stored options (`answer` optionId) + `dismiss` (not for `unmapped_ticket`, which has its own Dismiss) | stored `recommendation`; where the creator sets none: `needs_split` → `ba_again`, `unmapped_ticket` → `first_option` ("Closest match by name.") ; **the builder adds the `recommendation` + reason at the creator** |
| `escalation` / `loop_parked`, `repeat_question`, `repeat_loop` | `to_ba` Send to the BA to rework the card (`returnToSpecIn`, the path `aom question` uses for missing fields) · `retry` Try again as it is (answer, unblocks) · `cancel_card` Cancel the card (`cancelCardIn`) | `to_ba`: "Trying again unchanged repeats the loop; the BA rewrites the card first." |
| `escalation` / `conflict_unresolved` | `resolved` I resolved it: carry on (answer, unblocks) · `retry` Let DevOps try again · `cancel_card` Cancel the card | `resolved` is not recommendable without facts; default `retry`: "DevOps tries once more on the latest branch." |
| `escalation` / `stop_loss` | `o1` Go on: one more build pass and review round (existing) · `cancel_card` Cancel the card · `to_ba` Send to the BA to split or rework | existing `o1` (by `asker`/system), reason "The architect's arbitration recommends one more round." |
| `escalation` / `batch_question` | `own_judgement` · `dismiss` (+ stored options if any) | `own_judgement` |
| `escalation` / `vault_conflict` | `acknowledged` Conflict resolved, resume sync · `dismiss` | `acknowledged` |
| `alert` that is **blocking** (any subkind: fallback) | its existing action, when the subkind has one (`budget_paused`: `override` Override for this month; `repo_create_failed`/`release_failed`: `approved` Retry; `tester_bottleneck`: link Hire tester) · `acknowledged` Acknowledge | the action when there is one, else `acknowledged` |

`min` is 2 for every row except blocking alerts, `phase_results`, `journey_wait_link` and `workstation_local_step`
(min 1). These are acknowledgements: their whole outcome set really is "seen / done".

New option ids for `loop_parked`, `repeat_*`, `conflict_unresolved` and `stop_loss` go into
`packages/shared/src/testing/index.ts` next to `TESTER_LOOP_OPTIONS` (e.g. `CARD_ESCALATION_OPTIONS = { toBa: 'to_ba',
retry: 'retry', cancel: 'cancel_card', resolved: 'resolved' }`). The four creators store them in `options` (with
`recommendation` and `recommendationReason`) for new items. One answer hook, `cardEscalationAnswered(ctx, tx, item,
optionId, ...)` in `commands/desk.ts` next to `testerLoopAnswered`, performs `to_ba` and `cancel_card`. `retry` and
`resolved` are plain answers, which already unblock the card.

### Recommendation precedence (server, `deskDecisionOf`)

1. **Ada**: `ceo_recommendation` maps to a choice. Use `recommendedChoiceOf`, generalised to the registry: an exact
   option id, or an exact (normalised) label/alias match, never "contains". Then `by:'ada'`, with reason = Ada's
   `reason`, first line, cut to 200 characters.
2. **Asker**: the item's `recommendation` option id is one of the choices. Then `by:'asker'`, with reason =
   `data.recommendationReason` or "{asker name or role} recommends this option."
3. **Rule**: the registry `default`, with `{placeholders}` filled from the row and the live data. `by:'rule'`.

A recommendation that does not map is ignored for `decision.recommended`. It is still shown as Ada's text in the
existing `CeoRecommendation` box, as today.

### Server

1. **`apps/server/src/desk/choices.ts` (new)**: `deskDecisionOf(row, live: { passkeyApproval, release, hold,
   ciManual })`. It returns `null` for closed items and for plain FYI notices (`!isDecisionItem && !blocking && kind
   not in question/escalation/tool`). Otherwise it returns `{ choices, recommended }`. `passkey: 'item'` resolves to
   `!!passkeyApproval` (or `requiresPasskey(item, 'approved')`), so **the passkey rules do not change**: the flag only
   reports what the server already requires.
2. **`apps/server/src/queries/desk.ts` `toDeskDto`**: set `decision: deskDecisionOf(r, {...})`. `listDesk` already
   computes `passkeyApproval`, `release` and `hold` per item; reuse those values, do not query again. For
   `ci_blocked`, `fix_card` needs the live env status; read the same field `CiBlockedActions` reads
   (`ciManual`) in the list query, or leave `fix_card` out when it is unknown (it is never the only choice).
3. **`apps/server/src/desk/choices-guard.ts` (new) + `app.ts`**: register `store.intercept(createDeskChoicesInterceptor())`
   next to `createDecisionDeviceInterceptor`. For every `QuestionRaised` / `DeskItemCreated` in the batch, build the
   row the projection would write and run `deskDecisionOf`. **Refuse** (throw `badRequest('choices_required', …)`,
   which surfaces as a 400 to API callers and as a refused command to agents) when the item asks something and:
   - it has fewer than `min` choices, or
   - it is a `question` from an agent (`askedBy.kind==='agent'`) with fewer than 2 asker options or no
     `recommendation`, or
   - `recommended` cannot be resolved.

   The universal `own_judgement`/`dismiss` choices do **not** count towards an agent question's two options. Without
   this rule the guard would never fire.
4. **`commands/questions.ts` `raiseQuestion`**: before appending, give the agent a readable refusal ("A question
   needs at least two --option values and --recommend <n> (with --why "<one line>"), so the owner can answer without
   typing.") so the agent does not see a bare interceptor error. Pass `report.recommendWhy` as
   `recommendationReason`. The runner side: `apps/runner/src/aom/aom-cli.ts` adds `--why`, and the role prompts that
   show `aom question … [--option]… [--recommend <n>]` (grep `apps/runner/src` and `packages/shared` role texts) say
   the options and `--recommend` are required.
5. **The creators in finding 3**: `loop-breaker.ts`, `question-flow.ts`, `conflict-attempts.ts`, `stop-loss.ts`,
   `intake.ts` (`unmapped_ticket` recommendation), `needs-split.ts` (recommendation). They write the registry option
   ids + `recommendation` + `recommendationReason`. Other creators need no change, because the registry derives their
   choices. Run the guard across the server test suite: any creator it refuses is a creator the inventory missed. Fix
   that creator, never the guard.
6. **`commands/desk.ts` `answerDeskItem`**: accept an `optionId` that is a stored option **or** an `answer` choice of
   `deskDecisionOf(item)`. This is how existing open `loop_parked` items with `options: []` answer `retry` /
   `cancel_card` / `to_ba`. Add `cardEscalationAnswered` as described above. An empty `answer` with an option id uses
   the option label (the web already sends the label).
7. **`apps/server/src/desk/decide.ts` (new) + route `POST /api/desk/:id/decide` in the desk routes**:
   `decideDeskChoice(ctx, user, itemId, { choiceId, note, passkey, release }, hooks)`. It reloads the item, computes
   `deskDecisionOf`, finds the choice (404 `unknown_choice` otherwise) and calls the **existing** function for its
   effect: `answerDeskItem`, `resolveDeskItem`, `dismissDeskItem`, the approval approve/send-back command, the QA
   pass/skip/send-back command, `decideGate`, the journey wait action, `reopenPhase`, the workstation hold relay, the CI
   run/fix-card command or the budget override. It adds no permission or passkey logic of its own. Every check stays
   in the called function. The public API and outside-key rules apply exactly as they do on the called route (pass
   `hooks.outside` through). The route uses the same auth and step-up as `/resolve`. GWP-606 will call this function
   for "the owner's word".
8. **Learning**: `onOwnerDecided` (GWP-387) already records accepted/different for the four subkinds. Generalise its
   check to `decision.recommended.by === 'ada'` and the chosen choice id, and call it from `decideDeskChoice`. The
   existing component paths keep their current calls.

### Web

1. **The three required notes become optional**: `ApprovalDeskItem` ("What is missing? (optional)", the Send back
   button is no longer disabled on an empty note), `QaDeskItem` (same), `JourneyDeskItem` ("Note (optional)", Reject
   enabled) and `PhaseDeskItem` Reopen dialog. The server default texts above fill the gap.
2. **The recommended choice is marked**: a new `components/desk/RecommendedChoice.tsx` exports
   `useRecommended(item)` and `<RecommendedLine item>`. The line says "Ada recommends: {label}. {reason}" when the
   recommendation is by `ada`, "Recommended by {asker}: …" when by `asker`, and "Recommended: …" when by `rule`. It
   uses the `data-testid="desk-recommended"` test id, and its words live in `DESK_WORDS`. `AdaRecommends` shows it in
   place of the "no recommendation" line whenever `item.decision` is set. Each renderer adds
   `data-recommended="true"` and a small "Recommended" badge to the button whose choice id is
   `decision.recommended.choiceId`. Map the ids in each component, e.g. `ResolveButtons` approve ↔ `approved`. The
   `ToolDeskItem` hard-coded "Ada recommends: approve" box goes; the shared line replaces it.
3. **Go with Ada**: `goWithAdaChoice` reads `item.decision?.recommended` when `by === 'ada'` and falls back to today's
   `ceo.recommendation.choice`. The four existing placements stay. Adding the button to other renderers is optional
   and out of scope.
4. **AnswerForm**: when `options` is empty (legacy open questions), show the server's `decision.choices` as the radio
   list (`own_judgement`, `dismiss` and the escalation ids). A text-only answer is then no longer the only path. The
   label becomes "Note (optional)". The submit sends `optionId` for `answer` choices and calls dismiss for `dismiss`.
5. **No new grouping change**: the GWP-387 `isCeoDecision` rule already keeps annotated items in Waiting on you.

### Migration of items already waiting

None needed. `decision` is derived when the item is read, from kind, subkind, stored options and live data. Open
items from before the change get the registry choices. Legacy `loop_parked`/`repeat_*`/`conflict_unresolved` items
with `options: []` answer through the registry ids (server step 6). Legacy agent questions without options get
`own_judgement` + `dismiss` (+ an optional note). The guard runs only on new appends, so it never touches stored rows
or projection rebuilds. Interceptors do not run on rebuild; the builder must confirm this in `pg-event-store.ts`
before relying on it.

## Risks

1. **Fixture churn from the guard.** About 58 server test files raise questions, and many blocking ones have
   `options: []`. Add one test helper (`twoOptions()` returning two options + `recommendation:'o1'`) and use it in
   the local `raise` helpers. Do **not** weaken the guard for tests. Budget for this: it is the bulk of the
   mechanical work.
2. **Agents asking open questions.** After this change `aom question` without two options and `--recommend` is
   refused. This is the card's requirement, but it changes every role. The refusal text must say exactly what to add.
   Update the role prompts in the same change. Questions handled entirely inside the chain (senior peer, BA) are
   refused too. This is deliberate: a question can escalate to the owner at any step.
3. **Default notes on send-back.** The builder's rework brief may now read "Sent back from the Desk without a note."
   That is the owner's choice. Check `personSendBack` and the QA thread wording.
4. **`release_signature` and `workstation_hold`** are signed on the release sheet or the computer (passkey). Their
   "approve" choice is a link or an `onWorkstation` choice, not a Desk resolve. This is not a console work-around:
   both are in the app, and the passkey rule is unchanged. `decideDeskChoice` returns 409 `decide_elsewhere` with the
   link for these, never a silent resolve.
5. **Overlap with GWP-606/608/609.** They are in the same group, so the builder takes them next, on top of this
   contract. 606 must call `decideDeskChoice` and must not re-implement dispatch. 608 quotes
   `decision.recommended` + the label. 609 reads `decision` from `GET /api/desk`.
6. **Rule defaults are a policy.** A default recommendation on `large_merge`, `approval_step` or `manual_qa` reads as
   advice. The design labels it "Recommended", not "Ada recommends", when it is a rule. **The owner approves the
   defaults table with this design.** Changing a default later is a one-line registry change.
7. **Payload size.** `decision` adds about 0.5 KB per open item. That is fine at Desk sizes; closed items get `null`.

## Acceptance criteria → design

| Acceptance criterion | Design | Test (server unless marked) |
|---|---|---|
| Every Desk item kind that asks the owner something exposes complete choices and one recommended choice with a one-line reason in the Desk API; a test lists every kind and fails if one lacks them | Registry `DESK_CHOICE_SPECS` + `deskDecisionOf` → `DeskItemDto.decision` | **`packages/shared/test/desk-choices.test.ts`**: iterates `DESK_CHOICE_SUBKINDS` ∪ every `DECISION_SUBJECTS` key ∪ every `kind`, and fails when one has fewer than `min` choices, a missing default or a reason over 200 chars / with a newline. It also fails when a `DECISION_SUBJECTS` key or an approval subkind used in `ResolveButtons`/`Desk.tsx` is missing from the registry (import the lists). **`apps/server/test/desk-choices-api.test.ts`**: one case per kind in the table. It seeds the item with the real creator where one is cheap, else the events, calls `listDesk` as the owner and asserts `decision.choices` ids and `decision.recommended {choiceId, reason, by}`. Precedence cases: Ada > asker > rule. |
| No waiting item requires free text; where a note is possible it is optional | Optional notes in the approval/QA/phase/journey schemas and `decideGate`; AnswerForm shows `decision.choices` | Server: send back an approval step, send back a QA item, reject a journey gate and reopen a phase, each **without** a note → 200, and the default text is recorded. Shared: every choice in the registry has `note !== 'required'` (the type allows no other value). Web (`ApprovalDeskItem.test.tsx`, `QaDeskItem.test.tsx`, `JourneyDeskItem.test.tsx`): Send back / Reject are enabled with an empty note and call the mutation without a comment. |
| After Ada adds a note, the item is still on the owner's Desk with all its buttons, and a button press still resolves it; tested for each item kind Ada can annotate | GWP-387 fix (done) + `decision` derived from kind, not from `ba_note`/`ceoDecision` | **`apps/server/test/desk-annotate-keeps-choices.test.ts`**: for every kind in the table (`it.each`), create the item, run `runAction desk.triage {do:'annotate'}` (and, for a held item, the triaged-passed path), then assert status `open`, `attention:'waiting'` (where it waits), the same `decision.choices` as before the note, and no `ceoDecision`. Then call `decideDeskChoice` with the recommended choice (or a non-passkey choice when that one needs a passkey) and assert the item is closed and the subject moved (card stage, journey wait, phase). Web: one test per renderer (`ResolveButtons` via `Desk` with a `large_merge` + `requirement_gap`; `ApprovalDeskItem`, `QaDeskItem`, `PhaseDeskItem`, `JourneyDeskItem`, `ToolDeskItem`, `AnswerForm`) renders an item that has `baNote` + `ceo.actionId` set and asserts all buttons are present and that clicking the recommended one calls its mutation. |
| The server refuses to create a waiting decision item without choices | `createDeskChoicesInterceptor` + the `raiseQuestion` refusal | **`apps/server/test/desk-choices-guard.test.ts`**: (a) an agent `aom question --blocking` without options → refused, with the text; (b) with one option → refused; (c) two options without `--recommend` → refused; (d) two options + recommend → accepted; (e) a `DeskItemCreated` approval with an unknown subkind → accepted (fallback Approve/Reject); (f) a blocking escalation with `options: []` and a subkind with no registry entry → refused; (g) a plain FYI alert → accepted. The interceptor unit test (pure, like `desk-decision-device.test.ts`) covers each rule. |
| No item kind needs the console; the December work-around is not needed for any waiting item | `POST /api/desk/:id/decide` dispatching to the existing commands; every registry choice has an effect | In `desk-annotate-keeps-choices.test.ts`, every choice of every kind (not only the recommended one) is called through `decideDeskChoice` on a fresh item and must either close the item / move its subject, or return the documented 409 `decide_elsewhere` with a link (`release_signature`, `workstation_hold` without relay) or 403 for a non-owner. No choice may return 400 `wrong_kind`/`use_qa_actions`/`use_approval_actions`. |
| Existing waiting items keep their buttons (constraint) | Read-time derivation, no migration | Server: seed an open `loop_parked` item and a blocking agent question with `options: []` (old shape) by appending the events with the guard bypassed (append through a bare `PgEventStore` like `eventstore.test.ts`). `listDesk` gives them `decision` (`to_ba`/`retry`/`cancel_card`; `own_judgement`/`dismiss`), and answering `retry` unblocks the card. |
| Passkey rules unchanged (constraint) | `passkey` is derived from `passkeyApproval`/`requiresPasskey`; `decideDeskChoice` calls the same functions | Server: `decideDeskChoice` on a `large_merge` that needs a passkey, without the passkey → the same refusal as `/resolve`; on `ship_release` → the same. Run the existing `desk-passkey-*`, `ceo-authority`, `desk-attention`, `desk-snooze`, `board-waiting-on-you`, `ceo-decisions` and `question-flow` suites unchanged (except the fixture helper). |

## Tests left for the tester (E2E)

One new spec (the tester's normal work, no existing spec changes): seed a `requirement_gap` (or `approval_step`)
item, have Ada annotate it (`aom ceo` / the test hook used by the GWP-387 manual check), open `/desk` as the owner and
check that the item is under Waiting on you with its buttons and the "Recommended" marker. Press the recommended
button and check that the item closes, with no console. Repeat at phone width. Browser E2E is not a merge gate for
agent shifts (ledger rulings on Chromium); the builder runs unit and server tests only.

## Build order (one card, commit after each step)

1. Shared: `desk/choices.ts` registry + schemas + `DeskItemDto.decision` + `ipc.ts recommendWhy` + event
   `recommendationReason`, with the shared list test.
2. Server read side: `desk/choices.ts` `deskDecisionOf`, `toDeskDto`, and the API test per kind.
3. Server write side: optional notes + default texts, `answerDeskItem` option acceptance + `cardEscalationAnswered`,
   the creators of finding 3, `decideDeskChoice` + route, and the annotate-per-kind test.
4. Guard: interceptor + the `raiseQuestion` refusal + the runner `--why` flag and role-prompt wording + the fixture
   helper across the server tests.
5. Web: optional notes, `RecommendedLine` + badges, AnswerForm choices, and the component tests.
