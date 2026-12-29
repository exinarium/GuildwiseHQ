# Describe an app: a draft form and journey from one description (design)

Base branch: `development`. Boards: `docs/design/v2/GW2-round1-boards-corrected.zip` → `describe-1.png`, `describe-2.png`.

## 1. The question

A member describes an app in a sentence or a paragraph. Ada drafts a **form plus a journey** on that member's own
computer. The member reviews the draft, answers the open questions, tweaks it, opens it in the designers and presses
**Make it live**. This design covers:

- how the draft is produced without a model call on the server, and without a second draft format
- how the draft is stored before Make it live, and how Make it live is all or nothing and idempotent
- which limits of today's journeys the draft must state honestly, checked against the code
- whether a small journey addition can make the leave-request example work (R11)
- how the work is cut into build slices with clear seams

## 2. Findings (checked in code)

### 2.1 The project plan path to mirror

| Part | Where | What it does |
|---|---|---|
| Draft store and commands | `apps/server/src/commands/project-plan.ts` | `project_plan_drafts` row (migration `3049_project_plan_drafts.sql`); `startPlanDraft`, `answerPlanQuestion`, `retryPlanDraft`, `redraftPlan`, `discardPlanDraft`, `startFromPlan`; `sendPlanRequest` picks Ada (`agents.role_key='ceo'`), checks that the computer is online and has the capability, and queues `project.plan` with `enqueueRunnerCommand`; `deliver()` after commit; `toDto` turns a stale `drafting` into `failed/timeout`; `applyPlanResult` checks the runner's answer again; `failPlanDraftsOffline` |
| Routes | `apps/server/src/routes/project-plan.ts` | `requireOrg`, body schemas from shared |
| Result wiring | `runner-gateway/handlers.ts:920` (`project.plan` → `applyPlanResult`), `runner-gateway/gateway.ts:177` (offline → `failPlanDraftsOffline`) | |
| Runner | `apps/runner/src/plan/plan.ts` (`PlanRuns`, `runPlan`, `parsePlanAnswer`, `planResultFromText`), `plan/instructions.ts`, `plan/mock-plans.ts`; dispatch in `runner.ts:7597`; capability list `runner.ts:3877` | one read-only session with Ada's runtime and model, in an empty sandbox folder, with no IPC or git token. Works with any adapter that has `startChat`. `accountGate`/`exit.authFailed` → `signed_out` |
| Mock runtime | `apps/runner/src/adapters/mock.ts:93` | detects `PLAN_MESSAGE_TAG` and answers with `mockPlanReply` |
| Shared | `packages/shared/src/projects/plan-run.ts` (payload, `PlanFailureSchema`, result, marker), `api/project-plan.ts` (`PlanDraftDto`) | |
| Secrets | `assertNoSecret` (`project-plan.ts:60`, private), `PLAN_SECRET_MESSAGE` (`'Remove the password or key from the text.'`), `planTextHasSecret` (shared) | |

### 2.2 The create commands are not composable in one transaction today

- `createForm` (`commands/forms.ts:61`) opens its own `withAppendTx` and generates its own id.
- `createJourney` (`commands/journeys.ts:101`) calls `ctx.store.append` **without** a transaction and generates its own id. It checks `assertAuthor` (project `my_role === 'owner'`).
- `publishForm` (`commands/public-forms.ts:152`) reads through `ctx.pool` (`latestDefinition`, `assess`) and then opens its own `withAppendTx`.

So Make it live cannot be all or nothing by calling the three exports one after another. **Decision:** split each one into a
transaction-taking inner function and keep the export as a thin wrapper (§4.3). The rules stay in one place, so this is the
same create path, not a parallel one.

### 2.3 Rights

- Forms: `POST /api/forms` needs `requireOrg(..., { min: 'admin' })`. Only the organisation Owner and Admins can write forms (`routes/forms.ts:24-44`). The web uses the same rule (`Forms.tsx:25`).
- Journeys: `createJourney` → `assertAuthor(project)` → `project_members.role = 'owner'` for that project (`authz/scope.ts:68`). The web exposes this as `ProjectDto.myRole` (`'owner' | 'manager'`). Today the "New journey" button is not hidden for anyone.
- Because the draft makes **both** a form and a journey, "may describe an app" = **organisation Owner or Admin AND `myRole === 'owner'` on the target project**. A new shared helper `canDescribeApp` holds this rule (§4.1).

### 2.4 Honest limits (R10), confirmed

| Limit | Code |
|---|---|
| Step kinds are only `workflow`, `wait`, `gate`, `webhook_call`, `pr_review` | `journeys/schema.ts:47-53` |
| A condition reads `source: 'card' \| 'record'` only. A record has `type`, `status` and `visits`. There is no form-answer source | `journeys/schema.ts:21-27`, `journeys/validate.ts:24,75` |
| Approvers are `org_owner`, `org_role` (`owner`\|`admin`), `project_owner` and `member` (one user id). There is no "manager of this person" | `journeys/steps-wait.ts:38-43`, `journeys/approvers.ts:17` |
| No calendar, message or data-table step | union above |
| A journey runs on one record of type `client`, `matter` or `deal` | `journeys/schema.ts:3` |
| A form-wait link "via desk" goes to the **project owner** as a Desk task ("Send the personal form link to …") | `journeys/waits.ts:249` (`defaultAddressee` → `project_owner`) |
| A form wait on an unpublished form is refused when the run reaches it ("Publish the form of this wait.") | `journeys/waits.ts:~209` |
| Publishing needs an active storage connection for the answers and for every file field | `public-forms.ts:152-163` |
| **Form answers are not stored by the server.** The server keeps only storage references (`form_submissions.answers_refs`). The content goes to the firm's storage through the runner and is then dropped | `public-forms/routes.ts:173`, `migrations/2830_public_forms.sql` |
| Starting an instance needs **zero** validation errors (warnings are fine) | `commands/journeys.ts` `startInstanceIn` (`journey_invalid`) |

### 2.5 R11, the optional addition (condition on a form number): not small, so not taken

The server never holds a form answer. A handoff condition such as `days >= 5` would need one of two things:

- (a) the server stores the chosen answer values. That breaks "form answers stay where they are stored today".
- (b) a new runner round trip that reads the answers file back from the firm's storage when the wait ends. This needs a new
  runner command and payload, a new condition source (`form`, with a field id) and validation that the field is a number
  field of the waited form. Handoff selection would wait on an async answer. The computer being offline at decision time
  leaves the run stuck. The designer needs UI for the new source.

Estimate for (b): about 600-900 changed lines across shared, server, runner and web, plus tests. That is a large card on its
own, not a small addition. **Recommendation:** do not build it here. Filed as a backlog suggestion with this cost. The
leave-request draft shows the honest "cannot do yet" note with the nearest thing that works today (§4.1 catalogue):
"HR approves every request after the manager. Remove that step in the designer if you do not want it."

## 3. Options considered

| Topic | Options | Choice | Why |
|---|---|---|---|
| Draft format | (1) a new app spec turned into a form and journey at the end; (2) the existing `FormDefinition` + `JourneyDefinition` plus a thin wrapper for questions and notes | **2** | R6: no second format. The designers and the create commands take the same objects |
| Form id inside the journey | (1) link at Make it live by name; (2) **reserve** the form id and journey id on the draft row when it is created | **2** | The form-wait step carries a real uuid from the start, so the journey validates as is. Open in designer and Make it live reuse the same ids, which makes them idempotent: the primary key cannot be created twice |
| Questions | (1) one question at a time through the model, like the plan; (2) typed questions bound to a step, answered by choice without a model call, plus free-text questions that trigger a redraft | **2**, plus the plan-style `question` state for a description too vague to draft | Choice answers are deterministic, and the server checks them against the organisation (members, workflows, storage). This keeps "never invent" in code |
| Open in designer | (1) load the definition into an unsaved designer; (2) create a normal form or journey through the same create path with the reserved id | **2** | The journey designer only opens saved journeys, and "New journey" already creates first and then opens. A form without a publication is the form designer's normal draft. R7 allows exactly this |
| Make it live | create form + journey; or create form + **publish** form + create journey | **create + publish + create, one transaction** | Without publishing, the first form wait of a run is refused, so "one real run can be started" would be false. Publishing uses the existing publish rules |
| Runner session code | mirror `runPlan`, or extract its session part | **extract** into `plan/ada-session.ts`, with plan messages and ids passed in unchanged | Avoids copying about 90 lines. `apps/runner/test/project-plan.test.ts` must pass **unchanged** as the guard |
| R11 addition | build a small condition, or note the limit | **note the limit + backlog suggestion** | §2.5 |

## 4. Design

### 4.1 Shared (`packages/shared`), slice A

New folder `packages/shared/src/app-draft/` (exported from the package index), plus `api/app-draft.ts`.

**`app-draft/run.ts`** (mirrors `projects/plan-run.ts`; no import cycle with `protocol/runner.ts`):

```ts
export const APP_DRAFT_CAPABILITY = 'app-draft:1';
export const APP_DRAFT_TIMEOUT_MS = 4 * 60_000;   // same as the plan
export const APP_DRAFT_STALE_MS = 6 * 60_000;
export const APP_DRAFT_JSON_MARKER = '===APP-DRAFT-JSON===';
export const APP_DRAFT_MESSAGE_TAG = '<!--app-draft-->';

export const AppDraftFactsSchema = z.strictObject({
  workstationId: z.uuid(), computerName: z.string().max(120),
  formId: z.uuid(),                          // the reserved id every form wait points at
  project: z.strictObject({ id: z.uuid(), name: z.string().max(200) }),
  members: z.array(z.strictObject({ userId: z.uuid(), name: z.string().max(120) })).max(500),
  workflows: z.array(z.strictObject({ key: z.string(), name: z.string().max(200) })).max(200),
});
export const AppDraftPayloadSchema = z.strictObject({
  requestId: z.uuid(), draftId: z.uuid(), attempt: z.number().int().min(1),
  ada: /* same shape as ProjectPlanPayload.ada */,
  description: z.string().trim().min(3).max(2000),
  tweaks: z.array(z.string().max(500)).max(10),
  exchanges: z.array(PlanExchangeSchema).max(10),   // text questions and their answers
  previous: AppDraftSchema.nullable(),              // the current draft, so a Tweak changes it instead of starting over
  facts: AppDraftFactsSchema,
});
export const AppDraftRunResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('draft'), requestId: z.uuid(), draft: AppDraftSchema }),
  z.strictObject({ outcome: z.literal('question'), requestId: z.uuid(), question: PlanQuestionSchema }),
  z.strictObject({ outcome: z.literal('failed'), requestId: z.uuid(), code: PlanFailureSchema, message: z.string().max(400) }),
]);
```

Failure codes reuse `PlanFailureSchema` (`offline`, `outdated`, `signed_out`, `bad_output`, `timeout`, …). There is no
second enum.

**`app-draft/schema.ts`**: the draft is the existing schemas plus a thin wrapper.

```ts
export const CANNOT_DO_YET = 'Guildwise cannot do this part yet';
export const APP_DRAFT_LIMITS = {          // the nearest thing that works, written once and kept true to §2.4
  form_answer_condition: { what: 'A step cannot choose its path from a form answer.',
    nearest: 'Let every request go through the extra approval step, or let the approver decide.' },
  manager_of_person:    { what: 'An approver cannot be "the manager of this person".',
    nearest: 'Name one member, or use the Owner, the Admins or the project owner.' },
  calendar:             { what: 'There is no calendar step.',
    nearest: 'Add a web hook step in the journey designer that calls your calendar tool.' },
  messaging:            { what: 'There is no step that sends a chat message.',
    nearest: 'Add a web hook step in the journey designer that calls your chat tool.' },
  data_table:           { what: 'There is no data table.',
    nearest: 'The answers are kept in the storage folder of the form. A web hook step can send them on.' },
} as const;
export const CannotDoSchema = z.discriminatedUnion('limit', [
  ...Object.keys(APP_DRAFT_LIMITS).map(k => z.strictObject({ limit: z.literal(k), wish: z.string().trim().min(1).max(200) })),
  z.strictObject({ limit: z.literal('other'), wish: z.string().trim().min(1).max(200), nearest: z.string().trim().min(1).max(200) }),
]);
export const AppDraftQuestionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('approver'), key: z.string(), stepId: StepIdSchema, text: z.string().max(300) }),
  z.strictObject({ kind: z.literal('workflow'), key: z.string(), stepId: StepIdSchema, text: z.string().max(300) }),
  z.strictObject({ kind: z.literal('storage'),  key: z.literal('storage'), text: z.string().max(300) }),
  z.strictObject({ kind: z.literal('text'),     key: z.string().regex(/^text:[a-z0-9_]{1,40}$/), text: z.string().max(300), stepId: StepIdSchema.optional() }),
]);
export const AppDraftSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  summary: z.string().max(500).default(''),
  form: FormDefinitionSchema,          // the existing schema
  journey: JourneyDefinitionSchema,    // the existing schema
  questions: z.array(AppDraftQuestionSchema).max(8),
  cannotDo: z.array(CannotDoSchema).max(8),
});
export const AppDraftAnswerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('approver'), approver: JourneyApproverSchema }),
  z.strictObject({ kind: z.literal('workflow'), workflowKey: z.string().min(1) }),
  z.strictObject({ kind: z.literal('storage'),  connectionId: z.uuid() }),
  z.strictObject({ kind: z.literal('text'),     text: z.string().trim().min(1).max(500) }),
]);
```

Question keys are deterministic: `approver:<stepId>`, `workflow:<stepId>`, `storage`, and `text:<slug>`. This is what
lets a Tweak keep the answers that still apply.

**`app-draft/check.ts`**, the one checker used by the runner (to build its result) and again by the server (on the
untrusted result):

`parseAppDraftAnswer(text)` reads the last `APP_DRAFT_JSON_MARKER` block → `{kind:'draft', ...}` or
`{kind:'question', question}`, or null.

`checkAppDraft(raw, facts, userTexts): { ok: true; draft } | { ok: false; reason }`. In order:

1. `validateFormDefinition(raw.form)` must be ok. Otherwise the reason is the first issue.
2. `JourneyDefinitionSchema.safeParse(raw.journey)` must succeed.
3. Allowed step kinds: `workflow`, `wait` (waitFor absent, `form`, `duration` or `date`), `gate`, `webhook_call`. A `pr_review` step or a `webhook` wait is refused ("a step the draft cannot use").
4. Normalise. The model never decides these, so it cannot invent them:
   - every form wait gets `formId = facts.formId`
   - every form destination `connectionId = null`
   - a `member` approver whose userId is not in `facts.members` → approver removed and an `approver:<stepId>` question added
   - a `workflowKey` not in `facts.workflows` → `null` and a `workflow:<stepId>` question added
   - a `webhook_call` URL that does not appear literally in the user's own texts (description, tweaks, answers) → URL `''` and a `text:<stepId>_url` question added ("Which address should '<label>' call?")
   - webhook `workstationId = facts.workstationId`
   - a gate without an approver and a workflow step without a key each get their question if it is missing
   - the `storage` question is always added
5. Secrets: walk every string of the draft. If `planTextHasSecret` matches any of them → not ok ("the draft held a password or key").
6. `validateJourney(def, { enabledWorkflowKeys: facts.workflows, publishedFormIds: [facts.formId] })`. Errors are allowed **only** when their `stepId` has an open question that resolves them (`no_workflow` ↔ `workflow:`; `no_url` ↔ `text:<id>_url`). Any other error → not ok, with that error's message.
7. Limits on the number of questions and notes are enforced by the schema.

`applyAppDraftAnswers(draft, answers): { form; journey; open: AppDraftQuestion[] }` is pure:

- approver answer → `gate.approver`
- workflow answer → `workflowKey`
- storage answer → `answersDestination.connectionId` and every file field's `destination.connectionId`
- text answer → marks that question answered. Its effect arrives through the redraft.

`open` lists the questions still without an answer.

`carryAnswers(oldAnswers, newDraft)` keeps an answer when the new draft has a question with the same key and kind and
(when step-bound) the step still exists.

`whoDoesWhat(draft, names)` and `cardsAndScreens(draft, names)` are pure derivations. The two panels are never model text:

- form wait via desk → "Project owner: sends the form link (Desk task)" and "The person on the record: fills in <form title>"
- gate → "<approver name / Owner / Admins / Project owner / Not chosen yet>: <question>"
- workflow → "<workflow name>: works the card '<label>'"
- webhook_call → "<computer name>: calls <host>"
- Cards and screens:
  - "Form page: <title>"
  - "Desk task: send the form link"
  - "Desk question: <gate question>"
  - "Card on the board: <label>"
  - "Run page: follow each request"

There is **no data-table panel** and no phone/passkey line.

**`app-draft/examples.ts`**: `APP_DRAFT_EXAMPLES` (three chips: id, label, text) and `LEAVE_REQUEST_EXAMPLE` (the field's
placeholder). These texts are used by the web, the mock runtime and the E2E spec:

- Leave (placeholder): "Staff ask for leave in a form. Their manager approves. If it is longer than 5 days, HR must also approve. Then update the team calendar and tell the team."
- `quote` "Quote a freelance job": "A client asks for a quote in a form with the job, the deadline and the budget. I review it and approve or turn it down."
- `onboard` "Onboard a client": "A new client fills in an intake form with their company details. An admin checks it and approves. Two days later we send a short check-in form."
- `triage` "Triage support tickets": "Customers report a problem in a form with how urgent it is. Someone on the team approves the fix, then our support workflow handles it."

**`authz/index.ts`**: `canDescribeApp({ orgRole, projectRole }) = isOrgManager({orgRole}) && projectRole === 'owner'`.
The web button uses "any project with `myRole === 'owner'`".

**`api/app-draft.ts`**:

```ts
export const APP_DRAFT_STATES = ['drafting', 'question', 'ready', 'failed', 'live'] as const;
export const AppDraftDtoSchema = z.object({
  id, version, state, phase: z.enum(['sent','received']).nullable(), failure: PlanFailureSchema.nullable(),
  description: z.string(), tweaks: z.array(z.string()), question: z.string().nullable(),
  project: { id, name },
  draft: AppDraftSchema.nullable(),                 // kept while a Tweak redrafts, so a failure never loses it
  answers: z.record(z.string(), AppDraftAnswerSchema),
  open: z.array(AppDraftQuestionSchema),            // computed by applyAppDraftAnswers
  choices: { members: [{userId,name}], workflows: [{key,name}], storage: [{id,name}] },
  opened: { formId: z.uuid().nullable(), journeyId: z.uuid().nullable() },
  live: z.object({ formId, journeyId, publicUrl: z.string().nullable() }).nullable(),
  computer, computers, offlineSince, updatedAt,
});
// requests: Start {description, projectId, workstationId?}; Tweak {version, text}; Answer {version, key, answer: AppDraftAnswerSchema};
// Open {part: 'form'|'journey'}; Live {version}; list item {id, name|null, state, updatedAt}
```

`protocol/runner.ts`: add the command types `app.draft` and `app.draft.cancel` next to `project.plan`.

### 4.2 Runner (`apps/runner`), slice B

- `src/plan/ada-session.ts` (extracted from `runPlan`): `runAdaReadOnly(deps, { requestId, agentIdPrefix, stopTag, ada, instructions, prompt, timeoutMs, words }, signal)` → `{ text } | failure`. `runPlan` calls it with its current prefix `project-plan-`, stop tag `project_plan` and its exact messages. **`test/project-plan.test.ts` must pass unchanged.**
- `src/app-draft/draft.ts`: `AppDraftRuns` (same live-run map and `cancel` as `PlanRuns`). `appDraftResultFromText(payload, text)`: parse → `question` or `checkAppDraft(…, facts, userTexts)` → `draft`, or `failed/bad_output` with the reason.
- `src/app-draft/instructions.ts`: Ada's instructions. Who she is, read only, the allowed step kinds and their JSON, the approver kinds, record types `client|matter|deal`, "never name a person, tool, channel, calendar or database the owner did not give; ask instead", the `cannotDo` limits list (rendered from `APP_DRAFT_LIMITS`), and the answer format. The prompt contains `APP_DRAFT_MESSAGE_TAG`, the description, tweaks, Q/A, the previous draft JSON and the facts (project, member names, workflow names).
- `src/app-draft/mock-drafts.ts`: scripted answers for the leave example and the three examples. Hooks:
  - `[mock:bad-json]` (not JSON)
  - `[mock:bad-shape]`
  - `[mock:bad-form]` (fails `validateFormDefinition`)
  - `[mock:bad-journey]` (fails `validateJourney`)
  - `[mock:empty]`
  - `[mock:unknown-person]` (member id not in facts → becomes a question)
  - `[mock:secret]`
  - `[mock:vague]` → a `question` answer
  - `[mock:signed-out]` → the mock session ends with `authFailed` so `runAdaReadOnly` maps it to `signed_out`
  - `[mock:slow]` as for the plan
- `adapters/mock.ts`: branch on `APP_DRAFT_MESSAGE_TAG` like `PLAN_MESSAGE_TAG`. The CEO-intake branch must not catch it (today `roleKey==='ceo' && !planning`).
- `runner.ts`: `this.appDrafts = new AppDraftRuns(...)`, dispatch `app.draft` / `app.draft.cancel` next to `project.plan`, and add `APP_DRAFT_CAPABILITY` to the capability list.

Mock leave draft (expected shape):

- record type `matter`
- form "Leave request": `leave_type` dropdown [Annual, Sick, Family, Unpaid]; `start_date` date; `days` number min 1; `reason` long text
- `s1` wait form (send via desk, 5 days, remind)
- `s2` gate "Manager approves", no approver → `approver:s2`
- `s3` gate "HR approves", no approver → `approver:s3`
- handoffs: s1 done→s2, s2 approved→s3, s2 rejected→end, s3 approved/rejected→end
- `cannotDo`: `form_answer_condition` ("HR only when over 5 days"), `manager_of_person`, `calendar`, `messaging`
- plus `storage` from the checker

### 4.3 Server (`apps/server`), slice C

**Migration** `migrations/3085_app_drafts.sql` (next free number; check at build time):

```sql
CREATE TABLE IF NOT EXISTS app_drafts (
  id uuid PRIMARY KEY, org_id uuid NOT NULL, user_id uuid NOT NULL, project_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('drafting','question','ready','failed','live')),
  phase text, failure text, question text,
  description text NOT NULL, tweaks jsonb NOT NULL DEFAULT '[]', exchanges jsonb NOT NULL DEFAULT '[]',
  draft jsonb, answers jsonb NOT NULL DEFAULT '{}',
  form_id uuid NOT NULL UNIQUE, journey_id uuid NOT NULL UNIQUE,      -- reserved at creation
  form_opened_at timestamptz, journey_opened_at timestamptz, live_at timestamptz,
  workstation_id uuid, attempt integer NOT NULL DEFAULT 0, request_id uuid, command_id uuid, sent_at timestamptz,
  version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS app_drafts_user ON app_drafts (org_id, user_id, updated_at DESC);
```

**`commands/app-drafts.ts`** mirrors `project-plan.ts`. Reuse `assertNoSecret` and `userComputers` by **exporting** them
from `project-plan.ts`. That is a pure export, with no behaviour change. Every command checks `isOrgManager` (the route
also does), and start, open-journey and live also check the project author (the same `loadVisibleProject` +
`my_role === 'owner'` rule as `assertAuthor`; export `assertAuthor` from `journeys.ts` and reuse it).

- `listAppDrafts`, `getAppDraft(id)`: the caller's own drafts only (`org_id`, `user_id`), otherwise 404. `toDto` handles the stale `drafting` → `failed/timeout` and the `sent` → `received` phase exactly like the plan. `choices` comes from the DB: active org members, the project's `enabledWorkflows`, active storage connections.
- `startAppDraft({description, projectId, workstationId?})`: `assertNoSecret(description)`; no active computer → 409 `no_computer`; at most 10 non-live drafts per user (409 `too_many_drafts`); insert with fresh `form_id` and `journey_id`; `sendAppDraftRequest`.
- `sendAppDraftRequest(ctx, db, row)`: the same checks as `sendPlanRequest` (Ada missing → `error`, paused → `ada_paused`, offline → `offline`, no `APP_DRAFT_CAPABILITY` → `outdated`). It builds the payload with facts and enqueues `app.draft`. Unlike the plan it **keeps `draft`** while redrafting.
- `answerAppDraft({version, key, answer})`: the key must be an open question of the same kind.
  - `approver` member must be an active org member; `workflow` key must be enabled in the project; `storage` connection must be active in the org. These are stored with no model call.
  - `text`: `assertNoSecret`, store it, append `{question, answer}` to `exchanges`, then redraft.
  - In state `question` (Ada's plan-style question) the answer is text only and redrafts.
- `tweakAppDraft({version, text})`: `assertNoSecret(text)`; max 10 tweaks; `cancelCommand` if drafting; redraft.
- `retryAppDraft`: only from `failed`.
- `discardAppDraft`: delete the row, cancel the command. A `live` draft is never deleted.
- `applyAppDraftResult(ctx, payload, ok, result)` (wired in `handlers.ts` for `app.draft`, plus a terminal no-op for `app.draft.cancel`):
  - ignore a late result (request id or state mismatch)
  - re-run `checkAppDraft` with **fresh** facts (a member may have left)
  - on success: `state='ready'`, the new draft, `answers = carryAnswers(old, new)`, version+1
  - not ok → `failed/bad_output`, keeping the previous draft
  - blank the command payload afterwards
- `failAppDraftsOffline(db, ws)` is wired in `gateway.ts` next to `failPlanDraftsOffline`.
- `openAppDraftPart({part})`, one `withAppendTx`. A second call returns the same id.
  - `form`: if not yet opened → `createFormIn(tx, ctx, who, form-with-answers, { formId: row.form_id })` and set `form_opened_at`. The form is unpublished, which is the designer's normal draft.
  - `journey`: project author check; if the journey has a form wait and the form is not opened, open the form first (so the designer never shows a dangling form id); `createJourneyIn(tx, ctx, who, project, journey-with-answers, { journeyId: row.journey_id })`; set `journey_opened_at`.
  - After a part is opened the designer owns it. Results of later Tweaks do not change that part. When both parts are opened, Tweak is refused (409 `draft_in_designer`).
- `makeAppLive({version})`, **one `withAppendTx`**:
  1. `SELECT … FOR UPDATE` the draft (own org and user).
  2. If `state === 'live'` → return `{formId, journeyId, publicUrl}` (any version): the second press returns the same set.
  3. Version must match (409 `draft_changed`) and state must be `ready` (409 `draft_not_ready`). `applyAppDraftAnswers(...).open` must be empty (409 `questions_open`, "Answer every question first.").
  4. Form: if it is not opened, `createFormIn(tx, …, { formId })`. If it is opened, read its latest version through `tx` (it must exist, be active and be in the org).
  5. `publishFormIn(tx, ctx, who, formId)`: `destination_missing` / `unsupported_file_types` are refused as today.
  6. Journey: if it is not opened, `createJourneyIn(tx, …, { journeyId })`. `assertAuthor` runs inside. Either way, `validationFor(tx, project, def)` must have **no errors** (422 `journey_invalid` with the issues) so that a run can start.
  7. Set `state='live'`, `live_at`, version+1.

  Any throw rolls everything back: no form, no publication, no journey.

**Refactor for one transaction (no behaviour change for existing callers):**

- `forms.ts`: `createFormIn(tx, ctx, who, input, opts?: {formId?})`. It does the `checked` + `checkLogo` + `appendVersion` and returns the id. `createForm` = `withAppendTx(createFormIn)` + `getForm`.
- `journeys.ts`: `createJourneyIn(tx, ctx, who, body, opts?: {journeyId?})`, the same body as today but taking `tx`. `createJourney` wraps it in `withAppendTx`. Today it appends without a transaction; wrapping it in one is safe and matches `saveJourney`. `ctx.store.append([...], { tx })`.
- `public-forms.ts`: `publishFormIn(tx, ctx, who, formId)`, with `latestDefinition`/`assess` taking a `Queryable` (`tx`) so that a form created in the same transaction is visible. `publishForm` wraps it.

**`routes/app-drafts.ts`** (registered in `app.ts` next to `projectPlanRoutes`). All routes use
`requireOrg(ctx, req, { min: 'admin' })`:

- `GET /api/app-drafts`
- `POST /api/app-drafts` (201)
- `GET /api/app-drafts/:id`
- `POST /api/app-drafts/:id/tweak`
- `POST /api/app-drafts/:id/answer`
- `POST /api/app-drafts/:id/retry`
- `POST /api/app-drafts/:id/open`
- `POST /api/app-drafts/:id/live` (201 on first creation, 200 on repeat)
- `DELETE /api/app-drafts/:id`

### 4.4 Web (`apps/web`), slice D

- `api/queries/app-drafts.ts`, modelled on `queries/project-plan.ts`: `useAppDrafts`, `useAppDraft(id)` (polls every 3 s while `drafting`), `useStartAppDraft`, `useTweakAppDraft`, `useAnswerAppDraft`, `useRetryAppDraft`, `useOpenAppDraftPart`, `useMakeAppLive`, `useDiscardAppDraft`.
- `components/journeys/DescribeAppButton.tsx`: renders only when `canDescribeApp` holds (org role from `useMe`, any project with `myRole === 'owner'` from `useProjects`). It goes to `/apps/describe` (with `?project=<id>` when the Journeys page has one selected). Add it to the `PageHeader` actions of `Journeys.tsx` (next to New journey) and `Forms.tsx` (next to New form).
- `pages/describe-app/DescribeApp.tsx` at `/apps/describe` (board describe-1):
  - Hero title "What should the app do?" and lead "Say it like you would to a colleague. Guildwise drafts the form, the journey, who does what, and the cards. You change anything before it goes live."
  - Project select: only projects with `myRole === 'owner'`, hidden when there is one.
  - Text field "Your idea", with the leave text as its placeholder. "Try:" chips from `APP_DRAFT_EXAMPLES` fill the field.
  - "Start from a template" opens the existing `JourneyTemplateGallery` dialog, using the same `useCreateJourney` call as `Journeys.tsx`.
  - "Draft the app" posts, then goes to `/apps/describe/:id`.
  - Info note: "Guildwise asks before it guesses, and it never gets more authority than it was given."
  - Below: "Your drafts" list (reopen; state badge).
  - Errors: secret → the server's `PLAN_SECRET_MESSAGE`; `no_computer` → "No computer of yours is online. Connect one first." with a link to the Computers page.
- `pages/describe-app/AppDraftPage.tsx` at `/apps/describe/:id` (board describe-2):
  - Header "Draft: <name>", with sub-line "Generated from your description. Nothing is live yet."
  - Buttons Tweak (dialog with one sentence), Open in designer (menu: Form / Journey) and Make it live (disabled while `open.length > 0` or state is not `ready`).
  - Banner "Needs your answer". Each open question has its control: an approver select built from `choices` (members, Owner, Admins, Project owner), a workflow select, a storage select (when there is none: "Add a storage connection first" with a link to Integrations), or a text field.
  - "Guildwise cannot do this part yet" notes: wish + `APP_DRAFT_LIMITS[limit].nearest`.
  - Panels: Form (a read-only render of the fields, reusing the form builder's preview component, with "Open form designer"), Journey (numbered steps with a kind icon and sub-line, with "Open"), Who does what (`whoDoesWhat`), and Cards and screens (`cardsAndScreens`).
  - A part already in a designer shows "In the designer: change it there" with a link.
  - After Make it live: "Live" with links to the form, the journey and "Start a run" (the journey designer's existing start dialog).
- States, each with its own `data-testid` and message:
  - `drafting` (sent/received): "<Ada> is drafting on <computer>…"
  - `question`: Ada's question and an answer field
  - `failed/offline`: "<computer> is offline. Your description is saved." + Try again
  - `failed/signed_out`: "The AI sign-in on <computer> has expired." + a link to the AI sign-in page + Try again
  - `failed/bad_output`: "The answer could not be used. Nothing was created." + Try again
  - `timeout`, `outdated`, `usage_limit`, `ada_paused`, `error`
  - reopened: the same page from "Your drafts", with its answers kept

  Put the texts in `pages/describe-app/words.ts` (do **not** edit `new-project/words.ts`).
- Phone width: panels are a one-column grid below `md`. Header buttons wrap, and Make it live stays reachable.
- `router.tsx`: add `/apps/describe` and `/apps/describe/:id`. `help/page-help-content.ts`: add an entry for `/apps/describe` and an alias `/apps/describe/:id` → `/apps/describe` in `pageHelp.ts` `PAGE_HELP_ALIAS`. The existing page-help coverage test must stay green.

### 4.5 Docs and E2E, slice E

- `help/page-help-content.ts`, `/apps/describe` entry: what it does, the controls, and the R10 limits in plain words.
- `docs/USER-GUIDE.md`: new **4.33a "Describe an app"** after 4.33 Journeys. It covers the flow, the questions, Open in designer, Make it live (it creates and publishes the form and creates the journey; pressing it again changes nothing), and a "What it cannot do yet" list matching `APP_DRAFT_LIMITS` and §2.4: record types, conditions, approvers, no calendar, message or data-table step, and the form link Desk task to the project owner.
- E2E (tester, new spec `e2e/tests/describe-app.spec.ts`, fake runtime as in `project-plan.spec.ts`: runner paired, Ada set to runtime `mock`). The org seed needs one storage connection (see `journey-waits.spec.ts`/forms specs) and one project the user owns.

### 4.6 R11 optional addition, slice F: not taken

See §2.5. Filed on the backlog as a suggestion, with its cost.

## 5. Build slices (the split)

My role has no command for creating cards, so the split is recorded here as ordered slices with clear seams. Each slice
is one reviewable commit (or a few) on this card's branch, in this order. If the BA wants them as separate cards, A→B→C→D→E
are the cards and each depends on the previous one.

| Slice | Seam | Files | Tests |
|---|---|---|---|
| A Shared contract | pure types and checks, no I/O | `packages/shared/src/app-draft/*`, `api/app-draft.ts`, `authz/index.ts`, `protocol/runner.ts`, index exports | `packages/shared` unit |
| B Runner drafting | needs A | `apps/runner/src/plan/ada-session.ts` (extract), `src/app-draft/*`, `adapters/mock.ts`, `runner.ts` | `apps/runner/test/app-draft.test.ts`; `project-plan.test.ts` unchanged |
| C Server store + Make it live | needs A | migration, `commands/app-drafts.ts`, `routes/app-drafts.ts`, `app.ts`, `handlers.ts`, `gateway.ts`, tx-inner refactor of `forms.ts`/`journeys.ts`/`public-forms.ts`, exports in `project-plan.ts` | `apps/server/test/app-drafts*.test.ts`; forms, journeys, public-forms and project-plan suites unchanged |
| D Web | needs A (C for live use) | §4.4 | `apps/web/src/test/describe-app*.test.tsx`, nav/page-help tests |
| E Docs + E2E | needs B-D | USER-GUIDE, page help, new E2E spec (tester) | E2E |
| F R11 addition | not taken | backlog suggestion | none |

## 6. Acceptance criteria → design

| AC | Design |
|---|---|
| Button only for those who may create journeys; server refuses others | `canDescribeApp` + `DescribeAppButton` (§4.4); routes `min: 'admin'` + project-author check on start, open journey and live (§4.3) |
| "What should the app do?" page contents | `DescribeApp.tsx`, `APP_DRAFT_EXAMPLES`, template gallery reuse, note text (§4.4) |
| Request goes to the user's computer, no server model call, any runtime | `sendAppDraftRequest` → `app.draft` runner command; `runAdaReadOnly` uses Ada's adapter; server test mirrors `project-plan-no-model.test.ts`; E2E with `mock` |
| Draft page header, buttons, panels | `AppDraftPage.tsx`; panels derived by `whoDoesWhat`/`cardsAndScreens` |
| "Needs your answer"; Make it live disabled and refused | `applyAppDraftAnswers().open`; button disabled; server 409 `questions_open` |
| Existing validators; failure → unusable with retry, nothing created | `checkAppDraft` uses `validateFormDefinition`, `JourneyDefinitionSchema`, `validateJourney`; runner and server both check; `failed/bad_output` + Try again; nothing is created before Open or Live |
| Nothing exists outside the draft before Make it live; Open in designer works | `app_drafts` row only; `openAppDraftPart` creates through `createFormIn`/`createJourneyIn` with reserved ids, then the designers open `/forms/:id` and `/journeys/:id` |
| Make it live: existing create commands, user's rights, all or nothing, idempotent | one `withAppendTx` with `createFormIn` + `publishFormIn` + `createJourneyIn` (`assertAuthor` inside); reserved ids + `FOR UPDATE` + `state='live'` short-circuit |
| Never invents; unknowns become questions; secrets refused | the checker's normalisation step 4 (members, workflows, URLs, storage always asked) + `assertNoSecret` on description, Tweak and text answers + the secret walk on the answer |
| "Guildwise cannot do this part yet" + nearest; no panel for missing features | `CannotDoSchema` + `APP_DRAFT_LIMITS`; no data-table panel |
| States and phone width | §4.4 states list, each with a `data-testid`; responsive grid |
| Leave + 3 examples open in both designers; one run starts after live | mock drafts (§4.2) answer-able to zero journey errors; Make it live publishes the form, so a run's first form wait gets its link |
| Tweak makes a new version and keeps the answers that still apply | `tweakAppDraft` → redraft with `previous`; `carryAnswers` by deterministic keys |
| Help page + user guide state the limits | §4.5 |
| New project and project plan unchanged | only `export` keywords added in `project-plan.ts`; `runPlan` extraction guarded by the unchanged `project-plan.test.ts`; web `new-project/*` untouched; `project-plan.spec.ts` unchanged |

## 7. Test plan

- **Shared:**
  - the four mock drafts pass `checkAppDraft`, and after answering they give a journey with zero `validateJourney` errors
  - rejected: an unknown step kind (`pr_review`), a webhook wait, a condition with `source: 'form'` (schema), an approver kind `manager`, a missing form title or confirmation text, a duplicate field id, and an error not tied to a question
  - normalisation: an unknown member becomes a question; an unknown workflow becomes a question; a URL not in the user text becomes a question; storage is always asked
  - a secret in a label is refused
  - `applyAppDraftAnswers`; `carryAnswers` keeps and drops correctly
  - `whoDoesWhat`/`cardsAndScreens` never output a name that is not in the inputs
- **Runner:**
  - `appDraftResultFromText` for: not JSON, wrong shape, invalid form, invalid journey, empty, unknown person (→ draft with a question), secret, question answer
  - `AppDraftRuns` resend dedupe and cancel
  - signed-out → `signed_out`
  - `project-plan.test.ts` unchanged and green
- **Server:**
  - start, tweak, answer (choice and text), retry, reopen (GET by id after time passes; stale → timeout)
  - no model call (mirror `project-plan-no-model.test.ts`)
  - a Member and a non-author Admin are refused (403)
  - a secret in the description, a Tweak or a text answer → 422 `plan_secret` with `PLAN_SECRET_MESSAGE`
  - live refused while questions are open
  - live creates the form, its publication and the journey under the user's id
  - live rolls back all three when the journey create fails (for example the user lost project ownership, or the journey is invalid)
  - a second live returns the same ids and the counts of `forms`/`journeys` are unchanged
  - no `forms`/`journeys` row exists for the reserved ids before Open/Live
  - Open form/journey is idempotent
  - offline → `failed/offline`; a late result is ignored
  - the existing `project-plan*.test.ts`, `forms.test.ts`, journeys and public-forms suites pass unchanged
- **Web:** button hidden for a Member and for an Admin who owns no project; page texts; chips fill the field; Make it live disabled with open questions; every state's message; phone-width render.
- **E2E (tester):** the full path from both headers; leave + 3 examples; answer, Tweak, Open both designers, Make it live, start one run; offline, signed-out, bad answer + retry, reopen, the cannot-do notes (calendar and manager-of-person), phone width, the button hidden for a Member.

## 8. Risks

- **Transaction refactor** of `createForm`/`createJourney`/`publishForm` touches live paths. Keep the exported signatures and responses identical. `createJourney` gains a transaction, which only makes it safer. Run the full forms, journeys and public-forms suites.
- **`runPlan` extraction** could change plan behaviour. The messages, agent id prefix and stop tags must be passed through unchanged, guarded by the unchanged plan tests. If that proves fiddly, mirroring is acceptable, but the plan code must stay as it is.
- **Model honesty:** the checker, not the prompt, guarantees "never invents" and "no unsupported step". Keep `APP_DRAFT_LIMITS` in step with the schema if journeys gain features. A unit test should fail when a new `JourneyStepSchema` kind appears (assert the kind list).
- **Publishing at Make it live** needs an active storage connection. If the organisation has none, the storage question explains it and Make it live stays disabled. This is honest, but the E2E seed must include a connection.
- **Mock adapter** routing: the CEO-intake branch catches `roleKey==='ceo'` messages without the plan tag. Add the app-draft tag check before it.
