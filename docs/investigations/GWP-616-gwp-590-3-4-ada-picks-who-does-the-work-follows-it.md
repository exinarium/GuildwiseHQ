# GWP-616: Ada picks who does the work, follows it to the end and reports the result

Part A of GWP-590 (card 74), child 3 of 4. Target branch: development. Depends on GWP-614 (consultations), which has now landed.

## 0. Revision after GWP-614 landed (assumption review, 2026-12-24)

I checked the six assumptions in section 8 against the code that landed for GWP-614 (`apps/server/src/ceo/actions14.ts`, `apps/server/src/commands/consultations.ts`, `packages/shared/src/consultations/index.ts`, `packages/shared/src/events/consultation.ts`, `apps/server/src/ceo/wakes.ts`, migration `3070_consultations.sql`). Assumptions 3, 4, 5 and 6 hold. Assumptions 1 and 2 hold only in outline; the details below change the consult adapter and the wake integration. Nothing else in the design changes.

| # | Verdict | What landed | Change to this design |
|---|---|---|---|
| 1 | **Revised** | CEO action `consult` exists, class `consult.agent` (decided by default), through `runAction`. Params: `agent` (1 to 5 names or ids; no role lookup), `question`, `quote`, `quoteLabel`, `project`, `card`, `branch`, `rounds`, `minutes`. `prepare` uses `boundedBySubject: true`, so the per-subject daily cap does not apply; the hourly cap and the org's open limit do. On success `result = {consultationId, deadlineAt, maxRounds}`. **When the consultation cannot be opened, `execute` still returns normally** (the audit status is `executed`), with `result = {refused, code}` and the message `Not opened: ...`. Companion action `consult-reply --id (--text \| --end)`. | The consult adapter (`consultTarget` in `apps/server/src/ceo/delegation.ts`) passes the action's own params straight through. `--route consult` requires `--agent` (there is no `--role`; Ada picks the agent, and `aom ceo route` / the team list helps). An `executed` result that has `result.refused` is handled **as a refusal**: no delegation starts, no attempt is spent, and the refusal text goes back to Ada. Otherwise the target is `consultation:<result.consultationId>` and the deadline is `result.deadlineAt + DELEGATION.deadlineMinutes.consultGrace`. |
| 2 | **Revised** | Terminal event `ConsultationEnded {consultationId, outcome: answer\|decision\|no_answer, reason: answered\|round_limit\|time_limit\|asker_ended\|parent_ended\|agent_gone\|refused\|no_answer, detail?, roundsUsed?, at}`. The org is in the event scope, not the payload, and the payload has **no answer summary**. Reaching a round or time limit always ends with `no_answer`. **`wakes.ts` already has a `ConsultationEnded` case** that wakes Ada with `consultation_result` (dedupe `consultation:<id>:result`, untrusted), and builds the answer text with `consultationResultDetail()`. That case and the follow-up case both sit **behind the "what the CEO caused does not wake it" filter**: events appended inside a CEO action carry the action id as causation. So an `asker_ended` caused by Ada's `consult-reply --end`, or a DevOps request Ada cancelled herself, never reaches the switch. | `endOfEvent('ConsultationEnded', p)` maps `answer`/`decision` → `done`, `no_answer` → `no_answer`, with cause `event` and the `reason` kept in the result line (`no answer: time limit`). `asker_ended` → `cancelled` (Ada ended it herself, so it is not a failure and spends no re-route). The result text comes from `consultationResultDetail(...)` (`answer`, else `detail`), not from the event. Integration moves into **`ConsultationEnded`'s own case** (not the follow-up case): when a delegation matches, `done` keeps the existing `consultation_result` wake and adds `taskId` and `delegationId` to its detail (one wake, no extra `task_follow_up`). A failed end with re-routes left **replaces** `consultation_result` with `delegation_failed`. At the limit the server reports to the owner and no wake is sent. In **both** cases (`ConsultationEnded` and the follow-up case), `endDelegationOnEvent` runs **before** the self-caused filter (after `ceoOf`/`active`), so a delegation also ends when Ada caused the end herself. Only the wakes are held back for those events. |
| 3 | Confirmed | Parts are stored through `safeParts` (`redactSecretShapes(cleanUntrustedText(...))`); outside text keeps its own `untrusted` part kind; the end `detail` is redacted; the result wake is `untrusted: true`. | As designed. `maskSecrets` on the stored result is harmless on top. The delegation result stays `result_untrusted = true` and is fenced with `renderUntrusted`. |
| 4 | Confirmed | `consultations.deadline_at` (NOT NULL), and `deadlineAt` in the action result; the org limit is `maxMinutes` 5..120 (default 30). | Deadline = `deadlineAt + 10 min`. The `consultDefault` fallback stays only as a guard. |
| 5 | Confirmed | `consult.agent` is not in `UNTRUSTED_RECOMMEND` and `actions14.ts` has no turn-kind gate, so wake turns may open consultations. | As designed: `consult` is offered in wakes too. |
| 6 | Confirmed (left to this card) | `CeoTaskWatch.kind` is still `card\|devops\|desk\|agent` in `packages/shared/src/events/ceo.ts:42`, and the same enum is repeated in `packages/shared/src/ceo/ipc.ts:207` (task op watch). | This card adds `'consultation'` in **both** places. The follow-up query in `wakes.ts` stays generic (it matches on `w->>'id'`). |

Other corrections found during the review:

- **Migration number:** `3070_consultations.sql` and the two `3071_*` files are taken, so the new table goes in `3072_ceo_delegations.sql` (or the next free number when built).
- **The "consult refused until GWP-614 lands" switch is dropped.** `consultAvailable` for `suggestRoutes` = there is at least one active non-CEO agent and the org's consultation limits allow opening one.
- **Known gap, not this card's:** when an answerer asks `clarify`, the consultation becomes `awaiting_asker`, and nothing wakes Ada to reply. A delegated consultation then ends at its time limit with `no_answer`. Under this design that counts as a failed route and re-routes, which is acceptable. A follow-up suggestion goes on the backlog.

## 1. The question

The owner should only have to say what they want ("the test site is slow, sort it out"). Ada then:

1. picks the route: her own answer, a DevOps request, a consultation, a card through the BA, or a repair;
2. tells the owner in one line who does it and why;
3. follows the work to its end and reports the result without being asked;
4. picks another route by herself when the first one fails, ends with no answer, hits a limit or times out. The number of re-routes is limited and configurable; at the limit she reports to the owner;
5. asks the owner only about matters that really are the owner's (approval, budget, rights, product decision);
6. records every route choice and its result, with the reason, in her action log and decisions.

## 2. What exists today (read from the code)

| Piece | Where | What it does today | Gap for this card |
|---|---|---|---|
| Routing rule | `apps/server/src/ceo/brief.ts` `ROUTING_RULE` (owner turns); `packages/shared/src/prompt/ceo.ts` `renderCeoChatSection` | The prompt tells Ada what goes on the board, what goes to DevOps and what she does herself. | It is only prompt text. Nothing records the choice, nothing posts the one-line route and nothing enforces anything. Consultations and repairs are not mentioned. |
| Tasks | `ceo/tasks.ts`, table `ceo_tasks` (migration 2000), events `CeoTaskCreated/Updated`, `gateway.ts` `taskOp` | Ada opens a task from the owner's chat (only an owner turn may create one). It has a `watch` list of `card`, `devops`, `desk` and `agent`. When it is marked `done`, the owner gets a `task_done` Desk notice. | No record of which route was tried, why, or how it ended. No re-route counter and no deadline. |
| Follow-up wakes | `ceo/wakes.ts` follow-up case (`QuestionAnswered`, `CardFinalized`, `CardCancelled`, `DevOpsRequestCompleted/Cancelled`) | A change on a watched id wakes Ada with `task_follow_up`. Her own DevOps requests without a task wake her with `devops_result`. A split card tells her which child cards replaced it. | Follow-up depends on Ada remembering to add `task update --watch`. A failure is not recognised as a failure: Ada is woken, but nothing records it, counts it or limits it. |
| Consultation result wake (GWP-614) | `ceo/wakes.ts` `ConsultationEnded` case, `consultationResultDetail` | Ada gets `consultation_result` with the question, the answer, the outcome and whether a limit was reached. | The wake is not tied to a task, and a `no_answer` is not counted as a failed route. |
| DevOps from Ada | `ceo/actions.ts` `devops` (class `devops.request`, decided by default); `aom-cli.ts` `ceoDevops --wait` | Files the request through `runAction` (policy, limits, audit). `--wait` polls within the turn and then prints "I'll follow up". | Nothing actually follows up once the wait ends, unless a task watches the request. |
| Consult from Ada (GWP-614) | `ceo/actions14.ts` `consult` / `consult-reply` (class `consult.agent`) | Opens a read-only consultation through `runAction`. | Never tied to an owner request. |
| Card through the BA | `ceo/actions2.ts` `intake` (class `card.create_via_ba`) | Creates the card for the BA to specify. | Same as above: no automatic follow-up. |
| Repairs | `ceo/actions*.ts` (`release`, `reassign`, `move`, `raise-model`, `stop-shift`, `kill-tools`, `resume-agent`, `move-agents-off`, `ci-fix-card`, `pin-bump`, `specify`) | Mechanical fixes through `runAction`. | They are never tied to an owner request. |
| Server posts in Ada's thread | `ceo/restart.ts`, `ceo/report.ts` `postKeyReply` | Post `ThreadMessagePosted` (system or agent) into a thread. | This is the precedent for the route line and the result line. |
| Chat rendering | `apps/web/src/components/chat/MessageList.tsx` (used by `pages/Chat.tsx` and `pages/CeoChat.tsx`) | Shows user bubbles, centred system lines and agent turns. | No rendering for a route line or a result line. |
| Authority limits | `packages/shared/src/ceo/policy.ts` `CEO_LIMIT_FIELDS` / `CeoLimitsSchema`; `apps/web/src/components/ceo/AuthorityTab.tsx` renders every field generically | Hires, actions per hour, messages, actions per subject, wakes. | No limit on re-routes. |
| Decisions | `ceo/decision-memory.ts` `recordDecisionIn`; `engine.ts` | Every decided action Ada takes on her own becomes a `decision` memory. Actions from an owner turn (`ownerRequested`) do not. | A route chosen in an owner turn is Ada's choice, not the owner's, so today it would not be recorded as her decision. |
| Name clash | `ipc.ts` op `route`, `aom ceo route "<request>"` | Project and area routing from the organization graph (read-only). | The new verb cannot be called `route`. This design uses **`delegate`**. |

The runner's `chat/chat.ts` `runOwnerTurn` and `policy/devops-route.ts` need **no change**. A delegation is a server record, and its DevOps request goes through the same `devops` action and the same runner route as today. I checked both: neither reads anything this design adds.

GWP-587 (card 71, the design partner named in the card) has been **cancelled**. Nothing in this design waits for it. The design gate in the constraints still applies: the shared GWP-590 design goes to the owner before any child is built.

## 3. Options compared

| | A. Prompt only | B. Server-tracked delegation (recommended) | C. Fully server-side router |
|---|---|---|---|
| What it is | Rewrite `ROUTING_RULE`; Ada keeps using `task create/update --watch` | One verb `aom ceo delegate` records the route, runs its action, watches the target and posts the one-line route. The server ends the route on the target's events or its deadline, posts the result, wakes Ada to pick the next route, and enforces the re-route limit and the owner-only rule. | The server classifies the request text and starts the route without Ada |
| Picks the route | Ada (LLM) | Ada (LLM), with a pure, testable `suggestRoutes` hint. The server checks her choice against the policy and the owner-only rule but never overrules her judgement on the route. | A keyword classifier |
| Follows to the end | Only if Ada remembers to | Always: the watch is set by the server, and a deadline sweep catches routes that hang | Always |
| Re-route bounded | No | Yes, by the server (`maxReroutesPerTask`) | Yes |
| Owner-only questions enforced | No | Yes: `--route owner` must name an owner-only matter that is not delegated to Ada | Yes |
| Testable (card test plan) | No | Yes: pure functions plus DB tests | Yes |
| Risk | ACs not reliably met | Medium: new table and events, reuses tasks, wakes and runAction | A brittle classifier takes the judgement away from Ada; it breaks on unclear requests |

**Recommendation: B.** It reuses `ceo_tasks`, the follow-up wakes, `runAction` (policy, limits, audit, undo) and the thread-post precedent. It adds only what is missing: the route record, the deterministic end, the re-route limit and the owner-only check.

## 4. Design

### 4.1 Concepts

- **Task**: the owner's request (existing `ceo_tasks`). Its `request` keeps the owner's own words.
- **Delegation**: one route attempt on a task. A task has 1..n delegations, and at most one is `active` at a time.
- **Routes** (`DELEGATION_ROUTES`): `self | devops | consult | card | repair | owner`.

| Route | Who (line text) | Underlying action (through `runAction`) | Target watched | Ends `done` when | Ends failed when | Default deadline |
|---|---|---|---|---|---|---|
| `self` | "I do it myself" | none (owner turn: her own tools, plus `job log` as today) | none | at once, with `--result` | n/a | none |
| `devops` | "DevOps on <workstation>" | `devops` (class `devops.request`) | `devops:<requestId>` | `DevOpsRequestCompleted` with status done | status failed (`failed`); `DevOpsRequestCancelled` (`failed`, or `cancelled` when Ada cancelled it) | 180 min, paused while the request waits for the owner's approval |
| `consult` | "<role> <agent name> (advice)" | `consult` (class `consult.agent`, GWP-614) | `consultation:<consultationId>` | `ConsultationEnded` outcome `answer` or `decision` | outcome `no_answer` (`no_answer`, any reason including `round_limit`/`time_limit`); `asker_ended` → `cancelled` | the consultation's `deadlineAt` + 10 min |
| `card` | "the BA, as a <type> card in <project>" | `intake` (class `card.create_via_ba`) | `card:<id>`, then its child cards after a split | `CardFinalized` (all children, after a split) | `CardCancelled`, not for a split (`failed`) | none (cards have their own stuck detection) |
| `repair` | "a repair: <action label>" | one of `REPAIR_ACTIONS` (below) | none | the action `executed` | `refused` (`failed`) | n/a (synchronous) |
| `owner` | "you: <matter label>" | none | none | the next delegation on the task, or the task closed | n/a | none (status `waiting_owner`) |

`REPAIR_ACTIONS` = `release, release-backoff, reassign, move, raise-model, stop-shift, kill-tools, resume-agent, move-agents-off, ci-fix-card, pin-bump, specify`. Any other action through `--route repair` is refused. Hiring, models, policy and the other powerful actions are never a "repair". GWP-605's rule (use repairs only when DevOps is stuck, offline or the problem itself) fits here: `suggestRoutes` offers `repair` for an environment problem only after a `devops` attempt failed or when no DevOps is reachable.

A recommendation is not a failure: the underlying action may come back `recommended` (the policy gives the class as a recommendation, or the matter is owner-reserved). The delegation then becomes `waiting_owner` with cause `policy`. That is an owner question the owner's own policy asks for, so it is allowed.

### 4.2 Shared: `packages/shared/src/ceo/delegation.ts` (new, pure; exported from `ceo/index.ts`)

```ts
export const DELEGATION_ROUTES = ['self', 'devops', 'consult', 'card', 'repair', 'owner'] as const;
export type DelegationRoute = (typeof DELEGATION_ROUTES)[number];
export const DELEGATION_STATUS = ['active', 'done', 'failed', 'no_answer', 'timed_out', 'cancelled', 'waiting_owner'] as const;
export const DELEGATION_FAILED: readonly DelegationStatus[] = ['failed', 'no_answer', 'timed_out'];

export const DELEGATION = {
  deadlineMinutes: { devops: 180, consultGrace: 10, consultDefault: 60, repair: 15 },
  /** A failed route with no next route after this long wakes Ada again (once), urgent. */
  stallMinutes: 30,
  lineMaxChars: 200,
} as const;

/** Owner-only matters: what `--route owner` must name. */
export const OWNER_DECISION_KINDS = ['approval', 'budget', 'rights', 'product'] as const;
export const REPAIR_ACTIONS: readonly CeoActionName[] = [...];

/** Advisory only: ranked routes with a reason. The server never refuses Ada's choice for disagreeing with it. */
export function suggestRoutes(text: string, facts: {
  devopsReachable: boolean; consultAvailable: boolean; inWake: boolean;
  tried: readonly { route: DelegationRoute; status: DelegationStatus }[];
}): Array<{ route: DelegationRoute; who?: string; why: string }>;

/** `ok` or the refusal text. A reserved key that the policy delegates to Ada is hers: refused ("you hold this: decide it"). */
export function ownerMatterProblem(matter: { kind: OwnerDecisionKind; key?: string }, policy: CeoPolicy): string | null;

export function reroutesLeft(attempts: readonly { route: DelegationRoute }[], limit: number): number; // non-owner attempts after the first
export function routeLine(d: { route; who; why; attempt; previous?: { route; status; cause? } }): string;  // one line, <= 200 chars
export function resultLine(d: { route; who; status; cause? }): string;                                     // one line, server words only
export function endOfEvent(type: string, payload: Record<string, unknown>): { status: DelegationStatus; cause: string } | null;
```

`endOfEvent` maps (revised after GWP-614):

| Event | Payload | Delegation status |
|---|---|---|
| `DevOpsRequestCompleted` | status `done` | `done` |
| `DevOpsRequestCompleted` | status `failed` | `failed` |
| `DevOpsRequestCancelled` | | `failed` (`cancelled` when the server sees it was caused by Ada's own action) |
| `ConsultationEnded` | outcome `answer` / `decision` | `done` |
| `ConsultationEnded` | outcome `no_answer`, reason ≠ `asker_ended` | `no_answer` (cause keeps the reason: `round_limit`, `time_limit`, `agent_gone`, `refused`, `no_answer`, `parent_ended`) |
| `ConsultationEnded` | reason `asker_ended` | `cancelled` |
| `CardFinalized` | | `done` (all children after a split) |
| `CardCancelled` | cause ≠ `split` | `failed` |
| `CardCancelled` | cause `split` | null (watch the children) |

`suggestRoutes` rules, in order (each one a unit test):
- Environment words (slow, down, install, docker, disk, memory, CPU, test site, environment, server, deploy, port, certificate) → `devops` (when reachable), then `consult` (a DevOps or architect agent), then `repair` (only after a failed devops attempt, or when no DevOps is reachable).
- Design or impact words (affect, impact, design, architecture, "what would", "which files", "how does ... work") → `consult` (an architect), then `card` (investigation).
- Work on the product (add, build, feature, bug, fix ... in a project, ticket ref) → `card`.
- Board mechanics (stuck card, re-queue, stop shift, agent paused, offline workstation) → `repair`, then `consult`.
- A question about the organisation (status, how many, who, when, cost) → `self`.
- Routes already tried and failed drop to the end. Inside a wake, `self` is offered only as an answer and never as tool work.

`routeLine` examples (the AC's "one line, who and why"):
- `→ DevOps on devbox: the test site is an environment matter (containers, host load).`
- `↻ DevOps could not fix it (failed). Next: architect Mary (advice): the slowness may be in the code. Attempt 2 of 3.`
- `? This needs you (budget): a bigger test server costs money.`

### 4.3 Shared: IPC, policy, events

`packages/shared/src/ceo/ipc.ts`: a new op in `CeoRpcSchema`.

```ts
z.object({
  op: z.literal('delegate'),
  /** An open task; absent: a new task (owner turn only), titled `title`, with the owner's words in `request`. */
  task: z.uuid().optional(),
  title: z.string().trim().min(1).max(300).optional(),
  request: z.string().max(4000).optional(),
  route: z.enum(DELEGATION_ROUTES),
  who: z.string().trim().max(120).optional(),           // the server fills it from the target when absent
  why: z.string().trim().min(3).max(200),                // the one line the owner reads
  /** route params: devops {workstation|project|env, text, kind?, card?};
   *  consult = the `consult` action's own params {agent (1..5), question, quote?, quoteLabel?, project?, card?, branch?, rounds?, minutes?};
   *  card {project, text, cardType?, ticket?, priority?, investigation?}; repair {action, params}; owner {matter, key?, question};
   *  self {result} */
  params: z.record(z.string(), z.unknown()).default({}),
  ...Reasoned,
  dryRun: z.boolean().default(false),
}).refine((r) => r.task || r.title, { message: 'give --task <id> or --title for a new request', path: ['task'] }),
```

`dryRun` returns `suggestRoutes(...)` and what the server would refuse, without acting. It replaces a separate "suggest" verb.

`packages/shared/src/ceo/policy.ts`: add to `CEO_LIMIT_FIELDS` and `CeoLimitsSchema`:

```ts
maxReroutesPerTask: { label: 'Re-routes per request', min: 0, max: 5, default: 2,
  hint: 'How many other ways Ada tries after the first one fails, before she reports to you.' },
```

Stored policies parse with the default (zod `.default`), so no data migration is needed. The Authority tab shows it with no web change, because it iterates `CEO_LIMIT_FIELDS`. Check the `AuthorityTab` tests for a hard-coded field count.

`packages/shared/src/events/ceo.ts` gets two new events on stream `ceo-task-<taskId>` (audience org):

```ts
CeoDelegationStarted { delegationId, taskId, orgId, attempt, route, who, why, reason,
  target?: { kind: 'devops'|'consultation'|'card'|'action', id }, actionId?, deadlineAt?, threadId?, by: 'ceo' }
CeoDelegationEnded   { delegationId, taskId, orgId, status, cause: 'event'|'deadline'|'refused'|'rerouted'|'recommended'|'self',
  result?: string /* masked, <= 2000 */, untrusted?: boolean }
```

`CeoTaskWatch.kind` gains `'consultation'` in `packages/shared/src/events/ceo.ts` **and** in the task op's watch enum in `packages/shared/src/ceo/ipc.ts` (GWP-614 did not add it).

### 4.4 Server

**Migration** `apps/server/migrations/3072_ceo_delegations.sql` (the next free number; 3071 is the highest today):

```sql
CREATE TABLE ceo_delegations (
  id uuid PRIMARY KEY, org_id uuid NOT NULL, task_id uuid NOT NULL REFERENCES ceo_tasks(id),
  attempt int NOT NULL, route text NOT NULL, who text NOT NULL, why text NOT NULL, reason text NOT NULL,
  target_kind text, target_id text, action_id uuid, status text NOT NULL DEFAULT 'active', cause text,
  result text, result_untrusted boolean NOT NULL DEFAULT false, deadline_at timestamptz,
  started_at timestamptz NOT NULL, ended_at timestamptz, UNIQUE (task_id, attempt));
CREATE INDEX ceo_delegations_target ON ceo_delegations (org_id, target_id) WHERE status IN ('active','waiting_owner');
CREATE INDEX ceo_delegations_open ON ceo_delegations (org_id, status, deadline_at);
```

Projection handlers for the two events go in `apps/server/src/projections/ceo.ts`, and the table is registered in `projections/index.ts` like `ceo_tasks`.

**New module `apps/server/src/ceo/delegation.ts`**

- `delegate(ctx, call, rpc)`, called by the gateway:
  1. Resolve the task. Without `--task`, create one with `createTask` (same rule as `taskOp`: an owner turn only, never untrusted, never an order). With `--task`, the task must be open and belong to the org.
  2. Check the route:
     - `repair`: `params.action ∈ REPAIR_ACTIONS`.
     - `owner`: `ownerMatterProblem(params.matter, ceo.effectivePolicy)` is null. `matter.kind ∈ OWNER_DECISION_KINDS`; `key` must be an `OWNER_RESERVED_KEYS` key that is not delegated, or a `HARD_NEVER` class, or kind `product`.
     - `consult`: `params.agent` is given (the action has no role lookup).
     - Not `owner`: `reroutesLeft(attempts, limits.maxReroutesPerTask) > 0`, otherwise refused with `ceoLimitText('maxReroutesPerTask', …)` and "report to the owner: the server already did".
  3. End the active delegation, if there is one: `cancelled` with cause `rerouted`, or `done` if it was `owner`.
  4. Run the underlying action through `runAction(env, {op:'act', action, params, reason, confidence, evidence:[...evidence, `task:${id}`], key:`delegate:${taskId}:${attempt}`}, origin)`.
     - `refused`: no delegation is started; the refusal goes back to Ada, and no attempt is spent.
     - **`executed` with `result.refused` (the `consult` action's "Not opened: ..."): handled as `refused` above.**
     - `recommended`: the delegation is started as `waiting_owner`, cause `recommended`.
     - `executed`: the delegation is started `active`, with its target taken from `result` (`requestId`, `cards[0].id`, `consultationId`). For `consult`, the deadline is `result.deadlineAt` + `consultGrace`.
     - `repair` and `self` end at once (`done`, or `failed` when refused).
  5. Append `CeoDelegationStarted` and `CeoTaskUpdated {status:'in_progress' | 'waiting_owner', watch:[...watch, target]}` in one append, together with the decision memory (`recordDecisionIn`, `cls:'delegation'`, situation `delegation|task:<id>`, what `routeLine`, reason `why + reason`, refs `[taskId, targetId]`). This runs in owner turns too: the owner asked for the work, not for the route.
  6. Post the route line into the task's thread (`task.thread_id`, else `ceo_settings.chat_thread_id`) as `ThreadMessagePosted {authorKind:'agent', authorAgentId: ceo, kind:'chat', body: routeLine(...), data:{delegation:{id, taskId, attempt, route, who, status, target}}}`.
- `endDelegationOnEvent(ctx, orgId, e)` → `{ delegation, status, exhausted } | null`. It finds the `active`/`waiting_owner` delegation whose `target_id` is the event's id (`cardId`, `requestId`, `consultationId`) and maps the event with `endOfEvent`. It appends `CeoDelegationEnded` with `result` = `maskSecrets(text)` and `untrusted: true` for DevOps and consultation text (consultation text comes from `consultationResultDetail`: `answer`, else `detail`), then posts the result line. The **body** holds server words only (`resultLine`); the outside text goes only in `data.result` + `data.untrusted`, so it never enters Ada's conversation history as her own words. When the event was caused by Ada's own action, it ends the delegation and returns without asking for any wake.
- **Wake integration in `wakes.ts` (revised after GWP-614):** `endDelegationOnEvent` is called after `ceoOf`/`active` and **before** the "what the CEO caused does not wake it" filter, for `ConsultationEnded` and the follow-up event types. The filter then applies to wakes only, as today. Then:
  - `done`, DevOps or card: the existing `task_follow_up` wake (same handler) asks Ada to report.
  - `done`, consultation: the existing `consultation_result` wake, with `taskId` and `delegationId` added to its detail. No extra `task_follow_up`.
  - In both cases she closes the task with `aom ceo task update --status done --note "<result in her words>"`.
  - A failed status with re-routes left: enqueue the wake `delegation_failed` (urgent; dedupe `{key:'delegation:<id>', state:status}`; `untrusted: true` when the result is outside text), with detail `{taskId, tried:[{route, status, cause}], suggestions: suggestRoutes(...)}`. The plain `task_follow_up` / `consultation_result` / `devops_result` wake for the same event is skipped, so Ada gets one wake.
  - A failed status with no re-routes left: **report to the owner, deterministically.** Post a line ("I tried DevOps, architect Mary and an investigation card; none of them solved it. <last cause>. Tell me how you want to go on."), append `CeoTaskUpdated {status:'waiting_owner'}` and call `notifyOwner({kind:'needs_you', taskId, once:{key:`task:${id}:exhausted`, state:'1'}})`. Ada is not woken to try again.
  - `cancelled` (Ada ended or cancelled it herself): no wake and no attempt spent. She is already acting on it.
- `delegationSweep(ctx, ceo, now)` is called from `operatorStep` for each active org, **outside** `operatorGate`. The owner asked for this work, so the involvement level does not hold it back.
  - (a) `active` past `deadline_at`: if the target is a DevOps request waiting for the owner's approval, set `waiting_owner` (cause `policy`). If the target is a consultation the table already shows `ended` (a missed event), end it from the row. Otherwise end it `timed_out`, which follows the failed path above.
  - (b) A failed delegation whose task is still open with no newer attempt after `DELEGATION.stallMinutes`: re-wake Ada once (dedupe state `stall`). After a second stall the server reports to the owner, as at the limit.
- `delegationsOf(db, taskId)` feeds the task DTO and `showDecision`.

**Changed server files**

| File | Change |
|---|---|
| `ceo/gateway.ts` | `case 'delegate'` → `delegate(...)`; add `'delegate'` to `WRITE_OPS` (so `keyChatOnly` refuses it, as it does other writes); refused in `order` turns, like `task create`. |
| `ceo/wakes.ts` | `endDelegationOnEvent` before the self-caused filter (see above). In the `ConsultationEnded` case and in the follow-up case: replace the usual wake with `delegation_failed` on failure, add `taskId`/`delegationId` to `consultation_result` on success, and send no wake at the limit. |
| `ceo/operator.ts` `operatorStep` | Call `delegationSweep` for each org (try/catch like `operatorPass`). `devopsRequestOf` and `carryOut` are unchanged: the floor's own environment remedy stays as it is (GWP-605 owns that). |
| `ceo/tasks.ts` | `CeoTaskDto.delegations`. In `updateTask`, when status becomes `done` and the task has a thread, also post Ada's note into the thread as her message (`data:{delegation:{taskId, status:'done'}}`), so the result reaches the chat as well as the `task_done` Desk notice. |
| `ceo/brief.ts` | Rewrite `ROUTING_RULE`: "Pick who does it, and say it in one line: `aom ceo delegate --title ... --route devops\|consult\|card\|repair\|self --why "<one line>" ...`. The server follows it and tells you when it ends. Ask the owner (`--route owner --matter approval\|budget\|rights\|product`) only for matters that are theirs." In the wake brief, a section "## Requests you are following" lists the open delegations and the failed ones waiting for a next route, with `suggestions`; outside text is fenced with `renderUntrusted`. Add an `OPERATOR_STUCK_HINT`-style hint for `delegation_failed`. |
| `packages/shared/src/prompt/ceo.ts` | `CEO_CLI_HELP`: the `delegate` line (consult: `--agent` and the `consult` flags). `renderCeoChatSection`: "When they ask for work, delegate it (`aom ceo delegate`, which opens the task)". The `consultation_result` help mentions that a delegated one carries its task. |
| `ceo/decision-memory.ts` | `showDecision('task:<id>')` lists the attempts (route, who, why, status, cause, times). The label `delegation` → "Picked who does a request". |
| `chat/ceo-turns.ts` | `handoverSummary` and the owner-context delta list the open tasks with their current route (`Test site slow [in_progress: DevOps on devbox, attempt 1]`). `buildChatStart` itself is unchanged; `BOARD_ACTIONS` is unchanged, because the underlying `devops`, `consult` and `intake` actions are still recorded on the turn. |
| `ceo/learning.ts` `onOwnerAnswer` | No change: the `owner` route does not create Desk questions. Leave it as it is and note this in the report. |

**Runner** `apps/runner/src/aom/aom-cli.ts`: `aom ceo delegate` → `ceoDelegate(ctx, p)` builds the rpc. It takes `--task|--title`, `--request`, `--route`, `--who`, `--why`, `--matter/--key/--question` (owner), `--action` plus the action's own flags (repair), the devops, consult (`--agent` repeatable, `--question`, `--quote`, `--project`, `--card`, `--branch`, `--rounds`, `--minutes`) and intake flags (reuse `ceoParams`), `--result` (self) and `--dry-run`. It prints the route line or the refusal, and needs no `--wait`. Add a usage line, the `case 'delegate'` in the `ceo` sub-switch, and help in `CEO_CLI_HELP`. Do not change `chat.ts` or `devops-route.ts`.

**Web** `apps/web/src/components/chat/MessageList.tsx`: a message with `data.delegation` renders as a new `RouteLine` (`components/chat/RouteLine.tsx`): a compact row with the route icon, the body, a status badge (working / done / failed / no answer / timed out / needs you) and a link to the target (DevOps request, card, consultation). `data.result` shows in a collapsed "Reported by DevOps (not checked)" or "Advice from <agent> (not checked)" block when `data.untrusted`. `Chat.tsx` and `CeoChat.tsx` need no change beyond what they inherit. Use `data-testid="chat-route-line"` for the tester.

### 4.5 Rights, untrusted text and secrets

- `delegate` never widens anything. Every route acts through `runAction`, so the policy modes, reserved keys, `HARD_NEVER`, the untrusted-origin rules and every CEO limit apply unchanged. The only new limit is a further restriction.
- Re-routing from a `delegation_failed` wake carrying DevOps or consultation text runs with `untrusted: true`, so `UNTRUSTED_RECOMMEND` keeps hires, models, orders and deploys from being decided. `REPAIR_ACTIONS` excludes them anyway. `consult.agent` is not in `UNTRUSTED_RECOMMEND`, so asking a colleague from a wake stays possible, which is intended (advice only).
- Consultation answers are advice. A delegation ending `done` on a consultation never approves, grants or unblocks anything by itself; Ada must still act through `runAction`.
- Outside text (DevOps summary, consultation answer) is already redacted by its source (`redactSecretShapes` in GWP-614's `safeParts`). It is stored masked again (`maskSecrets`), flagged `untrusted`, kept out of message bodies and fenced with `renderUntrusted` wherever a brief shows it.
- Visibility: delegations sit on the org's task stream (audience org) and are shown only in the owner's CEO thread and the CEO API, under today's CEO authz.

### 4.6 Walk-through: "the test site is slow, sort it out"

1. Owner turn. Ada runs `aom ceo delegate --title "Test site is slow" --request "the test site is slow, sort it out" --route devops --env test --text "The test site is slow. Find the cause (containers, host load, database) and fix it within the environment." --why "the test site is an environment matter: DevOps checks the containers and the host" --reason "..." --confidence 0.85`.
2. The server creates the task, files the DevOps request (`devops.request`: decided by default, so no owner question), starts delegation 1, watches the request and posts `→ DevOps on devbox: the test site is an environment matter ...`.
3. DevOps finishes. `DevOpsRequestCompleted(done)` → delegation `done`, the result line is posted with the masked summary, and `task_follow_up` wakes Ada. She closes the task with the result in her words; the note is posted in the chat and the `task_done` notice is raised.
4. Failure variant: `failed` → `delegation_failed` wake → Ada runs `delegate --task <id> --route consult --agent Mary --question "..." --why "DevOps found the host fine; the slowness may be in the code"` → the line `↻ DevOps could not fix it (failed). Next: architect Mary (advice) ... Attempt 2 of 3.` If the consultation ends `no_answer` (for example at its time limit), `delegation_failed` replaces the `consultation_result` wake and Ada tries a third route. If the third fails as well (with the default limit of 2), the server reports to the owner and stops.

## 5. Acceptance criteria → design

| AC | Covered by |
|---|---|
| The owner writes "the test site is slow, sort it out"; Ada answers with one line naming who and why, follows it and reports the result without further prompting | `delegate` + `routeLine` posted by the server (4.4 step 6); target watch, `endDelegationOnEvent`, result line, `task_follow_up` → `task update done` posted in the chat (4.4 tasks.ts); `delegationSweep` deadline. Tests: server `ceo-delegation.test.ts` "devops route end to end"; web `RouteLine` test; E2E (tester). |
| When the first route fails or ends with no answer, Ada chooses another route herself and tells the owner in one line | `endOfEvent` → failed / no_answer / timed_out → `delegation_failed` wake with suggestions → `delegate --task` → re-route line. Tests: shared `suggestRoutes` after a failure; server "failed devops → wake → attempt 2 line"; server "consultation no_answer → delegation_failed, no consultation_result". |
| Ada asks the owner only for owner-only decisions; a routine request completes without any owner question | `ownerMatterProblem` refuses `--route owner` for non-owner matters and for keys delegated to Ada; routine routes create no Desk question (asserted: no `desk_items` with `kind='question'` and no `needs_you` notice in the devops end-to-end test). The only owner contacts are a `recommended` underlying action (the owner's own policy) and the exhausted report (allowed by the constraints). |
| Each route choice and its result are recorded on Ada's action log / decisions with the reason | The `ceo_actions` audit row of the underlying action (reason); `CeoDelegationStarted/Ended` events (audit log); the `delegation` decision memory with `why` + reason; `aom ceo show decision task:<id>` lists the attempts and their results. Test: server "records decision and events". |
| Constraint: re-routing bounded, configurable | `maxReroutesPerTask` (Authority tab), `reroutesLeft`, server refusal and the exhausted report. Tests: shared bounds; server "limit reached → refused + owner report + waiting_owner". |
| Constraint: CEO limits still apply | Every route goes through `runAction`. Test: `maxActionsPerHour = 1` → second delegate `recommended`/refused per the limit, not bypassed. |

## 6. Tests (by the builder unless marked)

- `packages/shared/test/ceo-delegation.test.ts`:
  - `suggestRoutes`: "the test site is slow" → devops; "what would changing the brief builder affect?" → consult architect; "add CSV export to reports in P5" → card; "how many cards are blocked?" → self; a failed devops attempt moves devops last and offers repair.
  - `ownerMatterProblem`: undelegated reserved key → ok; delegated key → refused; `product` → ok; an unknown matter → refused.
  - `reroutesLeft`: 0, 1, 2 and the limit; owner attempts are not counted.
  - `routeLine` / `resultLine`: one line, at most 200 characters, no newline.
  - `endOfEvent`: each row of the mapping table in 4.2, including `ConsultationEnded` with `answer`, `decision`, `no_answer`+`time_limit`, `no_answer`+`round_limit` and `asker_ended`.
- `packages/shared/test/ceo-policy.test.ts`: the new limit's default, range and stored-policy parse.
- `apps/server/test/ceo-delegation.test.ts` (DB, like the other `ceo-*` server tests):
  - devops end to end (route line, watch, done → result line + follow-up wake, `task update done` → chat message; no owner question);
  - failed → `delegation_failed` wake, no `task_follow_up` duplicate;
  - re-route from the wake (untrusted origin) → attempt 2 line;
  - limit reached → refusal + exhausted report + `waiting_owner` + one `needs_you`;
  - `--route owner` with a non-owner matter refused;
  - repair with a non-repair action refused;
  - deadline sweep → `timed_out`; a DevOps request awaiting approval → `waiting_owner`;
  - `recommended` underlying action → `waiting_owner`;
  - card split → follows the children;
  - consult route against the real GWP-614 `consult` action and `endConsultation` (see `apps/server/test/consultations-ada.test.ts` for the setup):
    - opened → watch `consultation:<id>`, deadline from `deadlineAt`;
    - "Not opened" (`result.refused`) → no delegation, no attempt spent;
    - `answer` → `done` and one `consultation_result` wake carrying `taskId`;
    - `no_answer` at the time limit → `delegation_failed` and no `consultation_result`;
    - Ada's `consult-reply --end` → delegation `cancelled` with no wake (the self-caused path).
- Regression (run per file): `ceo-actions*`, `ceo-wakes*`, `ceo-tasks*`, `ceo-gateway*`, `ceo-operator*`, `ceo-brief*`, `consultations-ada*`, `chat-relay*`/`ceo-turns*` server tests; runner `aom-ceo.test.ts` and `aom-ceo-front-door.test.ts`, extended for `aom ceo delegate` argument building and help; runner `devops-route` and chat tests unchanged and green; web `MessageList`/`RouteLine` tests and `AuthorityTab` tests.
- E2E (tester; builders do not edit E2E): in `e2e/` CEO chat, the owner sends "the test site is slow, sort it out" with the mock agent. The test checks the route line, the DevOps request filed and followed, and the final result in the chat. A second case simulates a failed request and checks the re-route line, then the exhausted report at the limit. No existing spec needs to change (`e2e/tests/consultations.spec.ts` covers consultations without a task and stays as it is).

## 7. Risks

- **Group order (ada-floor).** GWP-605 (Ada sends DevOps and follows it) and GWP-601/602 also touch `operator.ts`, `wakes.ts` and the DevOps follow-up. Build this card **after GWP-605** where possible, and reuse its follow-up helpers rather than adding a second DevOps follow-up path. If GWP-605 lands a DevOps result wake of its own, `endDelegationOnEvent` must run before it and suppress the duplicate wake for a delegated request.
- **The self-caused filter in `wakes.ts`.** Moving `endDelegationOnEvent` in front of it must not move any existing wake in front of it. Only the delegation bookkeeping runs there. A regression test is needed: Ada's own action still wakes nobody.
- **GWP-614's clarify gap.** A delegated consultation whose answerer asks `clarify` waits for Ada with no wake, and ends `no_answer` at its time limit. This design counts that as a failed route, which is acceptable; the gap itself goes to the backlog.
- **GWP-609 / GWP-606 (owner turn path, actAsAda).** `delegate` reads the origin from `ceoCallContext` exactly as `task create` does; no new provenance.
- **Double messages.** Ada's own reply in the owner turn will usually repeat the route. Accept that: the server line is the guaranteed record. The brief asks her not to restate it word for word.
- **Size.** About 900–1200 changed lines across shared, server, runner and web, plus tests. Risk tier is already `large`.
- **API-key chats** (`key-chat.ts`) cannot create tasks today (no `chatThreadId`), so they cannot delegate. This is out of scope; noted for GWP-609.

## 8. Assumptions about GWP-614 (checked after it landed; see section 0)

| # | Assumption | Result |
|---|---|---|
| 1 | GWP-614 gives Ada a CEO action (`consult`, own `ActionClass`) that opens a consultation through `runAction` and returns `{consultationId}` in `result`. | **Revised:** class `consult.agent`; params by agent name only; a "Not opened" result comes back as `executed` with `result.refused`, and the adapter treats it as a refusal. |
| 2 | GWP-614 appends a terminal event `ConsultationEnded {consultationId, orgId, outcome, reason, summary?}`. | **Revised:** no `orgId`/`summary` in the payload (scope plus `consultationResultDetail`); `reason` is an enum; there is already a `consultation_result` wake; the self-caused filter means the delegation must end before it. |
| 3 | Consultation text is stored redacted and marked untrusted. | Confirmed. |
| 4 | A consultation has a wall-clock limit Ada can read. | Confirmed (`deadlineAt`). |
| 5 | Ada may open consultations from wake turns as well as owner turns. | Confirmed. |
| 6 | GWP-614 adds the `consultation` watch kind to `CeoTaskWatch` (or leaves it to this card). | Confirmed: left to this card (events and the ipc task op). |

## 9. Card Brief (for the builder)

See the `aom brief` text recorded with this design.
