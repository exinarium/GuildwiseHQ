# GWP-937: Answer the setup's questions on the setup page itself

Base branch: `release/guildwise2.0`. Depends on GWP-935 (the test copy waits for the environment), which has landed. It is in the group `bootstrap-setup` with GWP-933 and GWP-936. Those cards change the same files, so take their wording and structure when they land first.

**Revised 2027-01-02 after GWP-935 landed.** Section 6 lists each assumption and what the landed code showed. Changes from the approved design:
- The test copy's R7 skip goes where GWP-935 fails the step today, not only in `pass.ts`.
- A refused environment approval is caught (today the test copy starts anyway).
- The environment line's `later` rule and wording follow the moved `env.ensure`.
- The row keeps GWP-935's "Answer on the Desk" block as the fallback.
- The migration number is 3088.

Nothing else changed. The owner's approval of the layout stands.

## 1. The question

Someone who presses **Start the project** should never have to leave `/new/<jobId>` to answer a question the setup is waiting for. Each question shows in its step row, or in one list at the start. It is the **same Desk item**, answered through the **same route and rights**. The setup carries on by itself after a yes. Attention (push, Home count, badge) is quiet while the page is open. A Not now says what will not work, and the setup goes on where it can. The security rules do not change.

## 2. Findings (what the code does today)

### 2.1 The questions a setup can wait on

| Question | Desk item | Who answers, and how | Answer route |
|---|---|---|---|
| Tool install, routine (on the trusted list) | `kind='tool'`, subkind `on_list`/`off_list`, `data.{workstationId, workstationName, requestId, toolId, toolLabel, toolVersion, needsPasskey}`. Made by `applyToolRequest` (`apps/server/src/commands/tools.ts`), one per tool, project and computer (`subject_key`). The size is left out when it is unknown (GWP-935) | Project owner (`canAnswerItem`) | `POST /api/desk/:id/resolve` calls `resolveDeskItem`, which calls `closeItem`, which for `kind==='tool'` calls `toolItemEffectsIn(relay:true)`. That queues `tool.install`/`tool.decline`, and the environment check runs again after a yes. Since GWP-935 a no also calls `testCopyToolDeclinedIn` (fails a waiting test copy with `env_tool_declined`) |
| Tool install that needs the passkey (not on the trusted list) | The same `tool` item. The runner also holds a `tool.approve` hold, and `syncWorkstationHolds` does **not** make a second item. The hold is attached to the tool item for the computer's owner only (`toolHoldDtosByRequest`, `maySeeComputerHolds`) | The computer's owner only: the approve command on the computer, or a passkey the runner checks | `HeldApproveControls` calls `usePasskeyHeldApproval`, which relays `approval.passkey`. A web Approve without a passkey is refused with `needs_passkey`. Not now goes through `/resolve` (rejected) |
| **Approval to prepare the environment** (the UAT "second approval") | `subkind='workstation_hold'`, hold kind `env.ensure` ("preparing an environment"), possibly grouped (`kind='group'`). `addressee_user_id` = the computer's owner, and the hold row has `project_id` from the command payload | Only on the computer or with the passkey (`env.ensure` and `group` are in `PASSKEY_APPROVABLE_KINDS`). The server never approves a hold. Only a refusal is relayed | Approve: `HeldApproveControls` (passkey relay) or the local command. Refuse: `useDenyHeldItem` calls `relayHeldDeny` (`approval.deny`). The item closes when the runner's next `approvals.held` report no longer lists it (`close_reason` `denied_from_desk` or `gone`) |
| First-time questions not finished on the computer | `subkind='workstation_local_step'` (notice) and `setupPendingOn()` | Only on the computer | None from the web (notice only) |

Nothing else in the eight steps waits on a person. `project`, `crew` and `handover` are server steps. `repository`, `starter` and `commit` are runner steps that may hit a hold (group or setup pending) or `computer_offline`. So the generic rule is: **every open item of the families above that belongs to this job's project and computer is a question of the job's current step.** That covers all eight steps.

### 2.2 How a job waits and resumes (as landed with GWP-935)

- **Tools step**: answers `held:true` with `waitingOnDesk: n`. That gives `BootstrapStepNeedsYou`, then `bootstrap_steps.waiting_on_desk`, then `needsYou:{kind:'desk',count}`. The row shows "Waiting for your answer on the Desk (n)" with **Open Desk**. `settle` (`bootstrap/pass.ts`) resumes by itself once no tool item is open. A decline fails with `tools_declined`, otherwise `BootstrapStepRetried`. `toolHoldPass` is the backstop. Both run in the dispatcher pass.
- **Test copy step**:
  - When it starts, `advanceOnce` queues its own `env.ensure` (reason `bootstrap_testcopy`) and records `BootstrapStepStarted{envCheckId}`. The step is `running` with `env_check_id` set and no `env_id`. The DTO note is `checkingTools(computer)`.
  - `applyEnvEnsureResult` calls `bootstrapEnvChecked` with the answer:
    - `ready` starts the copy (`startTestCopyIn`).
    - `needs_access` with an open tool item records `BootstrapStepNeedsYou{deskItemId, toolId, toolVersion}` (`bootstrap_steps.waiting_for`). The DTO shows `needsYou:{kind:'desk', count, deskItemId, text: waitingForYes(...)}`, and the row shows it with **Answer on the Desk** (`bootstrap-waiting-testcopy`, `bootstrap-desk-item-testcopy`).
    - `needs_access` with a recent declined tool fails with `env_tool_declined`.
    - Anything else fails with `env_not_ready`.
  - A yes on the tool item queues a new check, and `envCheckRepointEvents` makes the step wait for that newer check (`BootstrapStepEnvCheck`).
  - A no fails the step with `env_tool_declined` **at answer time** in three places:
    - `testCopyToolDeclinedIn` (`engine.ts`, called from `toolItemEffectsIn`).
    - `bootstrapEnvChecked` (`lastDeclinedTool`).
    - `settle` (`pass.ts`, waiting item closed and not approved).
  - `settle` also re-asks after a yes that never reached the step. It fails with `env_not_ready` after `PREPARE_STALE_MS` (45 min) of `preparing`.
- **Environment after the first version**: `applyBootstrapStepResult` sends the `'bootstrap'` `env.ensure` after the commit step **only when the test copy is skipped**. Otherwise the test copy's own check is the one the runner holds. So the environment question appears **when the test copy starts (step 6 of 8)**, right after the first version is saved. It still cannot exist earlier: the hold's `commandHash` covers the exact payload, and its plan depends on the starter's files.
- **A refused environment approval is not seen as a refusal (landed gap)**:
  - When the `env.ensure` hold is refused (on the Desk through `relayHeldDeny`, or on the computer), the runner's `refuseHeld` sends `command.result{ok:false, error: HELD_DENIED_REASON}` ('denied on the computer', `packages/shared/src/security/local-steps.ts`).
  - `applyEnvEnsureResult` turns every `ok:false` into `state:'ready'` ("Not checked: ... Update the Guildwise app"), so `bootstrapEnvChecked` **starts the test copy anyway**.
  - R7 needs this to be a Not now. `delivery/publish-wait.ts` already uses this check: `closeReason === 'denied_from_desk' || error === HELD_DENIED_REASON`.

### 2.3 Attention today

- The Home "Needs you" banner uses `counts.open` from `listDesk`. The app badge uses `badgeCountFor` (`push/sender.ts`), which is `DESK_VISIBLE AND deskOpenCountedSql`. Both count only **Waiting on you** items.
- `workstation_hold` is a decision subkind. It is counted, pushed (`onDeskItem`, category `workstation_approvals`, to the addressee) and counted in `counts.workstationHolds` (`openHoldCount`).
- A `tool` item with no card is **For your information**: no push and no count. The suppression must still be generic.

### 2.4 The web

- `SettingUp.tsx` polls `GET /api/bootstrap-jobs/:id` every 2 s. `BootstrapStepList` has a polite live region (`bootstrap-live`).
- The Desk answer UI exists: `ToolDeskItem` (`pages/Desk.tsx`), `HeldApproveControls` and `WorkstationHoldDeskItem`, `LocalCommand`, `useResolveDeskItem`, `useDenyHeldItem`, `usePasskeyHeldApproval`. The "passkey sheet" for these questions is the `ConfirmDialog` in `HeldApproveControls`, not `PasskeyApprove`.
- `getDeskDto(db, userId, id, runners)` (`queries/desk.ts`) builds one Desk item for one viewer with `canAnswer`, `level` and the attached hold.
- GWP-935 added to `BootstrapStepList`:
  - the `needsYou.deskItemId` block with **Answer on the Desk** (`/desk/<id>`);
  - `error.output` (reason and last lines);
  - `error.deskItemId` on a failed test copy.

  `e2e/tests/bootstrap-testcopy-waiting.spec.ts` checks that block with a mocked job DTO (no `questions`).

## 3. Options compared

### A. Where the row gets its question
1. **Chosen: the job DTO carries the real Desk items.** For the viewer, `GET /api/bootstrap-jobs/:id` adds `questions: DeskItemDto[]` built with `getDeskDto`. Each step row lists the ids of its questions. It is one request and one poll, and it updates by itself when someone answers on the Desk.
2. The web reads `useDesk()` and filters. That is a second poll and puts job knowledge on the client. Rejected.
3. Copy the question into bootstrap tables. This breaks "one source of truth". Rejected.

### B. How the row answers
1. **Chosen: reuse the Desk's own controls and mutations** (`/resolve`, `relayHeldDeny`, the passkey relay). Rights, passkey rules and "needs the computer" stay exactly the same. The answer components are lifted out of `Desk.tsx` so both places render the same code.
2. A new bootstrap answer endpoint. Forbidden by the constraints. Rejected. **Approve all is client orchestration over the same per-item routes. There is no batch endpoint.**

### C. The "page open" mark (R6)
1. **Chosen: a server-side mark with a time limit.** It is a table `bootstrap_page_open(job_id, user_id, expires_at)`. A heartbeat `PUT` every 15 s while visible, a `DELETE` on unmount or `pagehide` (fetch `keepalive`), and a 45 s limit. Counts are read against `now`, so they come back at once. Held-back pushes are sent by a pass.
2. In-memory mark. Lost on restart, not shared. Rejected.
3. Client-only badge hiding. Does not stop the push. Rejected.

### D. Ask together and early (R5)
1. **Chosen: a "Before we start" list at the top of the page**, built by the server from the plan: one line per starter tool and one line for "Prepare <project> on <computer>". A line becomes answerable as soon as its real Desk item exists. Approve all answers every answerable line through its own route. The tool lines arrive together in the tools step (step 3, seconds after the start). GWP-935 made starter, catalogue and runner versions agree, so the test copy's environment check should not raise a second tool question. If it does (same `toolId`), the item attaches to the **same line**.
2. Send `env.ensure` (or a "pre-approval") at the start. It changes the security rules. Out of scope.
3. Move the tools step before `repository`. Reorders stored steps for a gain of seconds. Rejected.

**Decision (approved by the owner's assistant on 2027-01-01).** The environment line in "Before we start" is shown from the start as *"Asked on this page when the test copy starts (step 6), right after the first version is saved."* It becomes answerable **in that same line**, with the same words in the Start a test copy row. The approver asked that the line say in plain words when it comes. This wording does that.

## 4. Design

### 4.1 Shared contracts (`packages/shared`)

`packages/shared/src/bootstrap/api.ts`:
```ts
export const SetupQuestionFamilySchema = z.enum(['tool', 'environment', 'computer']);
export const SetupNeedLineSchema = z.object({
  key: z.string(),                          // 'tool:node' | 'environment'
  family: SetupQuestionFamilySchema,
  label: z.string(),                        // "Node.js 22.23.5" | "Prepare Salon bookings"
  why: z.string(),
  computer: z.string(),
  state: z.enum(['later', 'asking', 'question', 'approved', 'refused', 'not_needed']),
  deskItemId: z.uuid().optional(),
  laterText: z.string().optional(),
  refusedText: z.string().optional(),
});
// BootstrapStepDtoSchema +=
  questionIds: z.array(z.uuid()).default([]),   // open Desk items this step waits on (render from job.questions)
  progress: z.string().optional(),              // R4
  without: z.array(z.string()).optional(),      // R7
// BootstrapJobDtoSchema +=
  questions: z.array(DeskItemDtoSchema).optional(), // only on GET /bootstrap-jobs/:id, for this viewer
  upFront: z.object({ lines: z.array(SetupNeedLineSchema) }).optional(),
  ready.missing: z.array(z.string()).optional(),
```
Keep GWP-935's `needsYou.deskItemId`/`needsYou.text` and `error.output`/`error.deskItemId` as they are.

`packages/shared/src/api/desk.ts` `DeskItemDto` += `setupJobId: z.uuid().optional()`. It drives **Back to the setup**.

`packages/shared/src/bootstrap/words.ts` (BOOTSTRAP_WORDS). All new sentences live here. Reuse GWP-935's `toolName(spec, id)` for display names and its `checkingTools`. Take GWP-933's wording where it overlaps.
- `questionTool(label, version, computer)` → `Install ${label} ${version} on ${computer}?`
- `whyTool(starterName, label)` → `The ${starterName} starter needs ${label} to make and run your app.`
- `questionEnvironment(project, computer)` → `Prepare ${project} on ${computer}?`
- `whyEnvironment` → `Installs what the project needs (its dependencies) so the test copy can start.`
- `laterEnvironment` → `Asked on this page when the test copy starts (step 6), right after the first version is saved.`
- `onComputerOnly(computer)` → `Only ${computer} can answer this. On ${computer}, open the Guildwise app, choose Approvals and press Approve. Or run this there:` (then `LocalCommand`)
- `setupPendingOnComputer(computer)` → `Finish the first questions in the Guildwise app on ${computer}. This step goes on by itself afterwards.`
- `progressInstalling(label, computer)` → `Installing ${label} on ${computer}...`. `progressWaitingComputer(computer)` → `Waiting for ${computer} to answer...`. While the test copy's check runs with no question open, the progress line is the existing `checkingTools(computer)`.
- `refusedToolOptional(label)` → `Without ${label} the test copy will not start. Agents ask for it again on the Desk when they need it.`
- `refusedToolRequired(label, starter)` → `Without ${label} the ${starter} starter cannot be made, so the setup stops here. Press Ask again to answer it here later.`
- `refusedEnvironment(computer)` → `Without a prepared environment there is no test copy, and this project's cards wait on ${computer}. You can prepare it later under the project's Development environment.`
- `upFrontTitle` → `Before we start`. `upFrontLead(n, computer)` → `This setup needs ${n} things on ${computer}. Approve them now and it runs to the end by itself.`
- `approveAll(n)` → `Approve all (${n})`. `askAgain` → `Ask again`. `backToSetup` → `Back to the setup`. `readyWithout(list)`.

### 4.2 Server

**New `apps/server/src/bootstrap/questions.ts`** (one module, one rule):
- `SETUP_QUESTION_SQL(jobAlias)`: "desk item `d` is a setup question of job `j`". True for any of:
  - `d.kind='tool' AND d.project_id=j.project_id AND d.data->>'workstationId'=j.workstation_id::text`. This is the same match GWP-935 uses in `bootstrapEnvChecked` and `testCopyDetails`.
  - `d.subkind='workstation_hold' AND EXISTS (hold h WHERE h.desk_item_id=d.id AND h.workstation_id=j.workstation_id AND h.project_id=j.project_id)`
  - `d.subkind='workstation_local_step' AND d.data->>'workstationId'=j.workstation_id::text AND d.created_at >= j.created_at`

  It also requires `j.state='running' AND d.status='open'`. Export it for the Desk, attention and push code.
- `setupQuestionsOf(db, job, viewerId, runners)` returns `DeskItemDto[]` through `getDeskDto`.
- `setupJobOfItems(db, itemIds)` returns `Map<itemId, jobId>` for `setupJobId`.
- `upFrontLines(db, job, spec, steps, items)`: one line per `spec.tools` entry (matched by `data.toolId`, label from `toolName`) and one `environment` line. State rules:
  - `later`: the environment line while the test copy step has no `envCheckId` and no `envId` yet (it has not started its check).
  - `asking`: the tools step has not reached the computer yet.
  - `question`: an open item exists.
  - `approved` / `refused`: the newest item for the line, closed since the job started. For the environment, `refused` also comes from the test copy step skipped with reason `declined`.
  - `not_needed`: the tools step is done and no item was ever raised for the tool. For the environment: the test copy step got an `envId` with no hold raised, or the test copy is not applicable or skipped by the person. In that last case the `'bootstrap'` check runs after commit with nothing waiting on it, and its hold, if any, still shows through the generic rule in the current step's row.

  `refusedText` comes from the 4.1 words. Required vs optional tool: `toolRequiredByStarter(spec)` is true when the `starter` step applies.

**`bootstrap/dto.ts`**: `jobDto(ctx, db, job, { viewerId? })`.
- Every step gets `questionIds` (open questions, attached to `nextStepOf(steps)`), `progress` and `without`.
- The job gets `questions` and `upFront` **only when `viewerId` is given**. `ready.missing` lists the refused needs.
- Progress rules:
  - The current step is `running`, no question is open, and a tool item of this job was approved after `started_at`: `progressInstalling(label)`.
  - The test copy is `checking` (running, `envCheckId`, no `envId`) with no question open: `checkingTools(computer)`. Move it from `note` to `progress`, or keep both the same text. Do not show it twice.
  - An open hold whose computer is online but offers no passkey: `progressWaitingComputer`.
- `needsYou` stays as it is (including GWP-935's `deskItemId`/`text`) for API and E2E readers.

**`routes/bootstrap.ts`**:
- `GET /:id` passes `viewerId` and `ctx.services.runners`.
- New `PUT /api/bootstrap-jobs/:id/page-open` and `DELETE /api/bootstrap-jobs/:id/page-open`, with the same `own()` check. PUT upserts `expires_at = now + SETUP_PAGE_OPEN_TTL_MS` (45 s, `ctx.clock`). DELETE removes the row and triggers the dispatcher. Both return 204.

**Migration `apps/server/migrations/3088_bootstrap_page_open.sql`** (3087 is taken twice; take the next free number at build time):
```sql
CREATE TABLE bootstrap_page_open (
  job_id uuid NOT NULL REFERENCES bootstrap_jobs(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (job_id, user_id));
CREATE TABLE bootstrap_push_quieted (
  desk_item_id uuid NOT NULL, user_id uuid NOT NULL, job_id uuid NOT NULL, quieted_at timestamptz NOT NULL,
  PRIMARY KEY (desk_item_id, user_id));
```
These are ephemeral view marks and not event-sourced, like `push_held`. Add both to the rebuild exclusions if `projections/rebuild.ts` lists tables.

**Attention (`queries/desk-attention.ts`)**:
- `setupPageOpenSql(userParam, nowParam)`: `EXISTS (SELECT 1 FROM bootstrap_page_open po JOIN bootstrap_jobs j ON j.id=po.job_id WHERE po.user_id=${userParam} AND po.expires_at > ${nowParam}::timestamptz AND ${SETUP_QUESTION_SQL('j')})`.
- Use it in:
  - `deskOpenCountedSql` (`AND NOT ...`). This covers the badge and `waitingOnYouByCard`.
  - The `attention_waiting` column of the Desk `SELECT` (`counts.open`, Home banner, chips).
  - `openHoldCount`.

  Only that user and that job's questions are affected.

**Push (`push/notifier.ts` `onDeskItem`)**:
- In the `workstation_hold` branch and the generic decision branch, drop recipients for whom `setupPageOpenSql` holds, and record `(item, user, job)` in `bootstrap_push_quieted`.
- New `setupAttentionPass(ctx)` in the dispatcher pass next to `bootstrapPass`:
  - Delete expired marks.
  - For each quieted row whose mark is gone and whose item is still open and waiting, push it now through an extracted `pushDeskItemTo(ctx, itemId, userIds)`, so words, category and subject match. Then delete the row.
  - Delete rows whose item closed.

  The push URL for a setup question is `/new/<jobId>`. The mark's limit (45 s) plus the pass interval keeps the return within a minute, as the approver asked. A test must show this.

**Resume promptly (R4)**: after a `tool` item or a `workstation_hold` of a setup job closes (in `closeItem` and `syncWorkstationHolds`, when the item matches `SETUP_QUESTION_SQL`), call `ctx.services.dispatcher.trigger()` after commit. For the test copy, GWP-935 already resumes at once after a yes: the new check is queued and repointed, and `applyEnvEnsureResult` calls `advanceBootstrap`. The trigger mainly helps the tools step and hold closes.

**Not now (R7)**:
- **Tools step** (`settle` in `pass.ts`, nothing left open, declined):
  - Optional tool (`!toolRequiredByStarter(spec)`): append `BootstrapStepSkipped{step:'tools', by: job.started_by, reason:'declined', toolIds}` instead of failing.
  - Required tool: fail with `tools_declined` as today. The callout uses `refusedToolRequired`, and the retry button reads **Ask again** (the existing `retryStep` plus `askToolsAgainIn`).
- **Test copy, refused tool**: GWP-935 fails with `env_tool_declined` in three places. Replace all three with one shared helper in `engine.ts`, e.g. `testCopyDeclinedEvents(job, step, facts)`. It appends `BootstrapStepSkipped{step:'testcopy', by: job.started_by, reason:'declined', toolIds}` (the test copy is skippable), so the job goes on to `crew` and `handover` and reaches Ready with `ready.missing`. The three places:
  - `testCopyToolDeclinedIn`;
  - the `lastDeclinedTool` branch of `bootstrapEnvChecked`;
  - the not-approved branch in `settle`.

  Keep the `env_tool_declined` code and its words for events already stored. Update the GWP-935 server tests in `apps/server/test/bootstrap-testcopy-env.test.ts` that expect the failure, so they expect the skip with its reason.
- **Test copy, refused environment approval** (new, see 2.2):
  - In `applyEnvEnsureResult`, compute `refused = !ok && error === HELD_DENIED_REASON`. Also count the case where the command's hold row closed with `close_reason='denied_from_desk'`.
  - Pass it to `bootstrapEnvChecked` (e.g. a `declined` flag next to `report`). For the waiting test copy it appends the same `testCopyDeclinedEvents` (no `toolIds`, family `environment`) instead of starting the copy.
  - Do not change what the project's environment row records for other callers ("Not checked" stays). Only the setup's test copy reacts.
- Event change: `BootstrapStepSkipped` gets `reason: z.enum(['declined']).optional()` and `toolIds: z.array(z.string().max(60)).max(20).optional()`. The projection stores them in `facts`, so the DTO can show `without` and `ready.missing`. A person's own Skip works as before.

**Security unchanged**:
- No new answer route. `canAnswerItem`, `needs_passkey`, `maySeeComputerHolds`, `relayHeldDeny` and the runner's passkey check are reused as they are.
- Treating a refused hold as a Not now only stops the test copy from starting. It approves nothing.
- The page-open mark only quiets attention, scoped by `own()`.

### 4.3 Web

- **Lift the answer controls** out of `pages/Desk.tsx` into `components/desk/SetupAnswerControls.tsx`. Move `ToolDeskItem`'s body there and reuse `HeldApproveControls` plus the Deny button from `WorkstationHoldDeskItem`. The Desk looks exactly as before. Props: `item`, `variant: 'desk' | 'setup'`, `onAnswered`.
- **`components/bootstrap/SetupQuestion.tsx`**, below the step title:
  - An `h3` heading (`tabIndex=-1`) with the question, then the why and the computer.
  - The level line (`levelText`).
  - **Approve** and **Not now**. A passkey line gets **Approve with passkey** (the existing confirm dialog). A computer-only question gets `onComputerOnly` plus `LocalCommand`. If the viewer may not answer (`!canAnswer`), the Desk's read-only sentence.
  - **Not now** expands an inline confirmation (`role="group"`) with `refusedText` and the buttons **Not now** and **Back**.
  - After an answer: the step's `progress` line (`role="status"`).
- **`components/bootstrap/SetupNeedsList.tsx`** ("Before we start"):
  - One line per need with per-line **Approve** and **Not now**, or the `laterEnvironment` text.
  - **Approve all (n)** runs the routine lines one by one through `useResolveDeskItem`, then opens the passkey dialog for each passkey line in turn. A cancel stops there. Computer-only lines are skipped and keep their text. A line refused before is not touched. Approve all never answers a passkey or computer-only line by itself: each passkey is its own step.
  - It hides once every line is settled and the job has moved past `tools`. It shows again for the environment line when that line becomes `question`.
- **`BootstrapStepList.tsx`**:
  - Render `SetupQuestion` for each id in `step.questionIds` (from `job.questions`), and the `progress` line.
  - When a question is rendered inline, do **not** render GWP-935's `bootstrap-waiting-<key>` block for the same step. Keep that block (with `bootstrap-desk-item-<key>`, **Answer on the Desk**) and the generic **Open Desk** line as the fallback when `needsYou.kind==='desk'` and `questionIds` is empty. That happens when the viewer cannot see the item, or with a mocked DTO, so `e2e/tests/bootstrap-testcopy-waiting.spec.ts` stays valid.
  - The same rule applies to `error.deskItemId`. If that item is in `job.questions`, render it inline. Otherwise keep the button.
  - The callout of a required refusal uses **Ask again**. **Try again** stays for real failures.
  - Focus and announcement: when a question id is new compared with the last poll, set the live region to `Question: ${title}` and move focus to its heading. Do not move focus while a dialog or form field has focus. Announce only in that case.
- **`SettingUp.tsx`**: a `useSetupPageOpen(jobId)` hook (`api/queries/bootstrap.ts`).
  - `PUT` on mount and every 15 s while visible and the job is not done.
  - `DELETE` (`keepalive`) on unmount, `pagehide`, hidden, and when the job is done.

  Render `SetupNeedsList`. `SetupReady` shows `ready.missing`.
- **Desk (`pages/Desk.tsx` `DeskItem`)**: when `item.setupJobId` is set, a `ButtonLink` **Back to the setup** to `/new/${setupJobId}` (`data-testid="desk-back-to-setup"`).
- After any answer from the row, invalidate `bootstrapKey(jobId)` and the Desk queries.

### 4.4 Layout (approved)

- **Question block inside a step row**: an indented panel (`rounded-card border border-line bg-surface-2 p-3`) under the step title.
  - Bold question, then the muted why, then "On Pieter's Mac" with the level chip.
  - Buttons: at 1280 px, Approve then Not now on one row. At 375 px, full width and stacked.
  - Passkey: "Approve with passkey".
  - Computer-only: the instruction sentence and the `LocalCommand` box in place of Approve, with Not now still available when the hold can be refused from the web.
- **Progress line**: the running marker (static with reduced motion) plus the text in `text-sm`. It replaces the question block once answered.
- **Before we start**: a card above the steps card, with the title and lead.
  - One row per need: state icon, label and why. Buttons on the right at 1280 px, under the text at 375 px.
  - Footer: **Approve all (n)** (primary, full width at 375 px).
  - Refused lines use the warning tone. `later` lines are muted with the `laterEnvironment` text.
- **Back to the setup**: a secondary `ButtonLink` in the item's action row, full width at 375 px.
- Existing tokens only (`bg-surface-2`, `text-muted`, `border-line`, `bg-warning-soft`).

## 5. Acceptance criteria mapped to the design

| AC | Design | Test |
|---|---|---|
| Row shows the question, why, computer, Approve / Not now without a reload | `questions` and `questionIds`, 2 s poll, `SetupQuestion` | Web unit `setup-question.test.tsx`. Server table test over step keys |
| Same Desk item, one item and one answer event | The row renders `getDeskDto` items and answers through `/resolve`, `relayHeldDeny` and the passkey relay | Server: answer via `/resolve`, job DTO drops the question, exactly one `DeskItemResolved`. Answer on the Desk, DTO updates |
| Same route and rights | No new route | Server: a member who is not the owner gets `canAnswer:false` and 403 on `/resolve`. The owner succeeds |
| Passkey opens on the page. Cancel leaves it open | `HeldApproveControls` dialog in `SetupQuestion` | Web unit. E2E by the tester |
| Computer-only shows what to open, moves on by itself | `onComputerOnly` and `LocalCommand`. Poll plus hold close plus trigger | Web unit. Server: hold closes, DTO drops the question, step re-sent |
| Resumes by itself with progress text | Existing `settle`/`toolHoldPass` and GWP-935's repoint, plus `dispatcher.trigger()`. `progress` in the DTO | Server: approve, then waiting → running → done and the next step starts with no `retryStep`. DTO `progress` is "Installing Node.js on Pieter's Mac..." |
| One list at the start with Approve all, lines refusable, no repeat | `upFront`, `SetupNeedsList`, matching by `toolId` | Server: lines for the starter tools plus the environment (`later` until the test copy starts its check). Approve N-1 and refuse 1: the rest approved, one refused. A later item for the same `toolId` joins the same line. **Environment line: see 3D** |
| No push or Home attention while open, back after, Back to the setup | `bootstrap_page_open`, `setupPageOpenSql`, push filter, `setupAttentionPass`, `setupJobId` | Server: mark open gives no push and unchanged counts. After expiry (+46 s) or DELETE, one push within one pass and counts include the item. Other users and items unaffected. Web unit: link to `/new/<jobId>` |
| Not now explains, continues to Ready where possible | `refusedText`; a declined skip for an optional tool, a refused test-copy tool and a refused environment; `ready.missing` | Server: optional tool refused gives Ready with `missing`. Test copy tool refused gives testcopy skipped `declined` and Ready. **Refused `env.ensure` hold (`HELD_DENIED_REASON`) gives testcopy skipped, not started.** Required tool refused gives failed with Ask again |
| All eight steps | `SETUP_QUESTION_SQL` attaches to the current step | Server table test over `BOOTSTRAP_STEPS` |
| Security unchanged | Reuse only | Server: `/resolve` approve of a `needsPasskey` item gives 409 `needs_passkey`, the same through the row. The hold's approve stays runner-only |
| Accessibility | Live region, focus on the new question, labelled buttons | Web unit. E2E at 375/1280, light/dark, keyboard by the tester |

## 6. Assumptions checked against the landed code (GWP-935, 2027-01-02)

1. **Test copy waits on its own `env.ensure`, links the exact Desk item, and declines with `env_tool_declined` / `env_not_ready`: holds in part. Revised.** The wait (`envCheckId`), the link (`waiting_for.deskItemId`, `needsYou.deskItemId`) and both codes landed as assumed. Two things differ:
   - (a) The decline is applied at answer time in three places (`testCopyToolDeclinedIn`, `bootstrapEnvChecked`, `settle`), not only in `pass.ts`. The R7 skip must replace all three through one helper.
   - (b) A refused `env.ensure` hold reaches the server as `command.result{ok:false, error: HELD_DENIED_REASON}`, and `applyEnvEnsureResult` treats it as ready, so the test copy starts. The design now catches it (4.2, Not now).
2. **Versions agree, the item carries `toolLabel`, no false size: holds.** `tool-versions-agree.test.ts`, `extraToolVersions` in the runner, `ToolNeed.label` for off-list tools, `data.toolLabel` in `applyToolRequest`, and the size left out when unknown.
3. **The bootstrap `env.ensure` may move into the test copy step: it moved. Revised (consequences only).** The test copy sends `bootstrap_testcopy` when it starts (step 6). The `'bootstrap'` check after commit is sent only when the test copy is skipped. The environment line's `later` rule is now "until the test copy starts its check", and the wording names step 6. There is no other UI change.
4. **The waiting state keeps needsYou-like data: holds.** `needsYou:{kind:'desk', count, deskItemId, text}`. The row renders the inline question when the item is in `job.questions`, and keeps GWP-935's block as the fallback.
5. GWP-933 (same group) still owns overlapping words. Its wording wins.

## 7. Risks

- **Focus stealing**: only move focus for a new question id, never inside a dialog or field.
- **Approve all with several passkey lines**: each needs its own passkey (no bypass). The UI says "n more need your passkey".
- **The hold closes later than the answer**: a Deny is relayed. The row shows "Refusal sent to Pieter's Mac..." until the next report. For the environment, the test copy skip arrives with the `command.result`, which can come before the item closes.
- **Changing GWP-935's decline from a failure to a skip**: it changes landed tests. Update them, do not delete them. The `env_tool_declined` code and words stay for stored events.
- **The mark outliving the page**: prevented by the 45 s `expires_at` and the pass.
- **`getDeskDto` per question**: fine for about 10 items on a 2 s poll. Not on the Home list endpoint.
- **Desk refactor**: keep the test ids (`desk-tool`, `desk-tool-hold`, `desk-tool-level`) and run the existing Desk tests.

## 8. Files

- **Server**:
  - `bootstrap/questions.ts` (new), `bootstrap/dto.ts`, `bootstrap/pass.ts`, `bootstrap/engine.ts` (`testCopyDeclinedEvents`, `bootstrapEnvChecked` declined flag, `testCopyToolDeclinedIn`).
  - `commands/workstation-setup.ts` (`applyEnvEnsureResult` refused check), `routes/bootstrap.ts`, `queries/desk.ts`, `queries/desk-attention.ts`.
  - `push/notifier.ts`, `push/sender.ts`, `commands/workstation-holds.ts`, `commands/desk.ts`, `dispatcher/dispatcher.ts`, `projections/bootstrap.ts`.
  - `migrations/3088_bootstrap_page_open.sql`.
  - Tests: `test/bootstrap-testcopy-env.test.ts` (update the decline expectations) plus new tests.
- **Shared**: `bootstrap/api.ts`, `bootstrap/words.ts`, `events/bootstrap.ts`, `api/desk.ts`.
- **Web**:
  - `pages/new-project/SettingUp.tsx`, `components/bootstrap/BootstrapStepList.tsx`, `SetupQuestion.tsx` (new), `SetupNeedsList.tsx` (new).
  - `components/desk/SetupAnswerControls.tsx` (new, lifted), `pages/Desk.tsx`, `components/WorkstationHoldDeskItem.tsx`, `api/queries/bootstrap.ts`.
  - Tests: `test/bootstrap-setup.test.tsx` keeps its GWP-935 cases for the fallback.
- **Help**: `apps/web/src/help/articles/getting-started.md` ("The setup page").
- The runner and desktop app need no change.

**E2E**:
- `e2e/tests/bootstrap.spec.ts` lines 386–396 assert "Waiting for your answer on the Desk (1)" and **Open Desk** in the tools row. The owner now sees the inline question, so the tester updates them (recorded with `aom e2e-change`).
- `e2e/tests/bootstrap-testcopy-waiting.spec.ts` mocks a DTO without `questions`. It keeps passing through the fallback and needs no change.
- The new flows are new specs for the tester: Start → Ready with two questions, a passkey answer, 375/1280, light/dark, keyboard, live region, leaving the page and Back to the setup, and a Not now that reaches Ready.
