# A Desk question about the environment does not start a DevOps request by itself; DevOps re-checks before asking for access

## The question

On 2026-12-02 the testers of GWP-3 and GWP-5 each asked about the same broken test database (postgres-test on
127.0.0.1:5433, `could not resize shared memory segment ... No space left on device`). The owner fixed the host around
02:15 and answered both questions with "fixed, rerun" (ledger 7b716d56 and 4c1c1af2). At 03:06 a DevOps item still
appeared ("Docker access to inspect and recreate the postgres-test container (127.0.0.1:5433) with a larger
--shm-size"), and it came back with every new shift until the server withdrew the request at 08:33.

This report answers four questions:

1. Which path created that item?
2. How do environment questions become one shared Desk question that waits for the owner?
3. How does an answer close the problem, so the question and the request do not come back?
4. How does DevOps check the current state before it asks for access it does not have?

## Findings

### F1. What `devops.task 701eaef3a9` is

- `701eaef3a9` is a **runner-local held item**, not a server request id. Held ids are 6 to 32 lowercase hex characters
  (`apps/runner/src/policy/held.ts:28`). The `devops.task` kind is the hold that `gateDevopsShift`
  (`apps/runner/src/policy/gate.ts:477`) puts on a DevOps shift start.
- The title is the `--needs` text of `aom devops-outside`. A DevOps engineer in the safety box calls it when the request
  needs something the box does not allow (Docker here). `Runner.holdOutside` (`apps/runner/src/runner.ts:3614`) then
  holds the shift start as one `devops.task`: "DevOps helper X needs to work outside the safety box: <needs>".
- "Every new shift re-asked it" matches `Approvals.hold` with `requestKey: devops:<requestId>`
  (`apps/runner/src/policy/approvals.ts:194`). Each new DevOps shift for the same server request refreshes the same held
  item ("still waits for your yes (the same request, a new shift)") and publishes it again as a Desk notice
  (`syncLocalSteps`, `apps/server/src/runner-gateway/handlers.ts:1665`). The box agent asked again each time because
  nothing told it the problem was already fixed.

So the chain was: **a server DevOps request for the shm problem → a DevOps box shift → `aom devops-outside` → held
`devops.task` → re-dispatched shifts kept refreshing it.**

### F2. Which server path created the parent request

GWP is the platform team's project. A GWP-16 tester received the exact refusal text of the gateway: "`aom devops` is not
available to the platform team". That rules out two paths:

| Path | Creates a request for a GWP card? |
|---|---|
| `devopsTopicQuestion` (`commands/question-flow.ts:253`, `aom question --topic environment\|sandbox\|tooling`) | **No**: returns early for the platform project (line 271). The testers' questions reached the Desk instead, which is what the ledger shows. |
| `RunnerHandlers.devopsRequest` (`runner-gateway/handlers.ts:1705`, `aom devops` from a shift) | **No**: refused for the platform project (line 1723). |
| `devopsQuestionEvents` (`commands/devops-routing.ts:95`) | No request at all; it only raises a question for an existing request. |
| **CEO `devops` action** (`ceo/actions.ts:898`, `aom ceo act devops --project KEY [--card REF]`) | **Yes**: no platform guard and no check for an open Desk question. |
| `environmentNotReadyEvents` (`commands/testing.ts:452`), from a tester's `shift.rejected{environment_not_ready}` | Yes (no platform guard). But its text is "Start the app: ..." or "Install Docker ...", and the shm error happened inside the tester shift (global setup), not at the runner's preflight. |
| Owner's own request from the app (`createDevOpsRequest`) | Possible, but "without the owner's answer" rules it out. |

**Most likely: the CEO question step.** A blocking question walks the chain: the card's people, **then the CEO**, then
the desk (`nextRoute` → `ceoRoute`, `commands/escalation.ts:162-188`). The GWP-3 question asked explicitly for "the
workstation owner/DevOps". The CEO brief tells the CEO to delegate "repairing environments" to DevOps with
`aom ceo act devops` (`ceo/brief.ts:262`). The CEO action files the request with `origin: 'ceo'` and the CEO as
`requestedBy`, and nothing stops it while the owner's question is open.

I cannot read production data from this workstation, so this is a strong inference, not a proof. One read-only query on
production settles it (03:06 SAST is 01:06 UTC):

```sql
SELECT id, created_at, origin, requested_by, card_id, left(summary, 200)
  FROM devops_requests
 WHERE created_at BETWEEN '2026-12-02 00:30Z' AND '2026-12-02 01:30Z'
 ORDER BY created_at;
```

- `origin = 'ceo'` means the CEO action.
- `requested_by.kind = 'system'` with name "Test environment check" means the tester preflight.
- `requested_by.kind = 'user'` means the app.

The design closes **all** of these paths for environment problems. The CEO path comes first in the build order, as
requirement 5 asks.

### F3. What exists today

- **Text dedupe.** `findOpenDuplicate` + `mergeEvents` (`commands/escalation.ts:258-313`) already attach a second
  question to an open one (`QuestionMerged`). The projection moves the card blockers onto the surviving question, and
  answering it unblocks every card and posts the answer on each card thread (`mergedAnswerNotes`,
  `projections/desk.ts:267`). It matches on word similarity (≥ 0.8 Jaccard, the same numbers required). The two tester
  questions were worded very differently, so they did not merge.
- **Same card asking again.** `repeatGuard` / `serialRepeat` handle the same card and stage only. Nothing links an
  answer to a *problem* shared across cards.
- **Topic questions.** `devopsTopicQuestion` turns every `--topic environment|sandbox|tooling` question into a DevOps
  request at once (Lean Team v3). A blocking one also parks the card on it. This is the "question starts a request by
  itself" behaviour the card forbids.
- **Answer hooks.** `answerDeskItem` (`commands/desk.ts:100`) already runs per-subkind hooks after the answer
  (`testerLoopAnswered`, `needsSplitAnswered`). That is the natural place for an environment-question hook.
- **Request columns.** `devops_requests` has no column that says which problem a request is about, so "withdraw the
  requests for this problem" cannot be expressed today.
- **The DevOps prompt.**
  - The base instructions are `renderDevopsInstructions` / `renderDevopsPrompt` in `packages/shared/src/prompt/devops.ts`.
    They are rendered **by the runner** (`apps/runner/src/devops/requests.ts`, `aom-cli.ts`).
  - The runner adds `DEVOPS_BOX_NOTE` (`apps/runner/src/devops/requests.ts:247`), which says "If the request needs
    something the box does not allow ... run `aom devops-outside`". It has no "check first" rule.
  - The role text (`roles/builtin.ts:214`) says "Check the current state first", but it is stored per agent at hire
    time, so a change there does not reach existing engineers.
- **What the box can check.** The DevOps box reaches no loopback or private address (`apps/runner/src/box/egress-allow.ts`,
  card 13). Inside the box DevOps cannot probe 127.0.0.1:5433 or run `docker inspect`. With the access it already has,
  the re-check is: the request thread and the card (the owner's answer), logs it can read, and probes that work. So the
  **server must give DevOps the problem's question and answer**. A prompt rule alone is not enough.

## Options

### A. Where an environment question goes

| Option | Pros | Cons |
|---|---|---|
| A1: keep topic → DevOps direct; only add problem-key dedupe | Smallest change | Breaks AC1/AC2 ("one Desk question and zero DevOps requests while unanswered") |
| **A2: every environment-problem question becomes a Desk question for the manager, with a "Let DevOps fix it" option** | Exactly what the card asks; the owner decides; one place to dedupe | The Lean Team v3 shortcut goes away for these questions; more owner clicks |
| A3: keep the chain (peers, CEO), forbid CEO filing | Less owner load | The CEO and peers cannot fix a host. The CEO step is what created the request (F2), and "only the owner picks DevOps" gets messy with agent answers |

**A2**, routed straight to the desk. The builder test-gap path (`--topic tests` under "test without an environment") stays
as it is: it is a deliberate test-run path, which the constraints keep.

### B. What makes two questions "the same problem"

| Option | Verdict |
|---|---|
| B1: wider text similarity | Fragile. The two incident texts share too few words. |
| **B2: a derived problem key `env:<workstation>:<target>:<signature>`** | Deterministic and testable. It catches the incident (both texts contain `127.0.0.1:5433` and the shm error). |
| B3: ask the agent to pass `--target/--error` | Agents fill it in inconsistently. It can be added later as an optional override of B2. |

**B2.** When no key can be derived, the existing text dedupe still applies.

### C. How "already fixed" reaches DevOps

| Option | Verdict |
|---|---|
| C1: prompt rule only | DevOps in the box cannot see the host state (F3). It would keep asking. |
| **C2: the server withdraws the requests on answer, gates new ones, and gives the remaining ones the answer (thread message plus an optional brief section); the prompt carries the re-check rule** | Covers old runners through the thread history; new runners get a clear section. |

## Recommendation and design

### 1. The problem key (shared, pure)

New `packages/shared/src/devops/environment-problem.ts`, exported from the shared index:

```ts
export interface EnvironmentProblem { key: string; target: string; signature: string }

/** null: no confident key (the text dedupe still applies). */
export function environmentProblemOf(text: string, workstationId: string): EnvironmentProblem | null;
```

- **target**: the first `host:port` in the text. `localhost`, `127.0.0.1`, `::1` and `0.0.0.0` all become `127.0.0.1`.
  Hosts are lowercased.
- **signature**: the first match in an ordered catalogue (most specific first):

  | Signature | Pattern |
  |---|---|
  | `shm_exhausted` | `could not resize shared memory segment` or `/dev/shm` with "no space" |
  | `disk_full` | `No space left on device` |
  | `conn_refused` | `ECONNREFUSED` or `connection refused` |
  | `auth_failed` | `password authentication failed` |
  | `db_missing` | `database "..." does not exist` |
  | `timeout` | `timed out` / `ETIMEDOUT` |

  Fallback: a quoted error in the text (`'...'` or `"..."`), lowercased, digits turned into `#`, paths and hex removed,
  cut at 80 characters, then a short sha256 (`err_<8 hex>`).
- A key needs **both** a target and a signature. The key is `env:${workstationId}:${target}:${signature}`. It is scoped
  per workstation because 127.0.0.1:5433 on another computer is a different database.
- GWP-3's and GWP-5's texts give `env:<ws>:127.0.0.1:5433:shm_exhausted`. That is a unit test with the two real texts.

### 2. Raising an environment question (server)

An **environment-problem question** is a question whose `topic` is in `DEVOPS_TOPICS`, or whose text yields a problem
key. The builder test-gap case is excluded: it keeps `isBuilderTestGapQuestion` → `builderTestGap*` unchanged.

New module `apps/server/src/commands/env-questions.ts`:

- `environmentQuestion(ctx, tx, shift, card, agent, report): Promise<Result | undefined>`. It is called from
  `raiseQuestion` (`commands/questions.ts`) **in place of** `devopsTopicQuestion`, after `repeatGuard`.
  - The test-gap branch of `devopsTopicQuestion` stays: move it into its own function and call it first.
  - The rest of `devopsTopicQuestion` (create request / attach to open request / park on request) is removed.
  - `environmentNotReadyEvents(..., fromQuestion)` then loses its only question caller. Keep the parameter or drop it,
    whichever the builder prefers.
- Steps:
  1. `problem = environmentProblemOf(report.text + ' ' + (report.doing ?? ''), shift.workstation_id)`.
  2. **Answered recently?** Look for an answered `environment_problem` item with the same `subject_key`, answered within
     `ENV_ANSWER_WINDOW_HOURS = 24`, whose answer was not "Let DevOps fix it" (or whose DevOps request has finished).
     - If this card has **not** already been given that answer since it was given (no `DeskItemRepeated` from this card,
       which you can track in `data.repeatedCardIds`): append `DeskItemRepeated`, post a card message, and return
       `accepted: true` with "The owner already answered this problem at <time>: "<answer>". Re-run with that answer;
       if it still fails after the answer, ask again and it goes to the owner as still failing." A blocking question
       does **not** park the card. Return `continueShift: true` when the runner supports it (`QUESTION_CONTINUE_CAPABILITY`,
       as `builderTestGap` does); otherwise end the shift and **requeue** the card (no blocker).
     - If it **has**: raise a new question (step 4) with `data.recurrenceOf = <old item id>` and a title prefix
       "Still failing after "<answer>": ...". A question the owner has not answered is never hidden.
  3. **Open already?** Look for an open `environment_problem` question with the same `subject_key` in the same org, or
     else `findOpenDuplicate` by text. If found, raise and merge exactly as `raiseQuestion` does today (`QuestionRaised`
     + `mergeEvents`). The blocking card waits on the survivor (`QuestionMerged` moves the blockers). No DevOps request.
  4. **Otherwise:** `QuestionRaised` with:
     - `subkind: 'environment_problem'` (new value in `DESK_SUBKIND`, `packages/shared/src/testing/index.ts`).
     - `subjectKey: problem?.key` (a **new optional field** on `QuestionRaised`; the desk projection passes it to
       `insertItem`, whose `subject_key` column already exists).
     - `data: { problemKey, target, signature, workstationId }`.
     - `routedTo: 'manager'`, `chainLevel: 'desk'`: it goes straight to the desk.
       - Add `environment?: boolean` to `RouteInput` so that `nextRoute` returns `desk`. The comment at
         `escalation.ts:179` ("they become a DevOps request") must change.
       - Re-routing by `escalateEvents` keeps it at the desk.
     - **options**: the agent's options, then two fixed ones with stable ids:
       `{ id: 'env-fixed', label: 'It is fixed: re-run' }` and `{ id: 'env-devops', label: 'Let DevOps fix it' }`.
       `--recommend` keeps pointing at the agent's options.
     - blocking / park / claim release: as today in `raiseQuestion`.
- **No `createDevOpsRequestIn` call anywhere in this module except the answer hook (§3).**

### 3. Answering (server)

`environmentQuestionAnswered(ctx, tx, item, optionId, answer, by)` in `env-questions.ts`. It is called from
`answerDeskItem` beside `testerLoopAnswered`, and only acts when `item.subkind === 'environment_problem'`.

**`optionId === 'env-devops'` and the answer comes from a person (`answeredBy.userId`):**

- `createDevOpsRequestIn` with:
  - `workstationId: item.data.workstationId`, `orgId`, `strictOrg: true`.
  - `cardId: item.card_id`.
  - `requestedBy: { kind: 'user', id, name }`. Being the owner's own words, it also gets `fromWorkstationOwner` when it
    is their workstation, as today.
  - `summary`: the question, what the agent was doing, and the owner's note.
  - `problemKey`: new, see §5.
  - `context: { deskItemId }`.
- Park every card the item unblocks on that request: one `TestEnvironmentParked{ requestId, problem: 'app_not_deployed'
  | 'sandbox' | 'tooling' }` per card, in the **same append, after** `QuestionAnswered`. The projection order makes the
  cards `waiting` and not `queued`. The request finishing resumes them through the existing park path.
- No DevOps engineer for the org on that workstation (`no_devops_agent`): refuse the answer with a clear 409 ("this
  workstation has no DevOps engineer: answer with what you did instead"). The owner is not left with a silent no-op.

**Any other answer (`env-fixed`, an agent option, free text):**

- Withdraw the requests for the problem: `devops_requests WHERE org_id=$1 AND problem_key=$2 AND status IN
  ('queued','needs_approval')`, through `failDevopsRequestEvents(rows, 'Withdrawn: the owner answered the environment
  question <id>: "<answer>"', 'The owner answered that the problem is fixed.')`. It already resolves the request's
  approval Desk item.
- For `running` ones: post a `threadMessage` with the answer (old runners see it under "Thread so far") and do not fail
  them. The DevOps engineer closes them as "already fixed" (§6), and the existing report path stays consistent.
- The withdrawn requests' shifts end the way the 08:33 withdrawal did today. Reuse that path: check how a failed request
  ends a shift that is held on the runner, so the held `devops.task` disappears.
- The cards resume through the existing unblock. The answer is on each card thread (`mergedAnswerNotes`) and in the ledger.

**Agents may not pick `env-devops`.** Refuse it in the agent answer paths that emit `QuestionAnswered`
(`commands/escalation.ts` agent answer, `ceo/actions.ts` `answer`): "only the owner can send an environment problem to
DevOps; escalate it". Routing straight to the desk makes this rare; the guard makes it impossible.

### 4. The other paths that can create a request for an environment problem

One shared gate in `env-questions.ts`:

```ts
/** An open or recently answered environment question for this problem, else undefined. */
export async function environmentProblemGate(tx, orgId, problemKey):
  Promise<{ state: 'open' | 'answered'; deskItemId: string; answer?: string } | undefined>;
```

Apply it in these places, each only when the request text yields a problem key:

1. **CEO `devops` action** (`ceo/actions.ts`, in `prepare`, before the plan is shown). Fix this one first: it is the
   most likely origin (F2).
   - Open: refuse with "the owner has an open question about this problem (<id>); answering 'Let DevOps fix it' there
     sends it to DevOps".
   - Answered: refuse with the answer.
   - Also add one line to the CEO brief (`ceo/brief.ts:262`): "An environment problem a card asked about waits for the
     owner's answer on the desk: never file DevOps for it yourself."
   - Every other CEO request keeps its behaviour.
2. **`RunnerHandlers.devopsRequest`** (`aom devops` from a shift): open or answered → return `[false, undefined, "<the
   question or the answer>"]` and create no request. Other `aom devops` requests are unchanged.
3. **`environmentNotReadyEvents`** (tester preflight): open → park the card on the question (link it as a blocker, as in
   §2.3) instead of filing. Answered → file nothing; the tester re-runs. The problem key comes from `env.detail`, which is
   usually null, so this changes nothing in most runs.

Hygiene, conflict attempts, phase follow-ups, runs, schedules, setup proposals, the regression loop and the owner's own
UI request are **not touched**.

### 5. Data model

- Migration (next free number after `3027`, check at build time):

  ```sql
  ALTER TABLE devops_requests ADD COLUMN problem_key text;
  CREATE INDEX devops_requests_problem_open ON devops_requests (org_id, problem_key)
    WHERE problem_key IS NOT NULL AND status IN ('queued','running','needs_approval');
  ```

  Optionally also add `CREATE INDEX ... ON desk_items (org_id, subject_key) WHERE subject_key IS NOT NULL`, if no such
  index exists yet.
- Events (new optional fields only, replay-safe):
  - `DevOpsRequested.payload.problemKey?: string`. The projection writes `problem_key`.
  - `QuestionRaised.payload.subjectKey?: string`. The projection writes `subject_key`.
- `createDevOpsRequestIn` gets `problemKey?: string`.
- No data migration. Existing open questions and requests carry no key and keep working exactly as today.

### 6. The DevOps prompt: re-check before widening access

- **`renderDevopsInstructions`** (`packages/shared/src/prompt/devops.ts`) gets a fixed section, always rendered, after
  "# Granted access". Export the text as `DEVOPS_RECHECK_RULE` so tests and the runner note share it:

  > # Before you ask for more access
  > Before you ask for anything you do not have (`aom devops-outside`, `aom devops-approval`, Docker, an install, a write
  > outside your folders), check whether the problem still exists, using only the access you already have: re-run the
  > failing check if you can, read the request's thread and its card (`aom card show`; an answer such as "fixed" from
  > the owner counts), and look at the current state you can see.
  > If it is already fixed, do not ask for anything: end the request with
  > `aom devops-done --summary "Already fixed: <what you checked and what it showed>" --command "<the check you ran>"`.
  > Ask for more access only when the check shows the problem is still there, and say in your reason what the check
  > showed (or that you could not check it with your access).

- **`renderDevopsPrompt`**: when `devops.environmentProblem` is set (new optional `DevopsShiftSchema` field
  `{ question: string; status: 'open' | 'answered'; answer?: string; answeredAt?: string }`, filled in by
  `runner-gateway/brief.ts` from the request's `problem_key` / `context.deskItemId`), render a `## The environment
  problem` section:
  - the question and its state, with the answer fenced as org text;
  - when answered as fixed: "The owner answered that this is fixed. Verify with what you have and close the request as
    already fixed; do not ask for access."
  Check that `DevopsShiftSchema` is a plain (non-strict) `z.object`, so older runners ignore the new field.
- **Runner `DEVOPS_BOX_NOTE`** (`apps/runner/src/devops/requests.ts:247`): put one sentence in front of "Run:
  `aom devops-outside`": "First check the problem still exists (see 'Before you ask for more access'); if it is already
  fixed, end with `aom devops-done --summary "Already fixed: ..."`." The prompt is rendered by the runner, so this needs a
  runner release: bump `RUNNER_VERSION` (`apps/runner/src/version.ts`).
- No change to the approval flow, the runner gate, the held items or the local yes. Access is never widened without the
  owner.

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| Two cards, same target and error → one Desk question linked to both, zero requests while unanswered | §1 key; §2 steps 3–4 (`subject_key` lookup, `QuestionMerged`); §2 never calls `createDevOpsRequestIn`; §4 gates on other paths |
| A request only after the owner picks "Let DevOps fix it"; any other answer creates none | §2 options; §3 `env-devops` from a person only; agent answer paths refuse it |
| "Fixed" → every linked card resumes, open or queued requests for the problem are withdrawn, later shifts neither re-ask nor re-file | §3 withdraw by `problem_key` plus the existing unblock and merged answer notes; §2 step 2 (recent answer returned, no new item); §4 gates |
| A request whose condition is already fixed closes as "already fixed" with evidence, and no access request reaches the owner | §6 rule plus the `environmentProblem` section; §3 withdraws queued requests before they run; thread message for running ones |
| The DevOps instructions state the re-check rule, and a test asserts it in the rendered prompt | §6 `DEVOPS_RECHECK_RULE` in `renderDevopsInstructions`; shared test |
| No access widened without explicit owner approval | No change to the runner gate or approvals; the CEO and agents cannot pick `env-devops` |
| Unit tests: dedupe, no request before the answer, request on DevOps, withdraw on fixed, no re-ask | Test list below |

## Tests (for the builder)

**apps/server**, new `test/env-questions.test.ts`, using the real texts of 7b716d56 and 4c1c1af2:

1. Card A asks an environment question (blocking, no topic, shm text) → one `environment_problem` desk item routed to
   the manager with `subject_key` set, A blocked, `devops_requests` count 0.
2. The same with `--topic environment` → the same result, count still 0. This is a regression of the old direct
   request, now changed.
3. Card B with differently worded text and the same target and error while A's item is open → B's item is superseded
   into A's, B is blocked on A's item, `affected_card_ids` holds both, count 0.
4. Answer `env-devops` as the owner → exactly one request with `problem_key` set, A and B `waiting` with
   `parked_request_id` = that request.
5. Answer `env-fixed` → A and B queued; a queued request and a needs_approval request with the key are failed with the
   "Withdrawn" summary; a running one gets a thread message only.
6. After (5), a new shift of A asks the same thing → no new desk item, `DeskItemRepeated`, the answer is returned, no
   request. A second time from A → a new "Still failing after ..." item.
7. A shift's `aom devops` (gateway `devopsRequest`) with the shm text while the item is open, and again after the
   answer → refused, count 0. A request with unrelated text is still created.
8. CEO `devops` action with the shm text and `--card` while the item is open → refused. Unrelated text → still created.
9. An agent answering an environment item with `env-devops` → refused.
10. Builder test-gap path (`--topic tests`, test without an environment) → unchanged. The existing tests still pass.

**packages/shared:**

- `environment-problem.test.ts`: both incident texts give the same key; `localhost:5433` and `127.0.0.1:5433` match;
  a different port or a different error gives a different key; no target gives null.
- `prompt/devops.test.ts`: `renderDevopsInstructions` contains `DEVOPS_RECHECK_RULE` and "Already fixed";
  `renderDevopsPrompt` with `environmentProblem` answered renders the section.

**apps/runner:** a small assertion that `DEVOPS_BOX_NOTE` contains the re-check sentence.

**Regression:** the existing DevOps request tests (hygiene, conflict attempts, phase follow-ups, runs, test environments,
question-flow test-gap) and the escalation and merge tests still pass. Expect to update tests that asserted "topic
environment creates a request": that behaviour is changed on purpose.

## Risks

- **Behaviour change (intended).** `--topic environment|sandbox|tooling` no longer files a DevOps request by itself.
  Update the docs: ARCHITECTURE section 15 / 16 and the USER-GUIDE paragraph on topic questions, if present.
- **Wrong merge.** A key needs a target *and* a signature, scoped per workstation and org. A wrong merge only links a card
  to an item; the owner still sees each card's own message, and the cards resume on the answer.
- **Owner load.** Environment questions skip the CEO and peers. That is intended: they cannot fix a host. The 24-hour
  answered-key reuse keeps repeats off the desk.
- **Conflicts.** GWP-32 (cancel/retry DevOps request) and GWP-29 (park DevOps work) touch `commands/devops.ts`; GWP-34
  (re-check a held request before running) touches runner DevOps routing. The overlap with this card is small
  (`createDevOpsRequestIn` gets one field). No dependency is recorded; whoever merges second resolves the conflicts.
- **Runner release.** The prompt rule reaches DevOps only with the new runner. Until then, the server-side withdrawal and
  the thread message are what stop the loop.
- **Path confirmation.** F2 is an inference. Run the SQL in F2 on production during UAT and note the result on the card.

## UAT

Replay GWP-3/GWP-5 as the card describes:

- Two testers hit the shm error → one Desk question with both cards, no request.
- Answer "It is fixed: re-run" → both cards resume, no request, and no re-ask in the next tester shifts.
- File a DevOps request for a condition that is already fixed → DevOps ends with "Already fixed: ..." and no
  `devops.task` held item appears.
