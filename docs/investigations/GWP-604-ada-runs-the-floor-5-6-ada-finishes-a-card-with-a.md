# GWP-604: Ada finishes a card with a gap only for a real device or a check that runs elsewhere

Owner's Card 71, point 4 (parent GWP-587, group ada-floor). Design for the owner's approval before the build.

## 1. The question

Ada may finish a card whose required acceptance criterion is not met only when the gap needs a real device or the check
runs elsewhere anyway. She gives the reason class and a reason in her own words. A security criterion, or a check that
never ran, first goes through the owner's Card 69 (the check run). Every such finish is recorded on the card and listed
in the daily report.

Questions for the design:

1. Where does "finish a card with a gap" happen today, and what can Ada do there?
2. How does the server know that a criterion is a security criterion, and that its check never ran?
3. What is a "Card 69 run", and what happens while Card 69 is not merged?
4. Where do the thread record and the daily-report section come from?

## 2. Findings

### 2.1 Finishing with a gap today is the `requirement_gap` Desk item (GWP-114). Ada cannot decide it

- At finalize, the reviewer's or the BA's requirement checklist (`packages/shared/src/cards/requirement-checklist.ts`,
  items `{kind, text, class, verdict: met|not_met|deferred, reason, agreement?}`) is checked by `requirementGap()` in
  `apps/server/src/commands/finalize.ts:351`. Required items that are `not_met`, or `deferred` without agreement, raise one
  Desk item `approval/requirement_gap` ("<ref> would finish without: ... Finish anyway, or keep it open?") with
  `data.missing`. `RequirementGapRaised` puts the card in `waiting` / `finalize_state='awaiting_approval'`.
- The owner decides on the Desk: `commands/desk.ts:573` calls `resolveRequirementGapIn()` (`finalize.ts:828`). "Finish
  anyway" (`approved`) files one backlog follow-up per missing item, appends `RequirementGapAccepted`, writes a thread
  note and runs `finalizeTail` (the landing checks and the merge). "Keep it open" (`rejected`) sends the card back to Build.
- Involvement (GW2-07 row 2, GWP-416): `requirement_gap` maps to the switch `finish_without`
  (`INVOLVEMENT_SUBKIND_KIND`, `packages/shared/src/ceo/involvement.ts:115`). At Check-ins and Hands-off it is `ada`, so
  `ceo/routing.ts` holds the item for Ada, and the overlay delegates the reserved key `finalize_merge`.
- **But no CEO action can decide that item.** `answer` refuses approvals ("approvals and alerts are resolved, not
  answered", `ceo/actions.ts:146`). `resolve-notice` only takes alerts (`actions.ts:531`). `triage` refuses to dismiss an
  approval (`heldTriageRefusal`). Ada can only annotate it with a recommendation ("Finish anyway"; see
  `apps/server/test/desk-ceo-annotated.test.ts`). The hold runs out after `INVOLVEMENT_HOLD_MINUTES` (120), then the
  owner decides. So at Hands-off a card with any gap waits for the owner today. That breaks the parent's acceptance
  ("intake to merged without the owner").
- The compensation side is already there: `MERGE_MATTERS` in `ceo/compensation.ts:29` contains `finish_without`, so a
  decision recorded under that matter already offers "Correct this" as a revert card.

So this card adds the missing action: Ada decides a `requirement_gap` item herself, under the rules of this card.

### 2.2 `accept.ts` and `criterionStatus` are not the finish path

- `ceo/accept.ts` is the owner's "Do it" on a CEO recommendation. It is untouched. It runs the action again (with
  `force`), so the refusals of the new action also hold when the owner accepts Ada's recommendation.
- `criterionStatus` in `apps/runner/src/review/run.ts:204` belongs to the **pull-request review** (the reviewer's
  `criteria` section, rendered in the posted review body by `renderAssessment`). It does not feed card finalize. The card
  asks for it to tell "never ran" from "failed", so it is in scope (section 4.7), but it is not part of the gate.
- Today a "never ran" criterion has no place in either model. In the checklist, an agent writes `not_met` with a reason
  such as "E2E not run". In the PR review, "not run" falls into `unclear`.

### 2.3 Card 69 is not merged and has no run record yet

The owner's Card 69 is GWP-585 (cancelled at spec, split into "Merge check 1/5" to "5/5", GWP-591 to GWP-595). GWP-591
(the merge-check service and sealed test box) waits at the design gate. GWP-593 ("agents run named test files of their
card through the service") is the part an agent uses to run a check. None of them is merged, and no run table or run id
exists on `development`. The card's constraint decides what to do: "if it is not merged yet, the security and never-ran
path must refuse rather than skip". So this card builds against a small lookup port that refuses while nothing provides
it (section 4.4). Card 69 plugs in later.

### 2.4 Daily report

`postCeoReport()` (`ceo/report.ts:114`) writes the "## What I did" section **on the server** from the operator log
(`placeOperatorSection`), so Ada cannot leave it out. The fallback report (`renderCeoReportFallback`) has it too. The new
section follows that pattern.

## 3. Options

### 3.1 Where Ada's finish happens

| Option | For | Against |
| --- | --- | --- |
| **A. New CEO action `finish-with-gap` that decides the held `requirement_gap` item (recommended)** | Reuses the GWP-114 mechanics (`resolveRequirementGapIn`: follow-ups, landing checks, finalizeTail). One place for the rules. Policy, involvement and audit go through the engine as every action does | A new action class, CLI word and prompt line |
| B. Let `answer` or `resolve-notice` take `requirement_gap` | No new verb | Those actions have no fields for the reason class, reason or run. The rules would sit inside a generic action |
| C. Move the card past Finalize (`move`) | None | It skips the checklist gate entirely, which is a bypass |

### 3.2 How a criterion is marked "security" (owner decides)

| Option | For | Against |
| --- | --- | --- |
| a. Only a tag the BA writes in the card (`[security]`) | Explicit | Old cards have no tag. A missed tag skips the check run (fails open) |
| b. Only a flag the reviewer or BA sets in the checklist (`security: true`) | Judged per item | Agent text. A missing flag fails open |
| c. Only words in the criterion text, checked by the server | No agent can avoid it | Misses some (a criterion about "the owner's rights" may not use a listed word) and catches some it should not |
| **d. Any one of them makes it security; none of them can remove it (recommended)** | Fails closed. Same rule as `effectiveClass` for optional items: an agent can make the gate stricter, never looser | More items need a check run (a false positive costs one run, never a skipped check) |

Recommendation d: `isSecurityItem(item) = item.security === true || SECURITY_WORDING.test(item.text)`. The card tag
`[security]` matches the word list, so option a is included. The word list (owner may edit it):
`security, secure, secret(s), credential(s), token(s), password(s), passkey, auth, authentication, authori[sz]ation,
permission(s), privilege(s), rights, access control, owner only, owner's, sandbox, escape, injection, xss, csrf, ssrf,
encrypt*, signature, signing, vulnerab*, exploit, leak*, untrusted, redact*, mask*`.

### 3.3 How "never ran" is known

| Option | For | Against |
| --- | --- | --- |
| a. New checklist verdict `not_run` | Clean | Version skew: an older server's event schema rejects the new enum value, and a newer runner's checklist would refuse the review or finalize report |
| **b. Optional flag `neverRan` on the checklist item, plus fail-closed rules (recommended)** | Wire-compatible both ways (zod objects drop unknown keys on an older server). Rules only widen | The flag is agent text, so the server also reads the wording |

Recommendation b: `isNeverRan(item) = item.neverRan === true || item.verdict === 'deferred' || NEVER_RAN_WORDING.test(item.reason)`.
`NEVER_RAN_WORDING`: `never ran | not run | did not run | didn't run | was not run | not (been )?(tested|verified|checked|exercised) |
untested | unverified | could not (run|test|verify) | skipped | no (test|check|run)`. A `deferred` item was not delivered, so
its check did not run either. Ada's own parameter `neverRan: true` can also mark an item, but can never unmark it.

Consequence for the owner: almost every "needs a real device" gap is also a check that never ran. Under requirement 2
it needs a Card 69 run first. Until Card 69 is merged, Ada can therefore finish with a gap only on items whose check
**ran and failed** and that are not security. Everything else stays with "Keep it open", or her recommendation goes to
the owner. That is what the card asks for ("refuse rather than skip"). Section 6, question 2 asks the owner to confirm it.

## 4. Design

### 4.1 Shared types (`packages/shared/src/cards/requirement-checklist.ts`)

```ts
// checklist item: two optional flags (older servers drop them; older runners never send them)
export const ChecklistItemSchema = z.object({
  ...,
  /** The reviewer or BA marks a security criterion (only makes the gate stricter). */
  security: z.boolean().optional(),
  /** No test, run or manual check exercised this item (only makes the gate stricter). */
  neverRan: z.boolean().optional(),
});

export const GAP_REASON_CLASSES = ['real_device', 'runs_elsewhere'] as const;
export const GapReasonClass = z.enum(GAP_REASON_CLASSES);
export const GAP_REASON_LABEL: Record<GapReasonClass, string> = {
  real_device: 'needs a real device',
  runs_elsewhere: 'runs elsewhere anyway',
};
export const SECURITY_WORDING = /.../i;      // section 3.2
export const NEVER_RAN_WORDING = /.../i;     // section 3.3
export const isSecurityItem = (i: ChecklistItem): boolean => ...;
export const isNeverRan = (i: ChecklistItem): boolean => ...;

/** One gap Ada finishes with, per missing item (1-based index into the Desk item's `missing`). */
export const GapFinishSchema = z.object({
  item: z.number().int().min(1).max(60),
  reasonClass: GapReasonClass,
  reason: z.string().trim().min(10).max(1000),
  neverRan: z.boolean().optional(),
  checkRun: z.string().trim().min(1).max(64).optional(),
});
```

`FinishWithGapParamsSchema` goes in `packages/shared/src/ceo/ipc.ts`, next to `ApproveRecipeParamsSchema`:
`{ item: uuid, decision: 'finish' | 'keep_open', gaps: GapFinishSchema[] (preprocess: a JSON string is parsed, so
'--gaps <json>' works through today's flat flag parsing without a runner change), note?: string(max 2000) }`.

Add `'finish-with-gap'` to `CEO_ACTIONS`.

### 4.2 Policy: the existing gate only, no bypass

- New action class `card.finish_with_gap` in `ACTION_CLASSES`, with a `CLASS_LABEL` ("Finish a card without a requirement
  (a real device or a check that runs elsewhere)") and default `recommend` in the default policy.
- `INVOLVEMENT_CLASS_KIND['card.finish_with_gap'] = 'finish_without'`. The existing overlay then sets it to `decide` when
  the owner's switch "Finish without a requirement" is Ada's (Check-ins, Hands-off), and to `recommend` otherwise.
- `prepare` uses the pattern of `routed()` in `ceo/actions12.ts`:
  `involvementRoute(stored, 'approval', 'requirement_gap', { addresseeIsOwner: true })`. Route `ada` means
  `deskMode: 'decide'` and `reservedKey: null` (the overlay delegates `finalize_merge`). Otherwise it is `recommend`
  with `ownerKeeps: 'finish_without'` and `reservedKey: 'finalize_merge'`. `involvement: { matter: 'finish_without',
  basis: switchBasis(stored, 'finish_without') }`, so "Decided for you" and "Correct this" (revert card) work unchanged.
- `undoable: false` (the merge lands), so `goWithRecommendations` and `irreversible` behave as for other merges.
- `operatorGate` is unchanged. The held `requirement_gap` item already wakes Ada, so no new operator kind is needed.
- Untrusted text: the reason class is a closed enum, and the server computes the security and never-ran checks from the
  stored checklist and the card text. Text in a card, ticket or agent output can make an item stricter (a word, a flag),
  never looser. A wake triggered by outside text keeps the engine's `untrustedOrigin` handling unchanged.

### 4.3 The action `finish-with-gap` (new, `apps/server/src/ceo/actions13.ts`, registered like actions12)

`aom ceo act finish-with-gap --item <deskItemId> --decision finish --gaps '[{"item":1,"reasonClass":"real_device","reason":"...","checkRun":"<id>"}]' --note "..." --reason "..." --confidence 0.9`
(`--decision keep_open --note "<why>"` sends the card back to Build.)

`prepare` refuses, in this order, with the exact reason in the message (`auditRefusals: true`):

1. The item is not `approval/requirement_gap` of this organization, is not open, or the card no longer waits on it
   (`cards.finalize_desk_item_id = item.id AND finalize_state = 'awaiting_approval'`).
2. `decision = keep_open`: no further rule (a note of at least 3 characters).
3. `decision = finish`: `gaps` must name every item of `item.data.missing` exactly once (index 1..n). Otherwise refused,
   naming the items without a gap entry, and any index used twice or out of range.
4. **AC1.** For each gap, `reasonClass` must be `real_device` or `runs_elsewhere`. Any other value is refused with
   "a gap may only be finished when it needs a real device or the check runs elsewhere anyway". The reason must be 10
   to 1000 characters and must not be the item's finalize reason copied (normalised compare: her own words).
5. **AC2.** For each gap where `isSecurityItem(item)` or `isNeverRan(item)` (or the gap's `neverRan: true`):
   - `checkRun` is required.
   - `ctx.services.checkRuns` is missing (Card 69 not merged): refused with "the check run (Card 69) is not available
     on this server yet, so a security criterion or a check that never ran cannot be finished with a gap; keep it open
     or leave it for the owner". **Never skipped.**
   - `checkRuns.find(db, orgId, runId)` must return a run with `cardId = card.id` and a finished status `passed` or
     `failed` (`error`, `cancelled`, `queued` and `running` mean the check did not run). It must have finished after the
     gap item was raised (`finishedAt > item.created_at`), and when both are known it must be at the card's head
     (`run.headSha = cards.head_sha`). Otherwise it is refused, naming the reason.
6. The rest are the usual engine rules (policy, paused project, limits).

`execute` runs one `withAppendTx`, with `SELECT ... FOR UPDATE` on the item (still open, else `already_closed`):

- Close the item: `DeskItemResolved` with `resolution: approved | rejected` and `by: ceoBy(env)`. It uses the event
  `ceo/actions.ts` already uses, not `closeDeskItemIn` (which writes a user actor).
- Call `resolveRequirementGapIn` after a small refactor: a `decider` parameter (`{kind:'owner', user}` or
  `{kind:'ceo', agentId, agentName, owner}`) and an optional `gaps` list. The owner's Desk path passes
  `{kind:'owner'}` and behaves exactly as today.
- After the transaction, when it returns a workstation: `ctx.services.gateway.deliverPending(ws)`, as `afterClose` does
  in `commands/desk.ts:782`. Then `dispatcher.trigger()`.

### 4.4 Card 69 port (`apps/server/src/ceo/check-runs.ts`, new)

```ts
export interface CheckRunRecord {
  id: string; cardId: string;
  status: 'queued' | 'running' | 'passed' | 'failed' | 'error' | 'cancelled';
  headSha: string | null; finishedAt: Date | null;
}
export interface CheckRunLookup { find(db: Queryable, orgId: string, runId: string): Promise<CheckRunRecord | null> }
```

`ctx.services.checkRuns?: CheckRunLookup` stays unset in production until Card 69 provides it. Tests inject a fake. Card 69
(GWP-593, or wherever its runs are stored) implements `find` on its run table and wires the service. That card's brief
needs this line (handoff note to the BA). Starting a check run is Card 69's verb, not this card's.

### 4.5 Record on the card (AC3)

- `RequirementGapAccepted` (`packages/shared/src/events/testing.ts:270`) gets optional fields, so older events still parse:
  `decidedBy?: { kind: 'owner' | 'ceo', agentId?: Id }`. Each item also gets `gapId?: Id`, `reasonClass?`,
  `reasonText?: string(max 1000)`, `security?: boolean`, `neverRan?: boolean`, `checkRun?: { id, status }`. The owner's
  path fills `gapId`, `security` and `neverRan` (no reason class: the owner is not bound by these rules).
- Thread note (`cardMessage`, kind `system`, with `data.gaps`), one line per item:
  `Ada finished GWP-12 with a gap.`
  `- [acceptance criterion] <text>: needs a real device. <reason text>. Check run <id>: failed.`
  `- [acceptance criterion] <text>: runs elsewhere anyway. <reason text>. No check run (its check ran, not security).`
  `Follow-ups on the backlog: ...` (as today).
- The backlog follow-up description also carries the reason class, the reason text and the run id.

### 4.6 Daily report (AC4)

- Migration (next free number, at the time of writing 3070) `card_gap_finishes`:
  `id uuid PK (= gapId), org_id, project_id, card_id, desk_item_id, item_kind, item_text, reason_class NULL
  CHECK IN ('real_device','runs_elsewhere'), reason text, security bool, never_ran bool, check_run_id text NULL,
  check_run_status text NULL, decided_by text CHECK IN ('owner','ceo'), decided_by_agent_id uuid NULL,
  backlog_item_id uuid NULL, created_at timestamptz`, index `(org_id, created_at)`.
  The projection `RequirementGapAccepted` in `apps/server/src/projections/testing.ts:280` inserts one row per item with
  `gapId` (`ON CONFLICT DO NOTHING`). Old events without `gapId` add nothing.
- `gapFinishesOfPeriod(db, orgId, since)` in a new `apps/server/src/ceo/gap-report.ts` joins cards (ref, title, status).
- A pure `renderGapSection(entries)` in `packages/shared/src/ceo/gap-report.ts`:
  `## Finished with a gap`, then one line per item:
  `- GWP-12 (title): "<criterion>": needs a real device. <reason>. Check run <id> (failed). Decided by Ada.`
  An owner entry ends with `Decided by you.` and shows the finalize reason. With no entries the section stays and reads
  `No card was finished with a gap in the last 24 hours.`
- `postCeoReport` adds it after "What I did", before "Decided for you" (generalise `placeOperatorSection` into
  `placeServerSections`). `renderCeoReportFallback` adds it after the operator section. `data.ceo.gapFinishes` carries
  the entries, and the mail text gets the section (same string as the Desk item).
- Window: the same 24 hours the operator section uses (`now - 86_400_000`).
- `ceo/brief.ts` (report task, line ~349): one sentence saying the server adds "What I did" and "Finished with a gap"
  itself, so Ada does not write them.

### 4.7 Runner: "never ran" vs "failed" in the PR review (`apps/runner/src/review/run.ts`)

- Export `criterionStatus` and make it return `{ status: 'met' | 'not_met' | 'unclear', neverRan: boolean }`:
  - `met` → met.
  - `not_met`, `unmet`, `failed`, `fails` → not_met, neverRan false.
  - `not_run`, `never_ran`, `did_not_run`, `not_tested`, `untested`, `not_checked`, `unchecked`, `unverified`,
    `skipped`, `could_not_run` → `unclear`, neverRan **true**.
  - Anything else → unclear, neverRan false.
- `ReviewerCriterionSchema` and the assessment criterion get optional `neverRan: z.boolean().optional()`. The wire enum
  stays the same, so an older server drops the field instead of rejecting the run.
- `renderAssessment`: an entry with `neverRan` reads `Unclear (never ran)`.
- `review/instructions.ts`: the status line says to use `not_run` when nothing could check the criterion.

### 4.8 Prompts

- `packages/shared/src/prompt/ceo.ts` (action list): one line for `finish-with-gap` with its rules. Ada must not finish
  a gap with any other reason class, and a security or never-ran item needs a Card 69 run first.
- Reviewer and BA checklist text (`packages/shared/src/roles/builtin.ts:83`, `:195`, `apps/runner/src/aom/aom-cli.ts:595`,
  `apps/runner/src/shifts/review-report-rules.ts:11`, `apps/runner/src/shifts/supervisor.ts:8334`): the two optional
  flags `security` and `neverRan`. If the role prompts carry a version, bump it and update the golden tests that pin it.

## 5. Acceptance criteria, design and tests

| AC | Design | Test (builder writes; server tests need Postgres, see note) |
| --- | --- | --- |
| 1. Refused unless reason class is real device / runs elsewhere and a reason is given | 4.3 rules 3–4 (enum, length, not copied, every missing item covered) | `apps/server/test/ceo-finish-with-gap.test.ts`: other class refused; empty or copied reason refused; missing item uncovered refused; valid real_device and runs_elsewhere accepted (a failed, non-security item, no run) |
| 2. Security or never-ran refused until a Card 69 run is recorded | 4.2/4.3 rule 5, 4.4 port | same file: security by wording, by flag, never-ran by `deferred`, by wording, by flag → refused without `checkRun`; refused with no `checkRuns` service (Card 69 absent, the message names it); refused for another card's run, a `running` or `error` run, a run older than the gap item; accepted with a fake finished run. Plus the owner accepting Ada's recommendation still gets the refusal |
| 3. Thread shows criterion, class, reason, run | 4.5 | same file: after finish, the card's messages hold one line per item with all four parts; `RequirementGapAccepted` payload carries them; the card is finalizing (`finalize.execute` queued) |
| 4. Daily report section; empty when none | 4.6 | `apps/server/test/ceo-report-gaps.test.ts`: two cards finished with gaps (one by Ada, one by the owner) appear with gap and reason; a day without any shows the heading and the empty line; fallback report has it too. Pure tests of `renderGapSection`, `isSecurityItem`, `isNeverRan` in `packages/shared/test/` |
| Runner (test plan) | 4.7 | `apps/runner/test/review-criterion-status.test.ts`: `not met` / `failed` → not_met; `never ran` / `not tested` / `skipped` → unclear + neverRan; `met`; junk → unclear |
| Gate unchanged | 4.2 | involvement tests: at Hands-on and with the switch at "Ask me" the action is a recommendation (`ownerKeeps`); at Check-ins it is decided; `involvementGovernedRows` golden updated for the new class row |

Existing behaviour to keep (regression): `requirement-gate.test.ts` and `desk-ceo-annotated.test.ts` (the owner's Finish
anyway and Keep it open, unchanged apart from the new optional event fields).

Note: the server tests use the test database. Run them only where it is available, and name in the handoff anything left
for the testers.

## 6. Risks and open points for the owner

1. **Security marking (decide):** option d (any of tag, flag or word list; nothing can remove it). Please confirm or edit
   the word list in 3.2.
2. **Until Card 69 lands:** most "needs a real device" gaps are also never-ran checks, so Ada cannot finish them until
   Card 69 provides runs. Those cards wait for "Keep it open" or for the owner. This follows the card's "refuse rather
   than skip". Confirm, or allow `real_device` gaps whose check never ran without a run (that would change requirement 2).
3. Card 69 has to wire `ctx.services.checkRuns` (4.4). The BA should add that line to GWP-593's brief (or the card that
   stores the runs). No build dependency is recorded, because this card refuses safely without it.
4. Overlap: GWP-601, GWP-602 and GWP-605 also touch `ceo/actions*` and the operator code. This design adds a new
   `actions13.ts` and one row in the action registry, to keep merges small.
5. Version skew: all new wire fields are optional, and the enums do not change. An older runner sends no flags, and the
   server's wording rules still apply. An older server drops the new fields.
6. Web: no screen change is needed. The thread note and the report are text. A structured gap view on the card can be
   a follow-up.
