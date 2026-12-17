# GWP-240 (2.0 B4): Ada drafts the project plan: design

Date: 2026-12-16. Status: design. Build after B1 (GWP-243, stack catalogue) and B3 (GWP-241, crews and capacity) have
merged. The work is split into five build slices (section 9), done in order by one builder.

## 1. The question

From one sentence, a picked starting point or an existing repository, Ada (the chief of staff, today's CEO agent) drafts
a project plan on the user's own computer. The web shows the plan as the six sections drawn on np-02 to np-05 (computer)
and p-11 (phone). The user can open each section and change it. The plan is a draft that survives a reload and a new
browser session. Nothing is created until "Start the project". If the input is too vague, Ada asks a question that starts
with "I need to know" instead of guessing. The server only relays: it makes no model call and stores no git, AI or
database sign-in.

## 2. Design sources checked

All the boards this card names are in the project vault (`projects/gwp/docs/`): the board PDFs
(`files/gw2-boards-2-new-project.pdf`, `files/gw2-boards-5-phone-and-watch.pdf`), the screen texts in GW2-02-SCREENS
(np-01 to np-09, p-10, p-11, w-10, w-11), GW2-01-SPEC (section 4 words, section 5.5 requirements) and
`files/gw2-prototype.html`. `docs/design/v2/` is not in the repository yet: GWP-232 (A1) is waiting at finalize. The build
reads the vault copies until it lands.

What is drawn, and what is not:

| State | Drawn? | Source |
| --- | --- | --- |
| Empty: "What do you want to build?" with sentence, starting points and "I already have code" | yes | np-01, p-10 |
| Not ready: "Two things first" (no computer or no AI yet) | yes | np-09 (A3 owns the hub; B4 shows the page) |
| Waiting: "Ada is drafting the plan" with three steps | yes, in the prototype only | `gw2-prototype.html` route `/new`, `n.drafting` |
| Plan, all sections closed | yes | np-02, p-11 |
| Plan, a section open | yes for Built with, Team, Tools | np-03, np-04, np-05. Code lives in, Where it runs: prototype only |
| Failed: computer offline, planning error, invalid result | **no** | not drawn anywhere |
| "I need to know..." question | **no** | named only in GW2-04 B4 and in the card |
| Name and key editing | **no** | the boards show the name in the heading and the key only as the PAW-1 prefix |

The card asks for the failed and question states, and for name and key checks. The words in section 6.3 are built only
from drawn words and patterns (np-07's "headline + one plain sentence + Try again", s-04's offline line, the old dialog's
key and name messages). This follows the owner's ruling on the same gap in B6 (ledger 39070e2c): keep them in one
constants file so a one-file change can adjust them. I have asked the owner to confirm (non-blocking question).

Two more differences between the sources:
- **Alternatives.** np-03 draws Ada's pick plus **three** alternatives. GW2-01-SPEC P3 says "at least two". The card's
  acceptance criteria say **exactly two**. The design follows the card: Ada returns exactly two. "I know what I want" (drawn
  on np-03) lists the rest of the catalogue, so the user can still pick any stack.
- **GW2-01-SPEC section 4** is the word table (Computer, Team, Ada, Stack, Crew, private space ...), not every label. The
  exact screen text comes from GW2-02-SCREENS. Section 4 rules apply to the words the design adds: "computer", not
  "workstation"; "Team"/"crew", not "agents"; "Ada", not "CEO".

## 3. What exists today (findings)

- **Runner commands.** `packages/shared/src/protocol/runner.ts`: `RunnerCommandNameSchema` (l.1500) and
  `CommandPayloadSchemas` (l.1621). The server queues with `enqueueRunnerCommand`
  (`apps/server/src/runner-gateway/commands-queue.ts`). The runner dispatches in `apps/runner/src/runner.ts` (around
  l.5649) and answers `command.result {commandId, ok, result, error}`. `apps/server/src/runner-gateway/handlers.ts`
  completes the command and applies the result per command type.
- **A model call on the runner outside a shift, already done once:** `pr_review.run` (`apps/runner/src/review/run.ts`).
  It checks the account gate, calls `adapter.startChat({... readOnly: true, readDirs: [], env: sandboxEnv(sandbox)})`,
  reads the session (`readSession`), finds the JSON after a marker (`parseReviewerOutput`), checks it with a zod schema,
  and answers with a typed result: `completed`, `timeout` or `failed {code, error, retryable}`, where `bad_output` means
  the model did not answer in the expected format. Planning follows this pattern exactly.
- **Ada = the built-in CEO agent** (`apps/server/src/ceo/provision.ts`): one agent with `role_key = CEO_ROLE_KEY` per
  organization, created with the organization. Its runtime and model are on the agent row. **CEO shifts** (`kind: 'ceo'`)
  are filed under a project (`ceo/carrier.ts` `carrierProject` returns null when the organization has none), and a
  brand-new organization has no project. Planning must therefore **not** reuse the CEO shift path (see 4.1).
- **Mock runtime** (`apps/runner/src/adapters/mock.ts`): `startChat` gives scripted replies keyed by the message and
  role. E2E runners start with `AOM_RUNNER_MOCK=1` (`e2e/support/runner.ts`). The real Claude adapter refuses to start in
  mock or test mode. A scripted planner reply fits here.
- **Project creation:** `createProject` (`apps/server/src/commands/projects.ts:62`) runs only for Owner/Admin
  (`canCreateProject`) and refuses a used key with `409 project_key_taken`. `ProjectKeySchema`
  (`packages/shared/src/ids.ts:89`) is `^[A-Z][A-Z0-9]{1,9}$`. The old `NewProjectDialog` (`apps/web/src/pages/Projects.tsx:352`)
  derives the key from the name and shows "Key is 2-10 characters: A-Z and 0-9, starting with a letter" and "Name is required".
- **Secret check:** `packages/shared/src/external/leak-check.ts` (`leakMessage` and its matchers) already finds tokens
  and keys in text.
- **B6 (GWP-238)** is designed (branch `guildwise/gwp-238-...`, report section 3.4). It expects B4 to accept a plan source
  `{ kind: 'repository', inspectionId }` and to let the **server** set Built with, Code lives in and Tools from the
  inspection, ignoring the model for those three. The owner confirmed this contract (ledger 39070e2c).
- **B1 (GWP-243) and B3 (GWP-241) are not designed or built yet.** No stack catalogue or crew presets exist in the code.
  B4 needs both (section 5.2 lists exactly what).

## 4. Options and decisions

### 4.1 How the planning request reaches Ada

| Option | Verdict |
| --- | --- |
| A CEO shift (`shift.start kind: 'ceo'`) with a planning wake | No. It needs a carrier project, which a new organization does not have. It is slow, takes the CEO's single slot, and returns a report, not a typed value. |
| A chat turn (`chat.start`) and parse the reply on the server | No. The server would turn model text into a plan (the card wants the runner to return the typed plan), and chat threads and history would hold the draft. |
| **A runner command `project.plan`, the `pr_review.run` pattern** | **Chosen.** One read-only model call with Ada's runtime and model, JSON after a marker, checked on the runner, typed `command.result`, checked again on the server. Commands are already queued, acked, cancellable and capability-gated. |

### 4.2 Who fills which part of the plan

The model chooses only what needs judgement. Everything that is a fact is filled by code from shared data, so the model
cannot invent a stack, a tool or a computer:

| Plan part | Filled by |
| --- | --- |
| name, key (suggestion), Built with pick + exactly two alternatives with reasons, crew preset + reason, repository kind (`new` or `local`), first cards | Ada (the model) |
| Built with: the list of valid stack ids | B1 catalogue + the no-code options (5.3) |
| Tools to install | `toolsForBuiltWith(chosen)` from B1/B2 data |
| Team members, seats, over-capacity warning | B3 preset data |
| Code lives in: owner and repository name | the repository owner the server sends (A9's default owner, or none) + a slug of the name |
| Where it runs | the computer that planned (the server sends it), changeable to another active computer of the user |
| Key uniqueness | the server, against the organization's projects |
| Repository source (B6): Built with, Code lives in, Tools | the server, from the inspection; the model's values are ignored |

The runner completes the plan with one shared pure function (`completePlan`, 5.1). The server checks the result again
with the same schema and the same function. An answer that fails either check becomes **failed / invalid result**,
never a half-filled plan.

### 4.3 Where the draft lives

| Option | Verdict |
| --- | --- |
| Browser storage | No: must survive a new browser session and sign-out. |
| Events and a projection | Possible, but a draft is personal, short-lived and thrown away with no trace. A discarded draft would stay in the event store, which goes against "throwing it away leaves nothing behind". |
| **A plain table `project_plan_drafts`** | **Chosen**, as B6 does for `repo_inspections`. One open draft per user per organization. Discard deletes the row and cancels a queued command. |

### 4.4 What "Start the project" does in B4

B5 (GWP-239) builds the tracked eight-step job. B4 needs a working button without doing B5's work. B4's hand-over is:
check the final plan again (schema, rules, key still free), call the existing `createProject` with name, key and the
workflow for the chosen stack, mark the draft `started` with the new `project_id` and the frozen plan, and open the
project. B5 replaces the body of the hand-over function (`startFromPlan`, 5.4) with its job and reads the frozen plan
from the draft row. Before Start, nothing exists. After Start in B4 alone, only the project exists. The repository,
tools, crew and cards come with B5.

## 5. Design

### 5.1 Shared (`packages/shared/src/projects/plan.ts`, exported from the index)

```ts
export const PLAN_STARTING_POINTS = ['website', 'online_shop', 'phone_app', 'web_app', 'api', 'automation',
  'research', 'office_work'] as const;                       // np-01 tiles, in order
export const PlanSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('sentence'), text: z.string().trim().min(3).max(500) }),
  z.strictObject({ kind: z.literal('starting_point'), point: z.enum(PLAN_STARTING_POINTS),
    text: z.string().trim().max(500).optional() }),
  z.strictObject({ kind: z.literal('repository'), inspectionId: z.uuid() }),   // wired by GWP-238 (B6)
]);
export const PlanExchangeSchema = z.strictObject({
  question: z.string().regex(/^I need to know/).max(400),
  answer: z.string().trim().min(1).max(500),
});

export const BuiltWithIdSchema = z.string().regex(/^[a-z0-9-]{2,40}$/);       // B1 starter id or a no-code id (5.3)
const Choice = z.strictObject({ id: BuiltWithIdSchema, reason: z.string().trim().min(1).max(300) });
export const PlanBuiltWithSchema = z.strictObject({
  pick: Choice,                                   // "Ada's pick", reason = the plain reason
  alternatives: z.tuple([Choice, Choice]),         // exactly two, reason = when to choose it
  chosen: BuiltWithIdSchema,                       // what the user settled on; starts as pick.id
});
export const RepoNameSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
export const PlanRepositorySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('new'), owner: z.string().max(100).nullable(), name: RepoNameSchema }),
  z.strictObject({ kind: z.literal('existing'), remote: z.string().max(300), name: z.string().max(200) }),
  z.strictObject({ kind: z.literal('local'), name: RepoNameSchema }),
  z.strictObject({ kind: z.literal('none') }),     // a no-code stack
]);
export const PlanToolSchema = z.strictObject({ id: z.string().max(60), install: z.boolean() });
export const PlanFirstCardSchema = z.strictObject({
  title: z.string().trim().min(1).max(120), description: z.string().trim().max(500),
});
export const ProjectPlanSchema = z.strictObject({
  version: z.literal(1),
  name: z.string().trim().min(1).max(120),
  key: ProjectKeySchema,
  builtWith: PlanBuiltWithSchema,
  repository: PlanRepositorySchema,
  crew: z.strictObject({ preset: CrewPresetIdSchema /* B3 */, reason: z.string().trim().min(1).max(300) }),
  tools: z.array(PlanToolSchema).max(40),
  runsOn: z.strictObject({ workstationId: z.uuid() }),   // test copy now, hosting later: fixed words, no field
  firstCards: z.array(PlanFirstCardSchema).min(1).max(8),
}).superRefine(planRules);
export type ProjectPlan = z.infer<typeof ProjectPlanSchema>;
```

`planRules(plan, ctx)` (shared, pure; it also backs every edit):
- `pick.id`, both alternatives and `chosen` are known Built with ids (`builtWithOption(id)` returns one); the three of
  pick and alternatives are all different.
- `repository.kind === 'none'` if and only if the chosen option is no-code. `existing.remote` passes `remoteUrlError`
  with no user name or password.
- `tools` is exactly the tool ids of `toolsForBuiltWith(chosen)`, in that order (only `install` may differ).
- `crew.preset` is a known B3 preset.
- No text field matches the leak-check matchers (`leak-check.ts`). A plan that looks like it holds a token or key is
  refused. With `strictObject` everywhere, an extra field (a token, a password) is refused, not silently dropped.

What the model writes (`AdaPlanAnswerSchema`, small on purpose):

```ts
export const AdaPlanAnswerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('plan'), name: z.string().max(120), key: z.string().max(10),
    builtWith: z.strictObject({ pick: Choice, alternatives: z.tuple([Choice, Choice]) }),
    repository: z.enum(['new', 'local']),        // ignored for a no-code stack and for a repository source
    crew: z.strictObject({ preset: z.string().max(40), reason: z.string().max(300) }),
    firstCards: z.array(PlanFirstCardSchema).min(1).max(8) }),
  z.strictObject({ kind: z.literal('question'), question: z.string().regex(/^I need to know/).max(400) }),
]);
```

`completePlan(answer, facts): { ok: true, plan } | { ok: false, reason }` (shared, pure) turns an answer into a
`ProjectPlan`: `chosen = pick.id`; tools from `toolsForBuiltWith`, all `install: true`; repository `new` with
`facts.repoOwner` and `slug(name)`, or `local`, or `none` for no-code; `runsOn` from `facts.workstationId`; key: if
taken (`facts.takenKeys`), the first free `KEY2`..`KEY9`, else refused. The result is then parsed with
`ProjectPlanSchema`. Any failure gives `{ ok: false }`, never a partial plan.

Protocol additions (`protocol/runner.ts` and a sibling file for the payloads):

```ts
export const PROJECT_PLAN_CAPABILITY = 'project-plan:1';
// RunnerCommandNameSchema: + 'project.plan', 'project.plan.cancel'
export const ProjectPlanPayloadSchema = z.strictObject({
  requestId: z.uuid(), draftId: z.uuid(), attempt: z.number().int().min(1),
  ada: z.strictObject({ agentId: z.uuid(), name: z.string().max(80), runtime: z.string().max(40), model: z.string().max(120) }),
  source: z.discriminatedUnion('kind', [ /* sentence | starting_point as above */,
    z.strictObject({ kind: z.literal('repository'), facts: z.unknown() }) ]),   // B6 fills in the inspection facts
  exchanges: z.array(PlanExchangeSchema).max(5),
  facts: z.strictObject({
    workstationId: z.uuid(), computerName: z.string().max(80),
    repoOwner: z.string().max(100).nullable(), takenKeys: z.array(ProjectKeySchema).max(1000),
    seats: z.number().int().positive().nullable(),       // how many agents the AI plan runs at once (A8/B3), if known
  }),
});
export const PLAN_FAILURES = ['offline', 'outdated', 'runtime_unavailable', 'usage_limit', 'signed_out', 'model_error',
  'bad_output', 'timeout', 'cancelled', 'ada_paused', 'error'] as const;
export const ProjectPlanRunResultSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('plan'), plan: ProjectPlanSchema, usage: Usage.optional() }),
  z.object({ outcome: z.literal('question'), question: z.string().regex(/^I need to know/).max(400) }),
  z.object({ outcome: z.literal('failed'), code: z.enum(PLAN_FAILURES), message: z.string().max(400) }),
]);
```

API types (`packages/shared/src/api/project-plan.ts`, next to `api/projects.ts`; kept separate so B5 and B6 can import
them without touching `CreateProjectRequestSchema`):

```ts
export const PLAN_DRAFT_STATES = ['drafting', 'question', 'ready', 'failed', 'started'] as const;
export const PlanDraftDtoSchema = z.object({
  id: z.uuid(), version: z.number().int(), state: z.enum(PLAN_DRAFT_STATES),
  phase: z.enum(['sent', 'received']).nullable(),          // drafting only: drives the three waiting steps
  source: PlanSourceSchema, exchanges: z.array(PlanExchangeSchema),
  question: z.string().nullable(), plan: ProjectPlanSchema.nullable(),
  failure: z.enum(PLAN_FAILURES).nullable(), computer: z.strictObject({ id: z.uuid(), name: z.string() }).nullable(),
  offlineSince: IsoTime.nullable(), projectId: z.uuid().nullable(), updatedAt: IsoTime,
});
export const StartPlanDraftRequestSchema = z.strictObject({ source: PlanSourceSchema, workstationId: z.uuid().optional() });
export const AnswerPlanQuestionRequestSchema = z.strictObject({ version: z.number().int(), answer: z.string().trim().min(1).max(500) });
export const EditPlanRequestSchema = z.strictObject({ version: z.number().int(), plan: ProjectPlanSchema });
```

### 5.2 What B4 needs from B1 and B3 (the contract)

B4 does not define stacks or crews. It reads them through these names. If B1 or B3 land with other names, map them in one
adapter file (`packages/shared/src/projects/plan-catalogue.ts`):

- **B1 (GWP-243):** `starters: readonly Starter[]` with at least `id`, `name` ("Next.js web app"), `tag` ("Website with
  accounts, payments and a database"), `why`, `whenNot`, `tools: { id, name, sizeMb?, trusted: boolean }[]` and the kind
  of project it makes (code). `getStarter(id)`.
- **B3 (GWP-241):** `crewPresets: { id: 'solo' | 'product' | 'full', name, when, roles: { roleKey, name, oneLine }[], seats }`
  and `CrewPresetIdSchema`. The over-capacity check is B3's (`crewFits(preset, seats)`). B4 shows its result.
- **B2 (GWP-242), optional:** tool size and "Trusted list" flag. Without B2 the tools list shows names only and hides
  the size and the chip. The "Trusted list" chip is not invented.

### 5.3 Built with options for projects with no code

The research-digest test sentence and the "Research, no code" and "Office work, no code" tiles need Built with options
that are not code starters. w-10 draws a research project as "No code · research". `plan-catalogue.ts` adds them next to
B1's starters, each mapped to an existing workflow and with no tools and `repository.kind = 'none'`:

| id | Name (drawn on w-10) | workflowKey |
| --- | --- | --- |
| `no-code-research` | No code · research | `research` |
| `no-code-feed` | No code · digest | `feed` |
| `no-code-office` | No code · office work | the default business workflow (`BUSINESS_WORKFLOW_KEY.enquiry`; the builder checks it with `resolveWorkflow`) |

Code starters map to `ctx.config.defaultWorkflow`. For a no-code stack, "Code lives in" reads "No repository needed" and
"Tools" reads "Nothing to install" (section 6.3: words to confirm).

### 5.4 Server

**Migration** (next free number at build time, after 3047): `project_plan_drafts`

```sql
id uuid pk, org_id uuid not null, user_id uuid not null, version int not null default 1,
state text not null check (state in ('drafting','question','ready','failed','started')),
source jsonb not null, exchanges jsonb not null default '[]', question text null, plan jsonb null,
failure text null, workstation_id uuid null, command_id text null, attempt int not null default 0,
sent_at timestamptz null, project_id uuid null, created_at timestamptz, updated_at timestamptz
unique (org_id, user_id) where state <> 'started'       -- one open draft per user per organization
```

No column holds a sign-in. `source.text`, the answers and the plan text are checked with the leak matchers on the way in
(422 `plan_secret`). Started drafts are kept as B5's hand-over record. Delete started drafts after 30 days.

**Commands** (`apps/server/src/commands/project-plan.ts`), all `canCreateProject` (Owner/Admin), each only on the
caller's own draft:
- `startPlanDraft(ctx, user, org, {source, workstationId?})`: refuses when the caller already has an open draft (409
  `plan_draft_exists`; the web offers the existing one). Picks the computer: `workstationId` if given, else the caller's
  most recently seen active workstation that serves the org (`wsServesOrgSql`). No computer at all → 409 `no_computer`
  (the web shows np-09). Inserts the row as `drafting` and calls `sendPlanRequest`.
- `sendPlanRequest(tx, draft)`: loads Ada (`role_key = CEO_ROLE_KEY`, not retired; paused → `failed/ada_paused`). If the
  runner lacks `PROJECT_PLAN_CAPABILITY` → `failed/outdated`. If `ctx.services.runners.get(ws)` is absent →
  `failed/offline`, nothing queued. Otherwise `enqueueRunnerCommand(pool, ws, 'project.plan', payload)` and
  `deliverPending(ws)`, `phase = 'sent'`. When the queue marks the command delivered, `phase = 'received'`. `takenKeys`
  is the organization's project keys. `repoOwner` is the default repository owner from A9 if that exists at build time,
  else null.
- `answerPlanQuestion(…, {version, answer})`: only in state `question`; appends `{question, answer}` (at most 5, then
  422 `too_many_questions`), state `drafting`, `attempt + 1`, sends again.
- `retryPlanDraft(…)`: only in state `failed`; sends again with the same source and answers.
- `editPlanDraft(…, {version, plan})`: only in state `ready`. Stale `version` → 409 `plan_changed`. Checks
  `ProjectPlanSchema` + `planRules`. A key used by a project of the org → 409 `project_key_taken` (the same code
  `createProject` uses). `runsOn.workstationId` must be one of the caller's active computers serving the org. For a
  repository source, Built with, Code lives in and Tools must equal the inspection-locked values (B6). Saves and bumps
  `version`.
- `redraftPlan(…, {source})` (the "Edit" link beside the quoted sentence): replaces the source, clears answers and plan,
  sends again.
- `discardPlanDraft(…)`: cancels a queued or delivered `project.plan` (`project.plan.cancel`, and the queue row's
  payload is blanked) and **deletes** the row.
- `startFromPlan(…, {version})` (the hand-over; B5 replaces its body): state `ready`, current `version`, schema + rules
  again, key free again, then `createProject(ctx, user, org, {key, name, workflowKey})` and in the same transaction
  `state='started', project_id=…`. Returns `{ projectId }`.

**Routes** (`apps/server/src/routes/project-plan.ts`, mounted beside `routes/projects.ts`):

```
GET    /api/orgs/:orgId/project-plan              -> PlanDraftDto | 204 when none
POST   /api/orgs/:orgId/project-plan              StartPlanDraftRequest -> PlanDraftDto
PUT    /api/orgs/:orgId/project-plan              EditPlanRequest -> PlanDraftDto
POST   /api/orgs/:orgId/project-plan/answer       AnswerPlanQuestionRequest -> PlanDraftDto
POST   /api/orgs/:orgId/project-plan/retry        {} -> PlanDraftDto
POST   /api/orgs/:orgId/project-plan/redraft      {source} -> PlanDraftDto
POST   /api/orgs/:orgId/project-plan/start        {version} -> { projectId }
DELETE /api/orgs/:orgId/project-plan              -> 204
```

Live updates: when the result is applied, publish the org-scoped change the web already listens to (as other
runner-result handlers do), so `/new` refreshes without polling. The web also refetches every 3 s while `drafting`, as a
fallback.

**Gateway** (`runner-gateway/handlers.ts`): `cmd?.type === 'project.plan'` → `completeCommand(...)`, then
`applyPlanResult(ctx, payload, msg.ok, msg.result, msg.error)`. It parses with `ProjectPlanRunResultSchema` and runs
`planRules` again with the server's facts (key taken since → the free variant). It ignores a result whose `requestId` is
not the draft's current one (a late answer after a retry or discard). A parse or rule failure → `failed/bad_output`.
`plan` → `ready`. `question` → `question`. Then it blanks the command payload (the sentence does not stay in the queue
table). On runner disconnect (where the gateway calls `CommitProbeHub.onDisconnect`): the drafts of that workstation in
`drafting` → `failed/offline`. A draft in `drafting` for more than 6 minutes becomes `failed/timeout` when it is read.

**No model on the server:** the new files import nothing from `assistant/`, `provider-keys/` or any model SDK. A unit
test asserts that (an import scan of `commands/project-plan.ts` and `routes/project-plan.ts`, like the existing guards)
and that no outbound HTTP happens during the flow.

### 5.5 Runner

- `apps/runner/src/plan/plan.ts` (new), structured like `review/run.ts`:
  1. Parse the payload. Check the account gate (`adapter.accountGate?.('main')`): `signed_out` / `usage_limit` /
     `runtime_unavailable`. A runtime without `startChat` → `runtime_unavailable`.
  2. Make a fresh, empty working folder for the run under the runner's scratch area, in Ada's sandbox (as the reviewer
     run does). Read-only, `readDirs: []`, `env: sandboxEnv(sandbox)` (no IPC URL, no shift token, no git token).
  3. `adapter.startChat({ chatId: requestId, message: renderPlanPrompt(payload), readOnly: true, agent: {Ada, roleKey:
     'ceo', runtime, model, permissions: read-only}, instructions: renderPlanInstructions() })`, timeout 4 minutes.
  4. `parsePlanAnswer(text)`: the last `===PLAN-JSON===` block, `AdaPlanAnswerSchema`. If it is missing or invalid →
     `failed/bad_output`. A question → `{outcome: 'question'}`. A plan → `completePlan(answer, payload.facts)`. If that
     fails → `failed/bad_output`. Otherwise `{outcome: 'plan', plan}`.
  5. Wipe the run folder. Answer `command.result ok:true` with the result. Runner-side errors are a `failed` result, not
     `ok:false`.
- `renderPlanInstructions()` / `renderPlanPrompt()` (`apps/runner/src/plan/instructions.ts`): who Ada is; the input
  (sentence or starting point, earlier questions and answers); the **full list of Built with ids** with name, tag, why
  and when-not (B1 + 5.3); the crew presets with their "when"; the computer name and seats; the rules: pick one id and
  exactly two other ids, each with one plain sentence; first cards are short titles with one-line descriptions; key 2-10
  capital letters or digits, starting with a letter, not in `takenKeys`; **"If you cannot choose a stack or understand
  what is to be built, do not guess: answer kind 'question' with one question that starts with 'I need to know'."**
  Then the exact JSON shape after the marker. Use the GW2 words (Team, computer, stack, crew).
- `runner.ts` dispatch: `command === 'project.plan'` → `done(true, await this.plans.run(p))`. `project.plan.cancel`
  aborts the live run. Announce `PROJECT_PLAN_CAPABILITY`. A resent command for a live run awaits the same run (as
  `pr_review.run` does).
- **Mock planner** (`adapters/mock.ts`): when the message carries `<!--project-plan-->`, reply with
  `mockPlanReply(message)` (`apps/runner/src/plan/mock-plans.ts`), a scripted `===PLAN-JSON===` answer:
  - booking site (sentence mentions booking/salon/appointment) → Next.js pick, product crew, 4 cards (the np-02 data);
  - phone app (app/phone/iOS/Android) → Expo pick, product crew;
  - research digest (digest/research/papers/newsletter) → `no-code-research` pick, solo crew;
  - each starting point → a fixed plan for that point;
  - a vague sentence (fewer than 4 words, or "something"/"an app" with no subject) → `question: "I need to know who will
    use it and what they should be able to do."`; once there is an answer → the plan for the answer's keywords, or the
    web-app plan;
  - test hooks: a sentence containing `[mock:bad-plan]` → JSON that fails the schema (E2E "invalid result");
    `[mock:slow]` → waits `AOM_MOCK_STEP_MS` × 3 (E2E waiting state).
  Every mock plan goes through the same `parsePlanAnswer` + `completePlan`, so the real checking code is tested.

### 5.6 Web

Route `/new` (`apps/web/src/router.tsx`), page `apps/web/src/pages/new-project/NewProject.tsx` with parts in the same
folder. Words in one file: `apps/web/src/pages/new-project/words.ts` (every string in section 6). Queries in
`apps/web/src/api/queries/project-plan.ts` (`usePlanDraft`, `useStartPlanDraft`, `useEditPlan`, `useAnswerPlanQuestion`,
`useRetryPlan`, `useRedraftPlan`, `useDiscardPlan`, `useStartFromPlan`), next to `queries/projects.ts`.

Which view shows, from the draft:

| Draft | View |
| --- | --- |
| no computer or no AI sign-in (the existing setup facts; A3's hub when it lands) | np-09 "Two things first" |
| none | np-01 / p-10 describe |
| `drafting` | waiting: "Ada is drafting the plan", three steps (6.2) |
| `question` | the question view (6.3) |
| `failed` | the failed view for the code (6.3) |
| `ready` | the plan: np-02 to np-05 / p-11 |
| `started` | redirect to the project (B5 later: its job page) |

Layout follows the prototype's `npPlan()`: heading with Ada's avatar "G" and "Here is the plan for {name}", the quoted
sentence with "Edit" (redraft). The left column holds five accordion sections (one open at a time, `aria-expanded`;
button text "Change" / "Close"): Built with, Code lives in, Team, Tools to install on {computer}, Where it runs. The right
column holds "First cards" (the sixth section; it opens to edit like the others), "Your AI plan" (shown only when seats
are known; B3's capacity words), the GitHub-not-connected callout when the repository is `new` and no git host is
connected (prototype words), and "Start the project" with "About 3 minutes. You can keep using this computer." At 390 px
(p-11) the columns stack and the "Change" text is hidden (`hide-s`), the whole row opens. "Save and close" (np-01 to
np-05) goes to Projects. The draft is saved on the server after each edit, so nothing else is needed.

Sections, their summary line and what opens:

| Section | Summary line (closed) | Open (edit) | Plan fields |
| --- | --- | --- | --- |
| Built with | `{name} · {tag}` | pick + 2 alternatives as radio rows (pick has "Ada's pick"), each with its reason; "I know what I want" opens the full list. Changing it recomputes Tools and may switch Code lives in to/from "none" | `builtWith.chosen` (+ `tools`, `repository`) |
| Code lives in | "New private repository, {owner}/{name}" · "On {computer} for now" · "An existing repository" | **Project name** and **Key** fields, then the three repository options from the prototype (new / existing: pick or paste / keep it on {computer}) | `name`, `key`, `repository` |
| Team | `{crew}: {n} agents and Atlas` (+ " · more than your plan runs at once") | the three presets (np-04), members of the chosen one, Atlas row | `crew.preset` |
| Tools to install on {computer} | `{names} · {n} items` | the list (np-05), one switch per tool (off = Atlas asks later), the private-space hint | `tools[].install` |
| Where it runs | "A test copy on {computer} now. A live site when you are ready." | the prototype's explanation + a choice of the user's active computers when there is more than one | `runsOn.workstationId` |
| First cards | the list `{KEY}-{n} title` | edit title and description, add (up to 8), remove (at least 1) | `firstCards` |

Name and key are not drawn as a section. They go into "Code lives in" because the repository name is made from the
project name. The key is the prefix of the card numbers shown in First cards. (This is part of the owner question.)
The key field derives from the name until it is touched, as the old dialog does.

Edits: each section keeps a local copy while open. On "Close" it builds the new plan, checks it in the browser with
`ProjectPlanSchema` + `planRules` (same messages as the server), and sends `PUT` with `version`. While the check fails,
the section stays open with the message beside the field. A 409 `project_key_taken` shows on the Key field. A 409
`plan_changed` reloads the draft and keeps the section open.

The old way: `NewProjectDialog` and the "New project" button on the Projects page are not changed. The way into `/new`
is the Projects empty state, which shows w-11's words ("No projects yet", "Describe what you want in a sentence. Ada picks
what it is built with, hires the team and installs the tools.", button "Start your first project" → `/new`), plus the
direct route. The builder keeps any test id the existing empty state has. Moving the header button to `/new` belongs to
the shell card (D1), and is part of the owner question.

## 6. Screen words

### 6.1 Drawn (use exactly)

np-01/p-10: "What do you want to build?", the lead sentence, "Say it", "Add a sketch or screenshot", "Draft the plan",
"Or start from", the eight tiles, "I already have code" + its line. np-02 to np-05/p-11: "Save and close", "Here is the
plan for {name}", "Edit", "Built with", "Code lives in", "Team", "Tools to install on {computer}", "Where it runs",
"Change", "Close", "Ada's pick", "I know what I want", "First cards", "Margaret writes these out in full and asks you
when something is unclear." (with the analyst's name from the crew), "Your AI plan", "Start the project", "About 3
minutes. You can keep using this computer.", the np-05 hint. np-09: "Two things first" + its lines and buttons.

"Say it" (voice) and "Add a sketch or screenshot" are drawn but out of B4's scope. A disabled "Coming soon" button
would invent a state, so **leave both out** until their cards exist, and note it in the card thread. "I already have code" is shown and opens B6's picker once B6 lands. Until then it is hidden.

### 6.2 Waiting (prototype words)

"Ada is drafting the plan", steps: "Reading what you asked for" (done once the draft is saved), "Checking what
{computer} can run" (running until `phase = 'received'`), "Choosing a stack and a team that fits your {provider} plan"
(running until the result; "{provider}" from the AI sign-in, else "Choosing a stack and a team that fits your AI plan").
The steps follow real events, not timers.

### 6.3 Not drawn: proposed words (one constants file; owner asked to confirm)

| State | Headline | Line | Actions |
| --- | --- | --- | --- |
| question | Ada's question as sent ("I need to know ...") | (none) | answer box, "Draft the plan", "Save and close" |
| failed / offline | "Ada could not reach {computer}." | "{computer} is offline since {time}. Your sentence is saved." | "Try again", "Save and close" |
| failed / outdated | "Ada could not reach {computer}." | "The Guildwise app on {computer} needs an update first." | "Try again" |
| failed / signed_out | "Ada could not draft the plan." | "The AI sign-in on {computer} has expired." | "Try again" |
| failed / usage_limit | "Ada could not draft the plan." | "Your AI plan has reached its limit for now." | "Try again" |
| failed / bad_output | "Ada could not draft the plan." | "Her answer was not a complete plan, so nothing is shown." | "Try again" |
| failed / timeout, model_error, runtime_unavailable, error | "Ada could not draft the plan." | "Something went wrong on {computer}. Nothing was created." | "Try again" |
| failed / ada_paused | "Ada is paused." | "Start her again on the Team page, then try again." | "Try again" |
| invalid name | (on the field) "Name is required" (old dialog) | | |
| invalid key | (on the field) "Key is 2-10 characters: A-Z and 0-9, starting with a letter" (old dialog) | | |
| key used | (on the field) "This key is already used by another project." | | |
| no-code: Code lives in | "No repository needed" | | |
| no-code: Tools | "Nothing to install" | | |

## 7. Risks

- **B1 and B3 are not designed yet.** The contract in 5.2 is the seam. Blocks are recorded on GWP-243 and GWP-241. If
  their shapes differ, only `plan-catalogue.ts` changes.
- **Model output quality.** The schema plus `planRules` turn every bad answer into a clean failure with "Try again". The
  prompt lists the ids, so an unknown stack is a format error, not a guess.
- **Stale runner.** Without `project-plan:1` → `failed/outdated`, never a hang.
- **Late results** after a retry or discard are ignored by `requestId`.
- **Secrets in free text** (a user pastes a token into the sentence): refused on the way in (422 `plan_secret`, message
  "Remove the password or key from the text."), using the existing leak matchers. This message is also not drawn, so it
  goes in the words file too.
- **Start in B4 alone** creates only the project. That is intended (4.4). The plan stays on the draft row for B5.
- **Rare cases, no follow-up cards:** more than 5 questions; Ada retired with no replacement; the chosen computer is
  removed while the draft is open (edit refused → pick another); two tabs editing (version check). I will note these in
  the card thread.

## 8. Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Three test sentences give a valid, complete plan | 5.5 mock planner + `completePlan` + `ProjectPlanSchema` (runner unit tests; E2E with the mock runner). With a real model: the prompt in 5.5. |
| Starting point and existing repository give a valid plan through the same screen | `PlanSourceSchema` `starting_point` (B4). The `repository` variant is reserved here, and the server lock contract is in 5.4. The picker and inspection are GWP-238 step 4, which this card unblocks. |
| Six sections as drawn, each opens to edit, change saved and shown after close | 5.6 table + `PUT` with version |
| Invalid edits refused with the drawn or proposed words | `planRules` in browser and server; 6.3 |
| Same plan after reload or sign-out and in | `project_plan_drafts`, `GET` on load (5.4) |
| Vague sentence → "I need to know...", answer → plan | `AdaPlanAnswerSchema` question variant, `answerPlanQuestion`, mock vague path |
| Nothing exists before Start; discard leaves nothing | Only `startFromPlan` calls `createProject`. Discard deletes the row and cancels the command. Server test counts project, repo, agent and card rows. |
| Empty, waiting, failed (offline, invalid) as drawn | 5.6 view table, 6.2, 6.3; offline from the gateway disconnect + no live runner; invalid via `[mock:bad-plan]` |
| No model call or sign-in stored on the server | 4.1 (runner command), import-scan test, strict schemas + leak check, no credential columns |
| Old dialog, installer, SSH keys, single hire unchanged | No edits to `NewProjectDialog`, the installer, SSH or hire code. The existing suites run unchanged. |
| Docs | Slice 5 |

## 9. Build slices (in order; one builder, group project-from-sentence)

1. **Shared** (`projects/plan.ts`, `projects/plan-catalogue.ts`, `api/project-plan.ts`, protocol additions). Unit: a
   complete plan passes; a missing field, one or three alternatives, a repeated alternative, a malformed key, an unknown
   stack, tools that do not match the stack, an extra field (`token`), and a leak-looking string all fail; the question
   type on its own (must start with "I need to know"); `completePlan` with a taken key, a no-code stack and an unknown
   crew.
2. **Runner** (`plan/plan.ts`, `plan/instructions.ts`, `plan/mock-plans.ts`, `mock.ts` hook, dispatch, capability).
   Unit with the mock adapter: the three sentences give schema-valid plans; a vague sentence gives the question; an
   answer gives a plan; bad JSON, a missing marker and a valid-JSON-wrong-shape answer all give `failed/bad_output`;
   timeout, cancel, account gate.
3. **Server** (migration, `commands/project-plan.ts`, `routes/project-plan.ts`, gateway handler, disconnect hook,
   hand-over). Unit/integration: request queued to the runner and result applied; offline with no runner; outdated;
   late result ignored; save, read, edit (version, key taken, bad plan), discard (row gone, command cancelled); no
   project/repo/agent/card rows before start; start creates exactly one project; the import scan; leak refusal.
4. **Web** (`/new`, views, six sections, words file, queries, Projects empty state). Component tests: each view renders
   with its words; each section opens, edits, saves, shows the new summary; invalid name and key refused; phone width
   stacks.
5. **Docs:** USER-GUIDE 3.6 (the new way first, the old dialog as "set it up yourself"), RUNNER.md (the `project.plan`
   command, capability, mock planner, what runs where), ARCHITECTURE.md (the `project_plan_drafts` table in section 4,
   the command in section 11, the "no model on the server" rule for this flow).

E2E (tester): new specs per the card's test plan, with the mock runner and the `[mock:*]` hooks. No existing spec changes.
