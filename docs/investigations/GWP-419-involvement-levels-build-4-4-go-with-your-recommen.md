# GWP-419 Involvement levels, build 4/4: "Go with your recommendations" and the "Decided for you" report

Design source: `docs/design/v2/GW2-07-INVOLVEMENT-LEVELS.md` (GW2-07), sections 4.1, 4.2, 4.3 and 13. This card builds on GWP-416 (build 1/4), which has landed (`c1fc4cbf7`). Section 9 records the review of this design against the landed code (2026-12-21); the places it changed are marked **(revised)**.

## 1. Question

1. When "Go with your recommendations" is on, how does a decision that would wait for the owner, and that Ada has a recommendation for, get taken at once? It must stay within the level and the switches, and it must never take an owner-reserved, always-yours, outside-text, limit-reached or irreversible decision.
2. How does Ada's daily report get a "Decided for you" section (what, why, chip, **Correct this**, **Show the change**) in the Desk block, the e-mail and the fallback text, built from the GWP-416 decision records?
3. How does **Correct this** become an owner rule that Ada follows next time, through the existing rule store and with a test?

## 2. Findings (code read on 2026-12-20, re-checked on 2026-12-21 against `c1fc4cbf7`)

### 2.1 Where a recommendation is made today

- **`evaluatePolicy`** (`packages/shared/src/ceo/policy.ts:448`) calls `evaluateBase` (`:460`). It stops at the **first** cause, in this order: `never` (HARD_NEVER, unknown class, class mode never, desk mode never), then `mode`, `desk`, `reserved`, `untrusted`, `confidence`, `evidence`, `limit`. GWP-416 did not change this order. So a "lift" cannot simply turn a `mode` verdict into `allow`: the checks after it (reserved, untrusted, limit) must still run.
- **`runAction`** (`apps/server/src/ceo/engine.ts`) is the only gateway. It builds `policyInput(deskMode)` and calls `evaluatePolicy(env.ceo.policy, …)`. A `recommend` verdict creates a `ceo_recommendation` Desk item (`recommendEvents`), or calls the action's own `def.recommend`. An `allow` verdict executes the action, audits `CeoActionTaken` (with the `inverse` when there is one), writes the GWP-416 `InvolvementDecisionTaken` when the stored policy would have held it back, and adds `reviewEvents`: an informational `ceo_decision` Desk item for `REVIEWED_CLASSES` and for reserved matters.
- **`recommendOnItem`** (`aom ceo recommend --item`) puts advice on an existing owner Desk item. It has no policy check. This is the other way Ada "has a recommendation" for something that waits for the owner.
- Whether an action can be undone is known only **after** it runs (`Executed.inverse`). No action declares it beforehand, so 4.3 ("never lift an irreversible decision") needs a new static declaration.
- `genericLimit` already blocks a repeat on the same subject for a day after the owner undid it (cause `limit`).

### 2.2 The decision points the card names

- **`commands/approval.ts` `decide`** is the owner's own path for approval steps. GWP-416 added the CEO action `approve-step` (`ceo/actions10.ts`), which goes through `runAction`. The switch therefore reaches approval steps through the engine. `decide` needs no change in this card. In practice the switch never takes an approval step: `approve-step` stores no inverse (an approval cannot be undone, GW2-07 4.3), and a step whose switch is "Ask me" is kept by the owner (section 4.1 below).
- **`ownerPendingAction` / `ownerPendingSweep`** (`packages/shared/src/review/owner-pending.ts`, `apps/server/src/commands/owner-pending.ts`) are **reminder timers** for review-workflow items. They never decide and carry no recommendation. Their three kinds are:
  - `over_cap_spend`: spending, always yours (GW2-07 5).
  - `second_timeout`: the PR review timed out twice. GWP-416 routes this to Ada as a section 3 matter.
  - `manual_trigger`: a person's own request to start a review.

  **No change.** The report says so, so the reviewer does not look for one.

### 2.3 The daily report today

- `postCeoReport` (`apps/server/src/ceo/report.ts`) writes the `alert/ceo_report` Desk item. `data.ceo.actions` holds every CEO action of the last 24 hours (decided **and** recommended), with `undoable` and `correctable`. `queries/desk.ts` maps it to `DeskItemDto.ceoReport`. `DeskCeo.tsx` `CeoReportBody` renders it as "The last 24 hours (N)", with Undo and Correct.
- `renderCeoReportFallback` writes "## Decisions the CEO took in the last 24 hours" with `- <class label>: <subject>`.
- `sendReportMail` → `ceoReportMail` (`mail/ceo.ts`) sends **Ada's own text** (plus the backlog lines) as one quote block. The structured actions are not in the mail.
- Ada writes her report from `REVIEW_HEADINGS` (`ceo/brief.ts`). Heading 2 is "Decisions I took (each with its reason; the server adds the Undo links)".
- "Since the last report": the report covers a fixed window of 24 hours. `BacklogSuggestionsReported` already shows the "mark what was reported" pattern.
- GWP-416 did not touch `report.ts`, `mail/ceo.ts` or `queries/desk.ts`: nothing reads `involvement_decisions` yet.

### 2.4 Corrections and owner rules today

- **`recordCorrection`** (`apps/server/src/ceo/corrections.ts`, route used by `CorrectDialog` → `useCorrectCeo`) is the correction entry point. It is used from the chat, the Activity tab, the Desk and the daily report. It does three things:
  - It writes an **active `correction` memory** (`addMemoryIn`, `ceo_memories`, scope `class:<cls>`, confidence 1.0).
  - It appends `CeoCorrected` (`actionId`, `deskItemId`, `rule`, `memoryId`, `remedy`, `redo`).
  - It runs the remedy: `undo` (`undoCeoAction`) or `redo` (`runAction` with `force`, after undoing the original).
- **`ownerRules`** (`ceo/brief.ts`) puts `relevantMemories` into every brief: **active corrections first** (up to 15), under "Corrections are how the owner runs this organization. Follow them over anything else you infer."
- `addOwnerRule` (`memory.ts`) writes a `kind: 'rule'` memory into the **same** `ceo_memories` store. GW2-07 4.2 names the correction memory ("today's `CeoCorrected` and correction memory"). **This card uses `recordCorrection`, which is the existing owner-rule mechanism, and adds no store.** `addOwnerRule` is not needed.
- `correctCeoDecision` (`ceo/decisions.ts`) is the older Desk `ceo_decision` path (memory plus a BA review). It stays as it is.

### 2.5 "Show the change" targets

- `GET /api/cards/:id/diff` (`routes/approval.ts`, `cardDiff`) returns the stored diff (`card_diffs`, one per card, with `sha`). The web reads it through `useCardDiff` and shows it with `DiffView` (`ApprovalReview.tsx`).
- Web routes exist for `/cards/:ref`, `/desk/:id` and `/org/ceo`.
- GWP-416's `InvolvementDecisionTaken.change` is `{ kind: 'card_diff' | 'commit' | 'pull_request' | 'design_report', cardId?, sha?, url? }` (column `change jsonb`). The landed writers: `approve-step` (design_report or card_diff with the approval sha), the merge-gate waiver in `commands/finalize.ts` `involvementMergeDecision` (card_diff, **no sha**, **no actionId**), and the report-only notices in `ceo/routing.ts` (no change).

### 2.6 What GWP-416 landed (re-check, 2026-12-21)

- `packages/shared/src/ceo/involvement.ts`: `involvementOf`, `effectiveSwitch`, `switchBasis`, `isHandsOn`, `applyInvolvement`, `involvementRoute`, `involvementReservedKey`, `ALWAYS_YOURS_RESERVED`, `NEVER_ADA_DESK_LEVELS`, `SECTION3_SUBKINDS`, `REPORT_ONLY_SUBKINDS`, `changeLevel`, `involvementLoosening`. **The class/desk overlay is inline** in `applyInvolvement` (the `setClass` / `setDesk` calls). The sub-kind switches (environment_problem, stop_loss/tester_loop, requirement_gap, recipe_approval, deploy_release, approval_step, devops) are inline in `involvementRoute`.
- `involvement-schema.ts`: `Involvement.goWithRecommendations: boolean` (default false; preset true at Hands-off, false at Check-ins and Hands-on).
- `makeEnv`: `ceo.policy` = effective, `ceo.storedPolicy` = stored (`state.ts`: `storedPolicy?: CeoPolicy`, optional).
- Table `involvement_decisions` (migration `3057_involvement.sql`) with `section` CHECK ('decided','handled'), `matter` free text, `basis` **CHECK ('level','switch','go_with_recommendations','handover')**, `level`, `what`, `why`, `subject jsonb`, `action_id`, `desk_item_id`, `change jsonb`, `reversible`, `created_at`. The event's `basis` is a closed zod enum with the same four values. `Prepared.involvement.basis` has the same four.
- The engine emitter `involvementDecisionEvent` runs in `runAction` after a decided action, when `prepared.involvement` is set **or** `heldBack` (the stored policy, evaluated with the stored desk mode, would not have allowed it). `heldBack` requires `stored !== env.ceo.policy`, and `applyInvolvement` returns the **same object** at default Hands-on, so at Hands-on nothing is emitted by `heldBack`.
- Route guards that return `deskMode: 'recommend'` when the switch is the owner's: **only** `approve-step` and `approve-devops` (`ceo/actions10.ts`). Environment problems, stop-loss, tester loops, requirement gaps, recipe approvals and release-to-test are routed at **item creation** (`ceo/routing.ts`: held for Ada or left on the owner's Desk); an item left on the owner's Desk is answered through `answer` / `triage` / `resolve`, whose `deskMode` comes from the desk table (`deskMode(env.ceo.policy, …)`), usually `recommend` (cause `desk`, liftable).
- "Handled" rows: `ceo/routing.ts` `reportOnlyEvents` writes `section: 'handled'`, `basis: 'level'`, `matter: section3:<sub-kind>`, `subject.kind: 'desk_item'` for the report-only notices.

## 3. Options compared

**A. Where the switch acts.**
- (a) Inside `evaluatePolicy`, with explicit inputs (flag, irreversible, owner-kept, corrected-but-not-cited). It is pure, it is the one place every CEO action passes, and it can be unit-tested exhaustively.
- (b) At each decision point (approval, Desk answer, DevOps, …). That spreads the rule and misses actions.
- **Chosen: (a)**, as GW2-07 4.1 and the 6 table say ("one flag read in `evaluatePolicy`").

**B. How a switch at "Ask me" is kept from being lifted.** The GWP-416 overlay turns an "Ask me" switch into class mode `recommend` (cause `mode`) or desk mode `recommend` (cause `desk`); the approve-step and approve-devops guards return `deskMode: 'recommend'` (cause `desk`); and a sub-kind switch at "Ask me" leaves the item on the owner's Desk, where an `answer` gets the table's `recommend` (cause `desk`). All are causes the switch lifts.
- (a) Read the effective switch in the shared code: a pure `askMeKindOf(policy, cls, item?)` covering the class/desk overlay **and** the sub-kind switches, plus `prepared.ownerKeeps` from the route guards. A lift is blocked when either is set.
- (b) Give "Ask me" its own cause. That changes the audit enum and the inline confirmation cards.
- **Chosen: (a).** GW2-07 4.1 and scenario (b) require that "Ask me" is never lifted, and the input is explicit. At Hands-on every switch is "Ask me", so the switch there lifts only what no switch governs (plain Desk answers, triage, agent and model changes, and so on). That is the stricter reading of "within what the level and switches allow" (card requirement 1).

**C. Irreversibility.**
- (a) A static `undoable` on each `ActionDef` (a boolean or a function of params and prepared). An absent value means irreversible. A test makes every action declare it.
- (b) Infer it from history. That is unreliable.
- **Chosen: (a).**

**D. What "follows the rule next time" means in a test.** Ada is a model, so only the server side can be tested.
- (a) Brief only: assert that the rule is in the brief. This is weak, because nothing stops a repeat.
- (b) Brief plus a guard: after the owner corrected a decision of class C (an active correction memory with that class), a later **lift** on class C needs the call to cite that correction (`memory:<id>` in `--evidence`). Without the cite it stays a recommendation that waits, and the reason names the correction. With the cite it is taken.
- **Chosen: (b).** It needs no new store (it reads `ceo_memories`). It touches only lifts, so no existing behaviour changes. It makes the repeat test deterministic.

**E. Source of the report section.**
- (a) Only the `involvement_decisions` rows from GWP-416, with "reported" marking. A Hands-on org would then show nothing for decisions Ada already takes today on the owner's behalf (answers, reviewed classes, delegated reserved matters).
- (b) Those rows plus `ceo_actions`, merged. That gives two sources and duplicates.
- (c) **Extend the GWP-416 engine emitter** so that every "would have asked you" decision writes a row. These are the decisions `reviewEvents` already covers: `REVIEWED_CLASSES`, or a reserved key, recorded with basis `policy`. The table is then the single source, and "since the last report" is exact.
- **Chosen: (c).**

**F. Scope of "Correct this"** (planner point 1). GW2-07 4.2 has three choices, and all three save the rule. Two of them are today's remedies of `recordCorrection` (`undo`, `redo`), so they cost one parameter each. **Chosen: all three.**
- "Undo it": only when the action has an inverse and is not undone.
- "Do this instead: …": only for answered Desk questions, from the item's other options.
- "Just remember for next time": always.

The compensating offers of 4.3 (a revert card, "Release the previous version again", "Hire again") are new mechanisms. They are **out of scope** and go to the backlog. The "Can't be undone" chip and the 4.3 lead text are in scope.

**G. "Handled by the team"** (planner point 2). GWP-416 closes the report-only notices at once and writes `section: 'handled'` rows for them (2.6). Without this section those notices vanish from the owner's view entirely. **Chosen: in scope, minimal.** One line per entry, "Show the change" when there is a target, no "Correct this", and "and N more (…)" past 10.

**H. "Show the change" on every entry.** GW2-07 4.2 shows it "for code decisions", and scenario (b) shows none for a cancel. Card acceptance criterion 3 says "each entry has 'Correct this' and 'Show the change'", and requirement 4 says "the card, approval, merge or setting". **Chosen:**
- A code decision (`change` set) opens the diff at the decided commit, or the PR.
- Any other decision with a subject gets "Show the change" too, and it opens what changed: the card, the Desk item or Settings.
- An entry with no subject has no link.

This meets the card's acceptance criteria and keeps the GW2-07 behaviour for code.

## 4. Design

### 4.1 Shared: the lift in `evaluatePolicy` (`packages/shared/src/ceo/policy.ts`)

```ts
export interface PolicyInput {
  // … existing fields …
  /** "Go with your recommendations" applies to this call (the engine sets it; off for owner turns, force and recommendOnly). */
  goWithRecommendations?: boolean;
  /** The action cannot be undone (no inverse): never lifted (GW2-07 4.3). */
  irreversible?: boolean;
  /** A switch at "Ask me" (or an involvement route to the owner) keeps this for the owner: never lifted. */
  ownerKeeps?: string | null;
  /** The owner corrected this kind of decision and the call does not cite the correction: never lifted (text for the reason). */
  correctedUncited?: string | null;
}
export interface PolicyVerdict {
  // … existing …
  /** The recommendation cause "Go with your recommendations" lifted (the decision is taken for the owner). */
  lifted?: 'mode' | 'desk' | 'confidence' | 'evidence';
}
export const LIFTABLE_CAUSES = ['mode', 'desk', 'confidence', 'evidence'] as const;
```

- `evaluateBase(policy, cls, input, skip = new Set<cause>())`: each of the four liftable checks is guarded by `!skip.has(cause)`. Nothing else changes, so the existing tests stay green.
- `evaluatePolicy`:
  1. Compute `v = evaluateBase(...)` as today.
  2. If `input.goWithRecommendations && v.verdict === 'recommend' && LIFTABLE_CAUSES.includes(v.cause) && !input.irreversible && !input.ownerKeeps && !input.correctedUncited`, compute `w = evaluateBase(policy, cls, input, new Set(LIFTABLE_CAUSES))`.
     - If `w.verdict === 'allow'`, return `{ verdict: 'allow', reason: 'You asked me to go with my recommendations', lifted: v.cause }`.
     - Otherwise return `w`. It is then a `reserved`, `untrusted` or `limit` recommendation, or a deny, which is the true reason.
  3. When the lift is blocked by `irreversible`, `ownerKeeps` or `correctedUncited`, keep `v` but append the blocker to `v.reason`. Examples: "; go with your recommendations does not apply: this can't be undone", "…: you keep '<switch label>'", "…: you corrected this kind of decision (memory:<id>), cite it to act".
  4. Then apply today's inline rule (`origin.kind === 'owner'`).
- `never`, `HARD_NEVER`, the unknown class, the class or desk mode `never`, `reserved`, `untrusted` and `limit` are never in the skip set. They cannot be lifted, whatever the inputs.

**(revised)** New pure helper in `packages/shared/src/ceo/involvement.ts`. The overlay is inline in `applyInvolvement` and the sub-kind switches are inline in `involvementRoute`; extract both into constants and make the three functions read the same constants:

```ts
/** Class and desk keys the overlay sets from a switch (today the setClass/setDesk calls in applyInvolvement). */
export const INVOLVEMENT_CLASS_KIND: Readonly<Record<string, InvolvementKind>> = {
  'card.cancel': 'card_cancel', 'agent.retire': 'hiring', 'devops.approve': 'devops_outside',
};
export const INVOLVEMENT_DESK_KIND: Readonly<Record<string, InvolvementKind>> = {
  'approval:definition': 'hiring', 'alert:recipe_approval': 'recipe_approval', 'alert:deploy_release': 'release_test',
};
/** Sub-kinds whose item a switch governs (today the `by(...)` branches of involvementRoute). */
export const INVOLVEMENT_SUBKIND_KIND: Readonly<Record<string, InvolvementKind>> = {
  environment_problem: 'environment_problem', stop_loss: 'budget_extension', tester_loop: 'budget_extension',
  requirement_gap: 'finish_without', recipe_approval: 'recipe_approval', deploy_release: 'release_test',
};

/**
 * The switch at "Ask me" that governs this call, or null. Reads effectiveSwitch(p, kind) === 'owner' (not
 * involvementRoute: at default Hands-on involvementRoute returns 'owner' for everything, and every switch IS at "Ask me").
 * `p` is the stored policy. Approval steps and DevOps approvals are covered by prepared.ownerKeeps in their own actions.
 */
export function askMeKindOf(
  p: CeoPolicy, cls: string, item?: { kind: string; subkind: string | null } | null,
): InvolvementKind | null;
```

- `card.approve_step` stays inline in `applyInvolvement` (it depends on the level too) and is covered by `approve-step`'s own `ownerKeeps`.
- A held item (`held_for` set, triage pending) is Ada's by routing: `askMeKindOf` is not consulted for it (the `answer` / `triage` prepare already gives it `deskMode: 'decide'`).

### 4.2 Server: the engine (`apps/server/src/ceo/engine.ts`, `types.ts`)

- **`ActionDef.undoable?: boolean | ((p, prepared) => boolean)`** (`types.ts`). An absent value counts as irreversible. Mark every action that returns an `inverse`:
  - `actions.ts`: answer, except when `performsAction`, so use a function; triage; resolve; priority; pause and resume agent; and so on.
  - `actions2.ts`: the inverse sites. One is conditional, so use a function.
  - `actions9.ts`.
  - GWP-416's `approve-step` and `approve-devops` (`actions10.ts`) get `undoable: false`.
- **`Prepared.ownerKeeps?: string`** and **`Prepared.deskKey?: string`**.
  - Set `deskKey` (`${kind}:${subkind}`) wherever `deskMode` is set: answer, triage and resolve.
  - **(revised)** Set `ownerKeeps` in the two landed route guards when their route is `'owner'` for a switch-governed step: `approve-step` (design gate → `design_approval`, high risk → `sensitive_code`) and `approve-devops` (`devops_outside`). They keep returning `deskMode: 'recommend'`; this card **adds** `ownerKeeps`. There is no environment-problem or stop-loss guard in an action: those items are covered by `askMeKindOf` with the item (4.1), which the engine calls for every Desk-subject action that is not held for Ada.
- In `runAction`, before `evaluatePolicy`:

```ts
const stored = env.ceo.storedPolicy ?? env.ceo.policy;
const goWith = !opts.force && !opts.recommendOnly && originKind(origin) !== 'owner'
  && involvementOf(stored).goWithRecommendations;
const undoable = typeof def.undoable === 'function' ? def.undoable(params, prepared) : def.undoable === true;
const correctedUncited = goWith ? await correctionNotCited(env, eff.cls, rpc.evidence) : null;
const item = prepared.data?.item as { kind?: string; subkind?: string | null; held_for?: string | null; triage?: string } | undefined;
const heldForAda = !!item?.held_for && item.triage === 'pending';
const ownerKeeps = prepared.ownerKeeps
  ?? (heldForAda ? null : askMeKindOf(stored, eff.cls, item?.kind ? { kind: item.kind, subkind: item.subkind ?? null } : null));
// evaluatePolicy(env.ceo.policy, eff.cls, { ...policyInput(prepared.deskMode), goWithRecommendations: goWith,
//   irreversible: !undoable, ownerKeeps, correctedUncited })
```

  - `correctionNotCited(env, cls, evidence)`: active `correction` memories of the org with `class = cls`, newest first. When there are some and `evidence` cites none of them (`memory:<id>`), return `"memory:<newest id> (<date>)"`. Otherwise return null. Use one indexed query.
  - Owner turns are not lifted: the owner is present, and today's inline Approve / No card is the faster answer.
  - Keep `policyInput` (the closure the `heldBack` check reuses) **without** the go-with fields, so the stored-policy comparison never sees a lift.
- **After a lifted, decided action (revised: the landed emitter's gate):**
  - Do **not** add `reviewEvents`. GW2-07 4.1: "The Desk item is not shown". The report is where it is reviewed.
  - The landed emitter fires only when `prepared.involvement || heldBack`, and `heldBack` is false at Hands-on (`stored === env.ceo.policy`). Change the gate to `prepared.involvement || heldBack || verdict.lifted`, and pass an override so that a lifted decision is written with:
    - `section: 'decided'`
    - `basis: 'go_with_recommendations'` (takes precedence over `prepared.involvement.basis` and over the `'level'` default)
    - `matter`: `prepared.involvement?.matter` when set, else `class:${eff.cls}`
    - `what: def.describe(params, prepared)`
    - `why: \`You asked me to go with my recommendations. ${rpc.reason}\``
    - `reversible: !!executed.inverse`, `actionId`, `subject`, and `change` when known; also `deskItemId` when the subject is a Desk item.
  - Log a warning if `executed.inverse` is missing although `undoable` said true.
- **Extend the GWP-416 emitter (option E):** also emit for a decided, **non-lifted** action when no row was emitted for it otherwise and `REVIEWED_CLASSES.has(eff.cls) || prepared.reservedKey`. Use `basis: 'policy'`, or `'handover'` when the reserved key is in the **stored** `delegated`; `matter: class:<cls>` or the reserved key. Do not emit when `origin.acceptedFrom` is set (the owner's own decision). Give `involvementDecisionEvent` an `{ basis?, why?, matter? }` override argument rather than a second emitter.
- **`recommendOnItem` under the switch.** When `goWith` is on and the item is a `question` or `escalation` with an `option` or `text`:
  1. Call `runAction(env, { op: 'act', action: 'answer', params: { item, option, text }, reason, confidence, evidence, key: \`${key}:go-with\`, dryRun: true }, origin)`.
  2. If `wouldBe === 'decided'`, run it for real (same key, `dryRun: false`) and return its result with the message "Go with your recommendations is on: answered for the owner."
  3. Otherwise fall through to today's advice path, unchanged. The dry run writes nothing, so no `ceo_recommendation` duplicate appears.
  4. Alerts and approvals are not converted. Ada acts on those with `act` (triage, resolve, approve-step, approve-devops).

### 4.3 Brief (`apps/server/src/ceo/brief.ts`)

- When go-with is on (stored policy), add one line to the policy part: "The owner asked you to go with your recommendations: when you would only recommend, act with `aom ceo act`; the server takes it for the owner unless it can't be undone, the owner keeps that kind ('Ask me'), it is owner-reserved, outside text started it or a limit is reached. If the owner corrected that kind of decision, cite the correction (memory:<id>) in --evidence and do what it says."
- Change `REVIEW_HEADINGS[1]` to "2. Decided for you (one line of summary at most: the server lists each decision with its reason, Correct this and Show the change)". This keeps the e-mail from listing the decisions twice.

### 4.4 Data model (on top of GWP-416)

- **(revised)** Migration `apps/server/migrations/<next free number, after 3060>_decided_for_you.sql`. The landed `basis` column has a CHECK constraint, so widening the enum needs the constraint replaced, not only the zod enum:

```sql
ALTER TABLE involvement_decisions ADD COLUMN IF NOT EXISTS reported_in uuid NULL;   -- the ceo_report desk item
ALTER TABLE involvement_decisions ADD COLUMN IF NOT EXISTS correction_id uuid NULL;
ALTER TABLE involvement_decisions DROP CONSTRAINT IF EXISTS involvement_decisions_basis_check;
ALTER TABLE involvement_decisions ADD CONSTRAINT involvement_decisions_basis_check
  CHECK (basis IN ('level','switch','go_with_recommendations','handover','policy'));
CREATE INDEX IF NOT EXISTS involvement_decisions_unreported
  ON involvement_decisions (org_id, created_at) WHERE reported_in IS NULL;
```

  Check the real constraint name in a migrated DB (`\d involvement_decisions`); `involvement_decisions_basis_check` is the PostgreSQL default for an inline column CHECK.
- Events (`packages/shared/src/events/ceo.ts`):
  - New `InvolvementDecisionsReported { orgId, deskItemId, decisionIds: uuid[] (max 500) }`. Its projection sets `reported_in`. Add the event to the projection table list in `projections/index.ts` like `InvolvementDecisionTaken`.
  - `CeoCorrected` gains `involvementDecisionId?: uuid`. The projection sets `involvement_decisions.correction_id` (the correction is "recorded against the original decision").
  - **(revised)** `InvolvementDecisionTaken.basis` (zod enum) and `Prepared.involvement.basis` (`ceo/types.ts`) gain `'policy'`. `matter` is already a free string (≤ 80), so `class:<cls>` needs no change.
- API: `CorrectCeoRequestSchema` gains `involvementDecisionId?: z.uuid()`. `recordCorrection` checks that it belongs to the org. If it carries an `action_id` and the request has none, it uses that one. When there is no action (the merge-gate waiver of `finalize.ts` has no `actionId`), it uses scope `involvement:<matter>` and `cls` null, and only "Just remember for next time" is offered. It passes the id into `CeoCorrected`. A second correction of the same decision is allowed (the newest wins in the column).

### 4.5 Shared words and pure renderers: `packages/shared/src/ceo/decided-for-you.ts` (new)

All words in one place, exactly as GW2-07 4.2, 4.3 and 13. The Desk block, the e-mail and the fallback all use them.

```ts
export const DECIDED_FOR_YOU = {
  heading: 'Decided for you',
  sub: 'What Ada decided in the last 24 hours that would have come to you. Correct anything you would have done differently.',
  empty: 'Ada decided nothing for you yesterday.',
  correct: 'Correct this', showChange: 'Show the change',
  undo: 'Undo it', doInstead: 'Do this instead: ', remember: 'Just remember for next time',
  willRemember: 'Ada will remember: ', cantUndoChip: "Can't be undone",
  cantUndoLead: "This can't be undone. Tell Ada what you would have done, and she will do that next time.",
  handledHeading: 'Handled by the team',
} as const;
export const withCeoName = (s: string, name: string) => s.replaceAll('Ada', name);   // the CEO's real name
export function chipText(e: { basis; level; handedAt? }): string | null;
//   level → `Your level: ${'hands-off'|'check-ins'|'hands-on'}`, switch → 'Your switch: Ada decides',
//   go_with_recommendations → 'Go with your recommendations', handover → `Handed to Ada on ${d MMM}` (or 'Handed to Ada'), policy → null
export function changeHref(e: DecidedEntry): string | null;
//   pull_request (https only) → url; card_diff|commit → `/cards/${cardRef}?change=${sha ?? 'latest'}`;
//   design_report → `/cards/${cardRef}`; else subject card → `/cards/${ref}`, desk or desk_item → `/desk/${id}`,
//   setting → '/org/ceo'; none → null
export function renderDecidedMarkdown(d: DecidedSection, ceoName: string, origin?: string): string[];  // fallback + mail text
```

**(revised)** The landed rows use two subject kinds for a Desk item: `desk` (engine) and `desk_item` (routing). `changeHref` treats both the same.

`DecidedEntry` (in `api/desk.ts`, inside `ceoReport`):

```ts
{ decisionId, at, what, why, basis, level, handedAt: string|null, reversible: boolean,
  actionId: string|null, undoable: boolean, undone: boolean, corrected: boolean,
  subject: { kind, id, label, cardRef: string|null } | null,
  change: { kind, cardId: string|null, cardRef: string|null, sha: string|null, url: string|null } | null,
  instead: Array<{ label: string; action: string; params: Record<string, unknown> }> }   // "Do this instead" (answers only)
```

`ceoReport` gains `decidedForYou?: DecidedEntry[]` and `handledByTeam?: { entries: Array<{ decisionId, at, what, subject, change }>, more: number, moreWhat: string }`. Both are optional, so reports posted before this change render as today.

### 4.6 Server: the report (`apps/server/src/ceo/report.ts`)

- **`decidedForYou(db, orgId)`** (new, same file or `ceo/decided-for-you.ts`):
  - It selects the unreported rows (`reported_in IS NULL`), `section='decided'`, oldest first, limit 60. It joins `ceo_actions` (`status`, `inverse IS NOT NULL`), `cards` (`ref`) and `desk_items` (the options for `instead`).
  - It separately selects `section='handled'`, limit 10, plus the count of the rest. `moreWhat` comes from the most common matter, for example "CI re-runs".
  - `instead` is filled for `class:desk.answer_question` decisions (and answer decisions with an involvement matter) whose item has options. It lists the other options, as `{ label, action: 'answer', params: { item, option } }`.
- **`postCeoReport`:**
  - It puts `decidedForYou` and `handledByTeam` in `data.ceo`.
  - It appends one `InvolvementDecisionsReported` with every listed id (decided and handled), in the same append as `CeoReportPosted`. The next report therefore lists only newer ones. This is "since the last report" (card requirement 2).
  - `data.ceo.actions` stays as it is, because the Training scores and old clients read it.
- **`renderCeoReportFallback`:** replace the "## Decisions the CEO took in the last 24 hours" block with `renderDecidedMarkdown(...)`:
  - `## Decided for you`, the sub line, then per entry `- <what> — <why> [<chip>] [Can't be undone] (Show the change: <absolute URL>)`.
  - Or the empty line `Ada decided nothing for you yesterday.`
  - Then `## Handled by the team` when it has entries.
  - "Needs you" stays first. The fallback is built before `postCeoReport` marks the rows, so the same rows are listed (both read the unreported set).
- **E-mail:** `sendReportMail` passes the sections to `ceoReportMail`, which gains `decided?: DecidedSection`. After Ada's quote it adds:
  - a heading-like string "Decided for you", the sub as `{ small }`, a `{ list }` of `<what> — <why> (<chip>)`, and per entry an `{ html, text }` line with two escaped links: "Correct this" → `${origin}/desk/<reportItemId>#decided-<decisionId>`, and "Show the change" → the absolute `changeHref`;
  - or the empty line.
  - For a fallback the mail already carries the fallback text, which contains the section, so the mail does not add it a second time.

### 4.7 Web (`apps/web`)

- **`components/ceo/DeskCeo.tsx` `CeoReportBody`:** when `r.decidedForYou` is present, render a new `DecidedForYouSection` in place of "The last 24 hours" list:
  - the heading and sub (with the CEO name), and the empty line when there are no entries;
  - per entry: what, why, the chip (`Badge`), "Can't be undone" when `!reversible`, "Undone" or "Corrected" when set;
  - **Correct this** (owner and admin; admins get rule-only, as the server enforces) and **Show the change** (when `changeHref` is not null).
  - Each entry has `id="decided-<decisionId>"` for the mail anchor.
  - Then `HandledByTeamSection` when present.
  - Keep "See what Ada did" (GW2-06 words) as a link to `/org/ceo` (Activity) under the section.
  - Old reports (no `decidedForYou`) keep today's list.
- **`CorrectDialog.tsx`:** extend `CorrectTarget` with `involvementDecisionId`, `instead` options and `irreversible`. For a "Decided for you" target the body shows three radio choices instead of the undo checkbox:
  - "Undo it" (only if `undoable && !undone`) → `remedy: 'undo'`;
  - one "Do this instead: <label>" per `instead` option → `remedy: 'redo', redo: { action, params }`;
  - "Just remember for next time" → `remedy: 'none'`.

  All three send `makeRule: true`. The rule field is editable and prefilled from the text. Under it the dialog shows "Ada will remember: <rule>". When irreversible, the dialog starts with the 4.3 lead text. The existing callers do not change.
- **`api/queries/ceo-chat.ts` `useCorrectCeo`:** also invalidate `['desk']`, so "Corrected" shows. `queries/desk.ts` (server) refreshes `corrected` and `undone` of `decidedForYou` entries with one batch query per page over the listed decision ids.
- **Show the change:**
  - An internal href opens through the router.
  - `/cards/:ref?change=<sha>`: `CardDetail` reads `change` and opens a `ShowChangeDialog` (new, small). It reuses `useCardDiff(cardId, true, sha)` and `DiffView`, shows the commit badge, and shows "The code changed since this decision" when the stored sha ≠ the decided sha. `?change=latest` (the merge-gate rows carry no sha) opens the stored diff without that note.
  - A PR URL opens in a new tab (`rel="noopener noreferrer"`).
- **Help:** `help/articles/your-ceo.md`, section "Decisions you review": add "Go with your recommendations", "Decided for you" (with Correct this and its three choices, Show the change, "Can't be undone") and "Handled by the team". `ba-reporter.md` changes only if it describes the CEO report sections. Use the glossary words of GW2-07 13.

### 4.8 Files to change

| Area | Files |
| --- | --- |
| Shared | `ceo/policy.ts` (inputs, `lifted`, skip set); `ceo/involvement.ts` (`askMeKindOf`; the overlay and sub-kind maps extracted into constants used by `applyInvolvement`, `involvementRoute` and `askMeKindOf`); `ceo/decided-for-you.ts` (new: words, chip, href, markdown); `events/ceo.ts` (`InvolvementDecisionsReported`, `CeoCorrected.involvementDecisionId`, basis `policy`); `api/ceo-front-door.ts` (`involvementDecisionId`); `api/desk.ts` (`decidedForYou`, `handledByTeam`); index exports |
| Server | `ceo/types.ts` (`undoable`, `ownerKeeps`, `deskKey`, basis `policy`); `ceo/engine.ts` (lift inputs, `correctionNotCited`, no review item on a lift, emitter gate and override, `recommendOnItem`); `ceo/actions*.ts` (`undoable` on every action, `deskKey`); `ceo/actions10.ts` (`ownerKeeps`, `undoable: false`); `ceo/brief.ts`; `ceo/report.ts`; `ceo/corrections.ts`; `mail/ceo.ts`; `projections/ceo.ts` and `projections/index.ts` (`reported_in`, `correction_id`); `queries/desk.ts` (DTO, batch refresh); migration |
| Web | `components/ceo/DeskCeo.tsx`, `DecidedForYouSection.tsx` (new), `CorrectDialog.tsx`, `ShowChangeDialog.tsx` (new), `pages/CardDetail.tsx` (`?change=`), `api/queries/ceo-chat.ts`; help `your-ceo.md` |
| No change | `commands/approval.ts` `decide`, `owner-pending.ts` (both: section 2.2), `decisions.ts` `correctCeoDecision`, `ceo/routing.ts`, `commands/finalize.ts`, the runner |

## 5. Acceptance criteria → design → tests

| # | Criterion | Design | Tests |
| --- | --- | --- | --- |
| 1 | Switch on: taken; off: waits; owner-reserved always waits | 4.1, 4.2 | Shared `ceo-go-with.test.ts`: per liftable cause, on → `allow` + `lifted`, off → unchanged verdict; `reserved` (undelegated), `untrusted`, `limit`, `never`/HARD_NEVER → never `allow` with any input; `irreversible`, `ownerKeeps`, `correctedUncited` block the lift; owner origin is not lifted. Table test over every level × switch value × flag: no HARD_NEVER class and no `ALWAYS_YOURS_RESERVED` key becomes `allow`. `askMeKindOf` cases: `card.cancel` with `card_cancel = owner` → `card_cancel` (GW2-07 scenario b); an `environment_problem` / `stop_loss` item with its switch at owner → the kind; the same with the switch at ada → null; default Hands-on → every switch-governed key returns its kind. A test that `applyInvolvement` and `askMeKindOf` read the same map (every class/desk key the overlay sets for a switch is in the constants). Server (DB): an answer act on a plain question with desk `recommend` → executed, a decision row with basis `go_with_recommendations` and the "You asked me…" why, at Hands-on too (the landed `heldBack` gate does not fire there), and no `ceo_recommendation` or `ceo_decision` item; switch off → `ceo_recommendation` item as today; a `release_failed` (reserved `release_publish`) answer → recommended; an answer on an environment-problem item left on the owner's Desk → recommended; an action without `undoable` → recommended; `recommendOnItem` with the switch on → answered, off → advice only. Registry test: every `ACTIONS` entry declares `undoable` |
| 2 | Section lists each decision since the last report, with what and why | 4.4, 4.6 | `report-decided-for-you.test.ts`: two decisions → `data.ceo.decidedForYou` has both with what/why/chip; the next report lists only a newer one (`reported_in`); a policy-basis decision at Hands-on is listed; the migration accepts basis `policy` |
| 3 | Each entry has Correct this and Show the change | 4.5, 4.7, option H | Web `decided-for-you.test.tsx`: both buttons render; Show the change is absent only when there is no subject |
| 4 | Correct this → owner rule; next time Ada follows it | 2.4, 4.2 (`correctionNotCited`), 4.4 | `decided-for-you-correct.test.ts`: POST correction with `involvementDecisionId` → active `correction` memory, `CeoCorrected.involvementDecisionId`, `involvement_decisions.correction_id`; `buildCeoBrief` contains the rule under "Corrections…"; repeat the same class answer with the switch on and no cite → recommended (reason names the memory); with `memory:<id>` cited → executed. Undo remedy reopens the item; redo runs the other option; remember-only changes nothing else; a merge-gate row (no action) accepts remember-only |
| 5 | Show the change opens the change | 4.5 `changeHref`, 4.7 | Shared `changeHref` cases (PR https only, diff with sha, diff without sha → `latest`, card, desk and desk_item, none). Web: the link goes to `/cards/REF?change=sha`, and `CardDetail` with `?change=` opens the dialog with the diff |
| 6 | Desk, e-mail, fallback; empty state | 4.6, 4.7 | Fallback text contains `## Decided for you`, the entries and absolute links, or `Ada decided nothing for you yesterday.`; `ceoReportMail` output (html and text) contains the heading, entries and both links, or the empty line; the web empty state; old report data renders the old list |
| 7 | Switch on/off and each report action | all | As above, plus "Handled by the team": entries listed, no Correct this, "and N more" past 10 |

Existing suites that must stay green: `ceo-report-front-door.test.ts`, `report-text.test.ts`, the policy and involvement tests, and the CEO engine and correction tests. Typecheck and lint must pass. The DB-backed server tests are integration tests for the tester stage. The builder runs the shared and web unit tests and the pure server tests.

## 6. Risks

- **The lift path executes actions that were recommendations before.** The guards are: owner turns are excluded, the action must declare `undoable` (absent = not lifted), "Ask me" kinds and reserved matters stay with the owner, and the limits still count. Every lift is recorded, and is in the report with Undo.
- **Hands-off turns the switch on by default** (`GO_WITH_RECOMMENDATIONS_PRESET.hands_off = true`). Every Hands-off org gets the lift as soon as this lands; the guards above are what keeps it safe. The table test in criterion 1 is the backstop.
- **A wrong `undoable: true` on an action.** The engine logs a warning when the inverse is missing. The report shows "Can't be undone" from the stored `reversible`, so the owner is never offered an Undo that does not exist.
- **Map drift.** Extracting the overlay and sub-kind maps into constants is a refactor of landed GWP-416 code; the existing involvement tests must stay green, and the new shared-map test catches a key added to one function and not the other.
- **Emitter extension (option E)** adds rows for decisions at Hands-on that today show only in the old list. This is intended: GW2-07 6 says "Shown (when Ada decided anything)".
- **Two correction paths** (`ceo_decision` item and report) can correct the same action. Both write the same memory kind. A duplicate rule is harmless and the newest ranks first.
- **"Since the last report"**: the marking is in the same append as the report, so nothing is lost or listed twice.

## 7. Follow-ups (backlog, not this card)

- The compensating offers of GW2-07 4.3: "Ask the team to revert it" (a revert card), "Release the previous version again", "Hire again".
- The 14-day "Want to go hands-off?" line (GW2-07 1.1, follow-up 4).
- "Rules you taught Ada" in Settings (follow-up 4).

## 8. Assumptions about GWP-416 (now landed; see section 9)

- **A1.** `involvement.ts` exports `involvementOf`, `effectiveSwitch`, `involvementRoute` and the overlay class/desk map, and `CeoPolicy.involvement.goWithRecommendations` is stored. — **Partly**: names and flag hold; the map is inline (revised in 4.1).
- **A2.** `makeEnv` gives `env.ceo.policy` = effective and `env.ceo.storedPolicy` = stored. — **Holds.**
- **A3.** `InvolvementDecisionTaken` and `involvement_decisions` carry the listed fields and the emitter is in `runAction`. — **Partly**: fields and place hold; basis is closed in zod **and** a DB CHECK, and the emitter's gate misses Hands-on lifts (revised in 4.2 and 4.4).
- **A4.** The route guards (approve-step, approve-devops, environment problem, stop-loss) return `deskMode: 'recommend'` when the switch is the owner's. — **Partly**: only approve-step and approve-devops exist (revised in 4.1 and 4.2).
- **A5.** "Handled" rows are written for report-only items. — **Holds** (`ceo/routing.ts` `reportOnlyEvents`).

## 9. Assumption review against the landed GWP-416 (2026-12-21)

Checked by reading `packages/shared/src/ceo/involvement.ts`, `involvement-schema.ts`, `policy.ts`, `events/ceo.ts`, `apps/server/src/ceo/engine.ts` (`makeEnv`, `runAction`, `involvementDecisionEvent`), `ceo/types.ts`, `ceo/actions.ts`, `ceo/actions10.ts`, `ceo/routing.ts`, `commands/finalize.ts` and `migrations/3057_involvement.sql` at `c1fc4cbf7`.

1. **A1, revised.** The exported names exist and `goWithRecommendations` is stored (preset on at Hands-off). The overlay is not exported: it is inline in `applyInvolvement`, and the sub-kind switches are inline in `involvementRoute`. `askMeKindOf` must cover both, and must read `effectiveSwitch`, not `involvementRoute` (which returns `'owner'` for everything at default Hands-on). Change: extract three constants and use them in all three functions (4.1).
2. **A2, holds.** `makeEnv` sets `policy: ceo.effectivePolicy, storedPolicy: ceo.policy`; the type is optional, so read `env.ceo.storedPolicy ?? env.ceo.policy` as `actions10.ts` does.
3. **A3, revised.** Fields and emitter place match. Three corrections: (a) `basis` is closed in the zod event, in `Prepared.involvement`, **and** in a DB CHECK constraint, so the migration replaces the constraint (4.4); (b) the emitter fires on `prepared.involvement || heldBack`, and `heldBack` needs `stored !== env.ceo.policy`, which is false at default Hands-on, so a lift there would write nothing: the gate gains `verdict.lifted` and the basis is overridden to `go_with_recommendations` (4.2); (c) the merge-gate rows from `finalize.ts` have no `actionId` and no `sha`, and the routing rows use subject kind `desk_item` (4.4, 4.5, 4.7).
4. **A4, revised.** Only `approve-step` and `approve-devops` are route guards in an action. Environment problems, stop-loss, tester loops, requirement gaps, recipe approvals and release-to-test are routed at item creation; an item left on the owner's Desk is answered with the table's `recommend` (cause `desk`, liftable). `ownerKeeps` is therefore set in the two guards, and for Desk items the engine calls `askMeKindOf` with the item, skipping items held for Ada (4.1, 4.2).
5. **A5, holds.** `reportOnlyEvents` writes `section: 'handled'` rows; "Handled by the team" has data.
