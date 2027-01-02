# 'Correct this' offers a way back for decisions that cannot be undone

Design for GW2-07 section 4.3 (docs/design/v2/GW2-07-INVOLVEMENT-LEVELS.md). Repository GuildwiseHQ, target branch
`development`: apps/server, apps/web, packages/shared.

## 1. The question

When the owner corrects one of Ada's decisions that cannot be undone, the correction dialog should offer the matching
compensating action, and only that one:

| Decision (GW2-07 4.3) | Offer | Existing command reused |
| --- | --- | --- |
| Finish or merge into the working branch | "Ask the team to revert it" (one revert card) | `createCardIn` (apps/server/src/commands/cards.ts) |
| Release to test / to production (deploy) | "Release the previous version again" ("... to test again" for a non-production place) | `requestRollback` (apps/server/src/delivery/environments.ts), the "Go back to an earlier version" command |
| Letting a team member go (retirement) | "Hire again" | `hireAgentIn` (apps/server/src/commands/agents.ts) |
| DevOps work outside, outbound messages, anything else | none (record the rule only) | n/a |

Accepting must go through the same permissions and approvals as doing it by hand. It must be idempotent per decision,
linked to the decision, and the result must be shown. Declining records the correction only.

## 2. Findings (read in the code on 2026-12-22)

### 2.1 Three ways into a correction, two server functions

| Entry point (web) | What it sends | Server |
| --- | --- | --- |
| "Decided for you" entry (`DeskCeo.tsx` `DecidedForYouSection`) | `involvementDecisionId` (+ `actionId` when the decision has one), `irreversible` when `reversible=false` | `POST /api/ceo/corrections` → `recordCorrection` (apps/server/src/ceo/corrections.ts) |
| Activity tab (`ActivityTab.tsx`), report action list and order turns (`DeskCeo.tsx` `CeoReportBody`), chat | `actionId` or `orderTurnId` / `chatMessageId` | same, `recordCorrection` |
| Desk "CEO decision" item (`CeoDecisions.tsx` `CeoDecisionItem` and its own `CorrectDialog`) | desk item id, `{correction, applyNow}` | `POST /api/desk/:id/ceo-decision/correct` → `correctCeoDecision` (apps/server/src/ceo/decisions.ts) |

Both server functions record the correction in one transaction and run the remedy (undo or redo) afterwards, so a
failed remedy never loses the rule. The offer follows the same pattern.

### 2.2 Where each irreversible kind is recorded today

- **Merge.** `finalize.ts` `involvementMergeDecision` writes an `InvolvementDecisionTaken` with matter `sensitive_code`
  or `section3:large_merge`, `cardId`, `change.kind='card_diff'`, `reversible:false` and **no actionId**. It is written
  when the merge is *requested* (`FinalizeRequested`), not when it lands. Ada's `approve-step` (actions10.ts) writes
  matter `design_approval`, `sensitive_code` or `section3:owner_approval` with the action id. The merge commit, once
  landed, is in `cards.finalize_result->>'mergeCommit'` (from `CardFinalized.resultRef`). A PR completion only has
  `prUrl`.
- **Release.** Ada's only release action is `deploy` (class `deploy.run`, apps/server/src/ceo/actions4.ts). It has no
  inverse, and `ceo_actions.result.runs` holds `[{runId, target, status}]`. It normally gets **no** "Decided for you"
  entry: `deploy.run` is `decide` in the stored policy, so nothing is "held back", and switch 9 (release to test) is not
  wired into delivery yet (no `involvement` reference under apps/server/src/delivery). Publishing (`ship_release`) needs
  a passkey on the Desk and Ada cannot do it. So today a release decision is corrected from the **Activity tab or the
  report's action list** (by `actionId`).
- **Retirement.** `agent.retire` (actions2.ts) calls `fireAgent` and has no inverse. It is in `REVIEWED_CLASSES`, so it
  also gets a Desk "CEO decision" item (`data.ceoDecision.actionId`). Benching (`agent.bench`) has an inverse
  (`allow-restore`) and keeps today's Undo. Ada must bench before retiring, so at retirement
  `agents.allowed_project_ids = []`. The projects it worked on are in the last `AgentAllowedSet` event before the bench
  (or `AgentHired.allowedProjectIds`). Retired agents keep their names (`hireAgentIn` refuses a taken name, retired
  included), so a re-hire needs a new name (`suggestNames`).
- **Undoable** = the `ceo_actions` row has `inverse` and `status='done'`, or the involvement decision has
  `reversible=true`. Those keep today's flow.

### 2.3 Existing commands and their permissions

- `createCardIn(ctx, tx, user, req)`: `loadVisibleProject` for the user, workflow and card type checks, `specify`.
  It is tx-composable.
- `hireAgentIn(ctx, tx, user, org, req, extra, agentId)`: workstation must be the user's own (or the simulation one),
  `canHireAgentInOrg`, workstation limit, sandbox gate, role and seniority checks, name uniqueness. It is tx-composable.
  The HTTP route `POST /api/agents` calls `hireAgent` (the same thing in its own transaction).
- `requestRollback(ctx, user, projectId, {env, runId, targets})`: Owner or Admin only, the run must be an earlier
  succeeded non-trial release that is not the current one, then `requestDeployRun` with `rollback` and
  `commitSource:'rollback'`. `releaseDecision` releases an Owner/Admin request at once (that *is* the usual release
  approval for a person's own request). A freeze still blocks, and it never touches tags. It is **not** tx-composable
  (its own advisory lock and transaction).

### 2.4 Idempotency building blocks

`ctx.store.append` runs the projections inline in the caller's transaction, under the global append advisory lock
(`pg-event-store.ts`). `withAppendTx` takes the same lock first. So a "look in the table, then create" inside one
`withAppendTx` is race-free, with no extra lock needed.

## 3. Options

**Where the offer is decided.**
- A. In each DTO (decided-for-you entries, activity rows, desk decisions): an offer on every irreversible row. That is
  heavy (several queries per row), duplicated in three builders, and stale when the dialog opens.
- B. **One lazy lookup when the dialog opens** (`GET /api/ceo/corrections/offer?...`), one server module used by both
  correction paths. This is chosen.

**How it is accepted.**
- A. A separate accept endpoint after the correction: two clicks, and the entry is already marked "Corrected", which
  hides the button.
- B. **A `compensate: true` flag on the correction request** (unticked = decline). The server records the correction
  first, as today, then runs the offer and returns its result in the same response. This is chosen. It keeps "the
  correction works the same either way" trivially true.

**Idempotency key.**
- A. Per entry point id (desk item, involvement decision, action): the same retirement can be corrected from three
  places, so that misses duplicates.
- B. **A natural key per compensating thing**: `revert:<cardId>:<mergeCommit>`, `rollback:<decidedRunId>`,
  `rehire:<agentId>`, unique per organization in a new projected table. It dedupes across all entry points. This is
  chosen.

**Which correction path carries the offer.** Both. `recordCorrection` covers "Decided for you", Activity, the report
list and chat (merge, release, retire). `correctCeoDecision` covers the Desk "CEO decision" items (in practice
retirement, and a "Finish anyway" answer once the card merged). The resolver takes any of `actionId`,
`involvementDecisionId` or `deskItemId`, so one module serves both.

## 4. Design

### 4.1 Shared (packages/shared)

New file `packages/shared/src/ceo/compensation.ts` (export it from `src/ceo/index.ts`):

```ts
export const CompensationKind = z.enum(['revert_card', 'previous_release', 'hire_again']);
export const CompensationResultSchema = z.object({
  kind: CompensationKind,
  /** created: done now; already: an earlier accept made it (nothing new); refused: the command said no (nothing made). */
  status: z.enum(['created', 'already', 'refused']),
  message: z.string(),
  card: z.object({ id: z.uuid(), ref: z.string() }).optional(),
  runs: z.array(z.object({ runId: z.uuid(), target: z.string(), status: z.string() })).optional(),
  agent: z.object({ id: z.uuid(), name: z.string() }).optional(),
  /** Where the result shows (env page for runs). */
  projectKey: z.string().optional(),
  env: z.string().optional(),
});
export const CompensationOfferSchema = z.object({
  kind: CompensationKind,
  label: z.string(),   // the words below
  detail: z.string(),  // one line: what exactly will be made
  /** Already accepted (from any entry point): the dialog shows it instead of the tick box. */
  taken: CompensationResultSchema.nullable(),
});
export const CorrectionOfferQuerySchema = z.object({
  actionId: z.uuid().optional(), involvementDecisionId: z.uuid().optional(), deskItemId: z.uuid().optional(),
}).refine((v) => v.actionId || v.involvementDecisionId || v.deskItemId, { message: 'say which decision' });
export const CorrectionOfferResponseSchema = z.object({ offer: CompensationOfferSchema.nullable() });
```

Words, next to `DECIDED_FOR_YOU` in `packages/shared/src/ceo/decided-for-you.ts` (go through `withCeoName` like the rest):

```ts
export const COMPENSATION_WORDS = {
  revert_card: 'Ask the team to revert it',
  previous_release: 'Release the previous version again',
  previous_release_test: 'Release the previous version to test again',
  hire_again: 'Hire again',
  already: 'Already done: ',
} as const;
```

Details, built on the server: revert gives `A revert card in PAW for PAW-42 (merge 1a2b3c4).` Release gives
`PAW production on web-1: back to 1a2b3c4, released 12 Dec.` Hire gives `A new senior builder on Sam's PC for PAW, same
model. The name Marlowe stays with the history, so the new agent gets a new name.`

Request and response changes:
- `CorrectCeoRequestSchema` (api/ceo-front-door.ts): `compensate: z.boolean().default(false)`. Add a refine that
  `compensate` goes only with `remedy === 'none'` (one way back at a time).
- `CorrectCeoResponseSchema`: `compensation: CompensationResultSchema.nullable().default(null)`.
- `CorrectCeoDecisionRequestSchema` (api/desk.ts): `compensate: z.boolean().default(false)`. Add a refine that rejects
  it together with `applyNow`. Add a response schema `{reviewId, memoryId, applied, compensation}`.
- `DecidedEntrySchema` (decided-for-you.ts), the Activity action DTO and `DeskItemDto.ceoDecision.correction`: add
  `compensation: CompensationResultSchema.nullable()` so each decision's history shows what came of it.
- Events (packages/shared/src/events/ceo.ts):
  - `CeoCompensationTaken` `{compensationId, orgId, key (max 200), kind, status: 'pending'|'done', by, actionId?,
    involvementDecisionId?, deskItemId?, correctionId?, reviewId?, result (CompensationResult minus status),
    message}`
  - `CeoCompensationSettled` `{compensationId, orgId, status: 'done'|'failed', result, message}` (only the release
    uses it, see 4.3)

### 4.2 Data model

Migration `apps/server/migrations/3067_ceo_compensations.sql` (take the next free number at build time):

```sql
-- The way back the owner accepted when correcting a decision that cannot be undone (GW2-07 4.3): one row per
-- compensating thing, so accepting again from any entry point creates nothing new.
CREATE TABLE IF NOT EXISTS ceo_compensations (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('revert_card','previous_release','hire_again')),
  status text NOT NULL CHECK (status IN ('pending','done','failed')),
  by_user_id uuid NOT NULL,
  action_id uuid, involvement_decision_id uuid, desk_item_id uuid, correction_id uuid,
  result jsonb NOT NULL DEFAULT '{}'::jsonb,
  message text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL,
  settled_at timestamptz,
  UNIQUE (org_id, key)
);
CREATE INDEX IF NOT EXISTS ceo_compensations_action ON ceo_compensations (action_id) WHERE action_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ceo_compensations_decision ON ceo_compensations (involvement_decision_id) WHERE involvement_decision_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ceo_compensations_desk ON ceo_compensations (desk_item_id) WHERE desk_item_id IS NOT NULL;
```

Projection (apps/server/src/projections/ceo-front-door.ts, next to `CeoCorrected`):
- `CeoCompensationTaken` does `INSERT ... ON CONFLICT (org_id, key) DO UPDATE SET id=EXCLUDED.id, status=EXCLUDED.status,
  ... WHERE ceo_compensations.status='failed'`, so only a failed release can be tried again.
- `CeoCompensationSettled` does `UPDATE ... SET status, result, message, settled_at WHERE id=$1`.
- Add `ceo_compensations` to the table list in apps/server/src/projections/index.ts (after `ceo_corrections`).

### 4.3 Server: `apps/server/src/ceo/compensation.ts` (new)

```ts
export interface DecisionRef { actionId?: string; involvementDecisionId?: string; deskItemId?: string }
type Plan =
  | { kind: 'revert_card'; key: string; card: Row; mergeCommit: string; projectKey: string; what: string }
  | { kind: 'previous_release'; key: string; projectId: string; projectKey: string; env: string;
      steps: { target: string; decidedRunId: string; previousRunId: string; previousCommit: string; production: boolean }[] }
  | { kind: 'hire_again'; key: string; agent: Row; projectIds: string[] | null; workstation: Row | null };

export async function compensationPlan(db: Queryable, orgId: string, ref: DecisionRef): Promise<Plan | null>;
export async function correctionOffer(db: Queryable, orgId: string, ref: DecisionRef): Promise<CompensationOffer | null>;
export async function acceptCompensation(ctx: Ctx, user: AuthSession['user'], orgId: string, ref: DecisionRef,
  links: { correctionId?: string; reviewId?: string }): Promise<CompensationResult | null>;
```

**Resolve the decision** (`compensationPlan`), all scoped to `orgId`:
1. Load what the ref names: the involvement decision (`involvement_decisions`); the desk item (`desk_items`; its
   `data.ceoDecision` gives `actionId` and `class`, and its `questionItemId`); the action (`ceo_actions`, directly or
   through either of those). When only an action is known, also load `involvement_decisions WHERE action_id=$1` (for the
   matter).
2. **Merge first.** The decision is a merge decision when its matter is in
   `MERGE_MATTERS = {'sensitive_code','section3:large_merge','section3:owner_approval','section3:finalize_failed','finish_without'}`
   (never `design_approval`), or it is a desk `desk.answer_question` decision whose question item has subkind
   `requirement_gap` or `large_merge`. The card comes from `card_id`, else `change.cardId`, else the desk item's
   `card_id`. Offer **only** when `cards.finalize_result->>'mergeCommit'` is set (the merge landed). This is checked
   before the undo test: an answer's inverse cannot take a landed merge back (GW2-07 4.3, "undoing it would not bring
   back what happened"). Key: `revert:<cardId>:<mergeCommit>`. A PR-only card (no merge commit) or a merge not landed
   yet gets no offer.
3. **Undoable stops here.** If the action has an `inverse` and `status='done'`, or the involvement decision is
   `reversible`, return null (today's flow, AC 4).
4. **Retirement**: action class `agent.retire`, `mode='decided'`, `status='done'`, and the subject agent is
   `status='retired'`. Projects: the newest `AgentAllowedSet` payload of the agent's stream whose `projectIds` is
   `null` or non-empty, else `AgentHired.allowedProjectIds`, without archived projects. If a list was there and all of
   it is archived, there is no offer. Workstation: the agent's `workstation_id` if it is still `active` (else null; the
   offer still shows, and accepting returns a refusal that says to hire on Team). Key: `rehire:<agentId>`.
5. **Release**: action class `deploy.run`, `status='done'`. For each `result.runs[].runId` load the `deploy_runs` row.
   Keep it only if it `succeeded`, is not a trial or dry run, and is still the newest succeeded run of
   `(project, env, target_name)`; if a newer release went out since, rolling back would undo someone else's release,
   so there is no offer. Previous = the newest succeeded non-trial, non-dry-run run of the same project, env and target
   with `finished_at < decided.finished_at` and a commit. No previous release gives no step ("when the recipe has
   none: show none"). No steps gives no offer. Key per step: `rollback:<decidedRunId>`. The offer key is that of the
   first step; store one row per step. `production` comes from `deploy_targets.production` and picks the
   `previous_release` or `previous_release_test` words.
6. Anything else returns null (DevOps work, outbound, cancel, design approval...). Do not invent an offer.

**The offer** (`correctionOffer`): plan → `{kind, label, detail, taken}`, where `taken` is the existing
`ceo_compensations` row for the key when its status is `pending` or `done` (shown as status `already`).

**Accept** (`acceptCompensation`): compute the plan again (never trust the client). Null means it returns null (nothing
to do, and the correction stands).
- **revert_card**: in one `withAppendTx`, look up `ceo_compensations` by `(org_id, key)`; if found, return it with
  status `already`. Otherwise call `createCardIn(ctx, tx, user, {...})`:
  - `projectId`: the merged card's project; `repoId`: its repository; `cardType: 'bug'`;
    `completionAction`: the merged card's (`merge`/`pr`); `specify: true`.
  - `title`: `Revert ${ref}: ${title}` (≤300).
  - `fields.context`: what merged (ref, title, merge commit, working branch) and "The owner corrected Ada's decision
    '<what>' (<date>) and asked the team to revert it: <correction text, clipped>".
  - `fields.requirements`: "Revert merge commit <sha> of <ref> on <branch> with `git revert -m 1` (or the plain revert
    for a squash/fast-forward). Resolve conflicts with later changes by keeping them; say in the handoff what could
    not be reverted cleanly."
  - `fields.acceptanceCriteria`: ["The change of <ref> (merge <sha7>) is no longer in <branch>", "Later changes on the
    branch still build and their tests pass", "The handoff names any part that could not be reverted and why"].
  - `fields.affectedAreas`: the merged card's `affectedAreas`, else the repository name.
  - `fields.constraints`: "Revert only <ref>'s change; do not rewrite history or force-push."
  - `fields.testPlan`: "Run the unit suites of the repository; check the reverted behaviour is back to before <ref>."

  In the same append: `CeoCompensationTaken{status:'done', result:{card}}` and a `cardMessage` on the **merged** card:
  "The owner asked the team to revert this change: <NEW-REF> (correction of Ada's decision)." A `missing` list from
  `specify` is fine (draft, as by hand). Say so in the message.
- **hire_again**: name from `suggestNames(ctx, orgId, undefined, 1)` before the transaction. In one `withAppendTx`:
  the same lookup, then `hireAgentIn(ctx, tx, user, {id: orgId}, {name, roleKey: agent.role_key, seniority,
  workstationId, allowedProjectIds: projectIds, runtime, model, effort, capacity}, {}, randomUUID())`. Do not copy
  `permissions` or `skills`: the role's own come with it, and widening permissions is always the owner's own act.
  Append `CeoCompensationTaken{status:'done', result:{agent:{id,name}}}`.
- **previous_release** (cannot share a transaction with `requestDeployRun`): (1) claim: in `withAppendTx`, look up
  every step key. A `pending`/`done` one means `already`. Otherwise append `CeoCompensationTaken{status:'pending'}` per
  step and commit. (2) For each step, `requestRollback(ctx, user, projectId, {env, runId: previousRunId, targets:
  [target]})`. (3) Append `CeoCompensationSettled` per step: `done` with its runs when any run is not `refused`, else
  `failed` with the refusal (`failed` may be accepted again).
- **Errors**: an `HttpError` < 500 from a command (forbidden, not found, conflict) becomes `{status:'refused',
  message}`, and nothing is recorded for card and hire (the transaction rolled back). A 5xx is logged and returned as
  refused "Could not do it now: <message>". Never throw: the correction is already on record.

Permissions are those of the command: a Member who could not do it by hand cannot do it here. Both correction
functions already allow only Owner and Admin. Admins may accept (they may create cards, roll back and hire by hand).
For an owner-reserved action `recordCorrection` already refuses Admins.

### 4.4 Wiring into the two correction paths

- `recordCorrection` (corrections.ts): validate `compensate && remedy !== 'none'` (400 `one_remedy`). After the
  correction transaction and the remedy block: if `req.compensate`, call `acceptCompensation(ctx, user, orgId,
  {actionId: req.actionId, involvementDecisionId: req.involvementDecisionId, deskItemId: req.deskItemId},
  {correctionId})` and return it as `compensation` (null otherwise). Append the result to `message` the same way
  `remedyResult` is appended.
- `correctCeoDecision` (decisions.ts): `req` gains `compensate`. Validate against `applyNow`. After the undo block and
  before `recordLesson`, call `acceptCompensation(ctx, user, item.org_id, {deskItemId: id}, {reviewId})`.
  `CorrectionResult` gains `compensation`. The route returns it.
- New route `GET /api/ceo/corrections/offer` (next to `POST /api/ceo/corrections`): `requireOrg`, Owner or Admin
  (same check as `recordCorrection`), and for `deskItemId` the `DESK_VISIBLE` check used by `lockDecision` (but not
  `FOR UPDATE`, and no "already reviewed" refusal). Returns `{offer}`.
- History: join `ceo_compensations` where the decision is shown, and put it in the DTO as `compensation`:
  `decidedForYou` (decided-for-you.ts; join on `involvement_decision_id = d.id OR (d.action_id IS NOT NULL AND
  action_id = d.action_id) OR (key LIKE 'revert:' || d.card_id || ':%')`, newest first), the Activity query
  (queries/ceo.ts, a lateral join by `action_id` like the correction), and the desk `ceoDecision.correction` (by
  `desk_item_id`, or by the decision's `actionId`).

### 4.5 Web

- `apps/web/src/api/queries/ceo-chat.ts`: `useCorrectionOffer(ref, enabled)` (`GET /ceo/corrections/offer`, query
  key `['ceo','correction-offer', ref]`). `useCorrectCeo` returns `compensation`. Add `'ceo'` and the activity and
  report keys to its invalidation so "Corrected / Revert card X" appears.
- `apps/web/src/api/queries/desk.ts`: `useCorrectCeoDecision` typed with the new response.
- `CorrectDialog.tsx` (CorrectButton dialog): fetch the offer when it opens (any of `actionId`,
  `involvementDecisionId`, `deskItemId`). With an offer:
  - show `DECIDED_FOR_YOU.cantUndoLead` even when the target did not say `irreversible` (Activity and report rows do
    not);
  - if `offer.taken`: a line `COMPENSATION_WORDS.already` + result with link (`data-testid="correct-offer-taken"`) and
    no tick box;
  - else a tick box `offer.label` with `offer.detail` under it (`data-testid="correct-offer"`), **unticked by default**
    (unticked = decline). Ticking it clears and disables "Undo it" and "Do this instead" (and the reverse);
  - send `compensate: true` when ticked. The done view shows `compensation.message` plus a link: card →
    `/cards/<ref>`; agent → the agent's Team page; runs → the project's Environments page for `env`
    (`data-testid="correct-compensation"`). A `refused` result shows as a warning callout, and the correction
    message still shows as success.
- `CeoDecisions.tsx` `CorrectDialog` (desk): the same offer (`deskItemId: item.id`) and tick box
  (`data-testid="ceo-correct-offer"`), sending `compensate`; it excludes `applyNow`. When the response has a
  `compensation`, switch to a done view (Callout + link + Close) instead of closing at once with a toast. Without one,
  keep today's toast-and-close. Show `correction.compensation` in `CorrectionBlock` as one more step ("Way back:
  revert card PAW-60").
- `DecidedForYouSection` and `ActivityTab`: show `compensation` next to "Corrected" (a chip/link).
- Put the copy in `COMPENSATION_WORDS` only. Do not touch `AuthorityTab`/`InvolvementTab` (GWP-525) or
  `SetupInvolvement`/`api/queries/ceo.ts` (GWP-526).

## 5. Acceptance criteria → design

| AC | Where |
| --- | --- |
| Merge offers "create a revert card"; accepting creates one in the right project, referencing the merged change and the decision | Plan step 2 (landed merge, matter set). `createCardIn` in the merged card's project and repository; title, context and requirements name ref, merge commit and the decision. A thread message on the merged card |
| Release offers "deploy the previous release again" for the same target, usual approval | Plan step 5 (same project, env and target; newest-before). `requestRollback` as the accepting Owner or Admin: the same command, approvals and freeze rules as "Go back to an earlier version" |
| Retirement offers "hire again"; same role on same terms | Plan step 4; `hireAgentIn` with role, seniority, runtime, model, effort, capacity, workstation and pre-bench projects; new name (retired names are kept) |
| Undoable decisions show no offer and correct as before | Plan step 3 (inverse or reversible gives null); no offer means the dialog is unchanged and `compensate` is never sent |
| Declining records the correction without creating anything | Unticked box: `compensate` false; `acceptCompensation` is not called |
| Linked to the decision, visible in its history; accepting twice creates nothing | `ceo_compensations` (decision ids + correction/review id), DTO `compensation` on Decided for you, Activity and the desk item; natural key unique per org; check inside `withAppendTx` (cards, hires) or a claim row (release); `offer.taken` hides the box |

Requirement 5 (result shown) is covered by the done views in both dialogs.

## 6. Tests

Server (`apps/server/test/ceo-compensation.test.ts`, DB tests in the style of `ceo-decisions.test.ts` /
`involvement-go-with.test.ts`):
1. Merge: a `section3:large_merge` decision on a card with `finalize_result.mergeCommit` → offer `revert_card`.
   Accepting via `recordCorrection({involvementDecisionId, compensate:true})` creates exactly one card in that project
   (title/context name ref + sha), a thread message on the merged card, and a `ceo_compensations` row with the decision
   id. Accepting again (also via the action or the desk path) gives `already` and the card count is unchanged.
   A merge not landed yet, a PR-only card and `design_approval` → no offer.
2. Release: a `deploy.run` action with a succeeded run and an earlier succeeded run on the same target → offer
   `previous_release`. Accepting gives one rollback run (`commit_source='rollback'`, the previous commit, same target);
   a second accept starts no run. No earlier release, or a newer release since → no offer. Called as a Member → 403
   from the correction itself; as an Admin → allowed.
3. Retirement: `agent.retire` on a benched agent → offer `hire_again`. Accepting hires one agent with the same role,
   seniority, model, workstation and pre-bench projects and a new name; the second accept → `already`. A workstation
   that is not the user's → `refused`, nothing hired, correction recorded.
4. Undoable: an `agent.bench` action (inverse) and a reversible decision → `offer: null`. `compensate:true` creates
   nothing and the correction is recorded as before (existing correction tests keep passing).
5. Decline: an irreversible merge decision corrected with `compensate:false` → correction and memory recorded, no card,
   no row.
6. `compensate` with `remedy:'undo'` → 400. Desk path `correctCeoDecision({compensate:true})` on a retire decision →
   hire and `compensation` in the result, review queued as today.

Web (vitest + RTL, `apps/web/src/test/ceo-front-door.test.tsx` or a new `correct-offer.test.tsx`): the dialog shows the
right label per kind (mock the offer GET), no box without an offer, the box unticked by default; ticking sends
`compensate:true`; unticked sends none; the done view shows card ref / agent / run link; `taken` shows "Already done"
and no box; the desk dialog does the same with `ceo-correct-offer`.

Manual (tester, on a test organisation): correct one merge, one release and one retirement; check the created card,
run and agent, then accept again from another entry point and check nothing new appears.

## 7. Risks and gaps

- **Release decisions only come from the Activity tab and the report list today.** `deploy.run` does not create a
  "Decided for you" entry (switch 9 is not wired into delivery), and Ada cannot publish (`ship_release` needs a
  passkey). The resolver also maps an involvement decision with an `action_id` of class `deploy.run`, so when switch 9
  gets wired the offer appears there without more work.
- **Merge records are written at request time.** Until the merge lands there is no offer. That is deliberate: no
  commit, nothing to revert.
- **Hire again under the CEO limits.** The owner's own hire is not bound by Ada's `maxHiresPerDay`. The plan's
  workstation limit still applies (inside `hireAgentIn`).
- **Rollback skips the gate's test-site/checks/window rules** by design of `requestRollback` (audited as a rollback);
  a freeze still blocks. This is the same as by hand.
- **The `compensate` and `remedy` pair** is limited to one remedy per correction, which is simple and clear.
- Overlap: the shared copy file `decided-for-you.ts` is touched by this card only. GWP-525 and GWP-526 do not change
  it.
