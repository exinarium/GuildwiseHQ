# GWP-398: Ada directs DevOps directly (design)

Date: 2026-12-20, revised 2026-12-21 after GWP-416 (involvement core) landed (base c1fc4cbf7). This builds GW2-07 follow-up 3 ("Ada directs DevOps"). Section 9 checks each assumption about GWP-416 against the landed code. The revision changes sections 2, 5.3 (items 0, 5, 6 and 7), 6, 7 (T6b, T8, T9) and 9. The rest is unchanged.

## 1. The question

Ada (the CEO agent) must be able to ask DevOps for work, follow it, answer its questions and close it with its result. On Hands-off the owner does nothing. The card also asks to fix the 2026-12-18 defect "`aom devops-done` refused in don't-ask mode".

## 2. What exists today (read in the code)

| Requirement | Today | Gap |
| --- | --- | --- |
| 1 Direct route | `aom ceo devops` (runner `ceoDevops`, `aom-cli.ts`) calls the CEO action `devops` (`apps/server/src/ceo/actions.ts`). It calls `createDevOpsRequestIn` with `origin: 'ceo'`, `requestedBy: {kind:'agent', id: Ada}` and `cardId`, then triggers the dispatcher. No owner or manager step. | **Revised (A4 did not hold).** GWP-416 lifted the environment-problem refusal only in the CEO `answer` action (`actions.ts:147`). The `devops` action still refuses through `environmentProblemGate` (`actions.ts:957`) at every level. And Ada's `answer` with the option "Let DevOps fix it" (`env-devops`) files no request: the CEO `answer` action never calls `environmentQuestionAnswered` (only the owner's Desk answer does, `commands/desk.ts:294`). At Hands-off the card's environment question is held for Ada (switch 4), but whatever she answers, nothing reaches DevOps. Section 5.3 item 0 fixes this. |
| 2 Card context | `buildDevopsShiftStart` (`apps/server/src/runner-gateway/brief.ts`) builds `devops.card` with `devopsCardBrief` for every request with a `card_id`, whatever the origin. | The card's branch and worktree are not in it for anyone (`cards.branch_name` and `cards.worktree_path` exist). |
| 3 Results and questions to Ada | `DevOpsRequestCompleted` wakes Ada only when a CEO task lists the request in `watch` (`wakes.ts`). `DevOpsRequestCancelled` never wakes her. `aom ceo devops --wait` ends only on `done` or `failed`. A DevOps question (`devopsQuestionEvents`, `commands/devops-routing.ts:95`) is a `QuestionRaised` **with no subkind**, so the GWP-416 routing interceptor gives it `'owner'`. It goes through `nextRoute` when there is a card, else to the manager Desk. | Wake Ada on every end of her own request, report the commands and the reason, and hold questions on her requests for her. |
| 4 Outside-the-box gate | (a) Server: **GWP-416 already routes every `approval:devops` item** (any requester) that is addressed to the owner, not destructive and not a switch item to Ada when switch 7 is `ada`. It is held off the owner's Desk (`ceo/routing.ts`), wakes her (`wakes.ts:209`), and she decides it with `approve-devops` (`ceo/actions10.ts`), which records `InvolvementDecisionTaken`. (b) Runner, local: `holdOutside` and `gateDevopsShift` hold the run for a local yes unless the computer's `devopsRequests` is `auto`. | (a) Only the audit lines are missing: the request thread does not say that Ada decided because of the level, and there is nothing on the card thread. (b) Stays as it is (GW2-07 8.1, risk 3). |
| 5 devops-done refused in don't-ask mode | See section 3. | Fix the cause. |
| 6 Audit | The request thread holds the request, the handoff (summary and commands), approvals and answers. `involvement_decisions` records Ada's approve-devops. Nothing goes on the card thread. | Add the thread lines. |

## 3. The 2026-12-18 refusal: findings

(Unchanged. Ada confirmed on the card: fix it in this card with the file-form close, T1 first, no permission widened, and the scan guard keeps every `*-file` value inside the scratch folder.)

- "Don't-ask mode" is the agent runtime's permission mode (`permissions.defaultMode: 'dontAsk'`). It is set for every headless shift at every involvement level (`apps/runner/src/adapters/claude-policy.ts`). It is not the Hands-off level. The DevOps guard hook never produces that wording.
- DevOps box shifts use the builder settings (`buildDevopsBoxSettings`) with `blockReadsOutsideWorkingDirectories: true`. The runtime then asks about a shell line that names a path outside the working directories or one it cannot resolve (`$VAR`, `~`, `$( )`, backticks). In `dontAsk` an ask becomes a denial. `forRunnerBox` already drops the setting in the inner box for this reason.
- DevOps is taught the inline close `aom devops-done --summary "..." --command "..."` (`packages/shared/src/prompt/commands.ts`). A DevOps summary and its commands are full of absolute paths, `$HOME`, `~` and backticks, so the close is denied and the request ends without a report.
- `--summary-file` already works through `textFlag`. `devops-done` has no `--commands-file` (`readCommands` exists for `aom ceo order done`, `aom-cli.ts:1619`). The read-only scan guard allows only `summary|message|note` for `devops-done`.

**Conclusion.** The fix is a close form whose `aom` line names only files in the shift's scratch folder. The builder must reproduce the refusal first (T1). If T1 shows another cause, stop and ask on the card.

## 4. Options compared

- **Results to Ada:** a direct wake for her own requests (chosen) over auto-created watch tasks.
- **Approvals on Ada's requests (revised):** reuse GWP-416's generic hold and `approve-devops` (chosen; it already exists for every requester). An Ada-only branch would duplicate it.
- **Questions on Ada's requests:** hold them for her through the same `held_for` mechanism (chosen). Routing them through `nextRoute` reaches the card's chain and then the owner.
- **Environment problem a card asked about (new):** (a) lift the gate in the `devops` action and leave the held question open: two open threads about one problem, and the blocked cards are never parked. (b) **Chosen:** Ada's `answer` with `env-devops` files the request as hers, through the same `environmentQuestionAnswered` path the owner uses. It parks the blocked cards and links the request to the item. The `devops` action points her there.
- **Card branch and worktree:** add them to `DevopsShift.card` for every requester.
- **devops-done fix:** the file form (chosen). An allow rule or dropping the read block was rejected.

## 5. Design

### 5.1 Shared (`packages/shared`)

1. `src/devops/index.ts` `DevopsShiftSchema`: `card` gains `branch: z.string().max(300).optional()` and `worktreePath: z.string().max(4000).optional()`. New optional `origin: DevOpsRequestOrigin.optional()`.
2. `src/prompt/devops.ts`:
   - Under the card block: "Card branch: X. Card worktree on this computer: Y (read it; never change it: the card's builder owns it)."
   - When `origin === 'ceo'`: "Ada (the CEO) asked for this. Your result and your questions go to her first." The request text stays fenced as untrusted.
   - Every place that teaches the close, and `commands.ts`, teaches the file form: "Write the summary to `<scratch>/devops-summary.md` and one command per line to `<scratch>/devops-commands.txt` with the Write tool, then run `aom devops-done --summary-file ... --commands-file ...`. Never put paths, `$`, `~` or backticks on the `aom` line." Keep "Already fixed:" as the first words of the summary file for an already-fixed close.
3. `src/events/devops.ts` `DevOpsApprovalResolved` gains an optional `involvement: z.object({ level: z.string(), kind: z.string() }).optional()`.
4. If `devops_status` has a shared type, add `commands: string[]`, `outcome` and `reason?`.

### 5.2 Runner (`apps/runner`)

1. `aom-cli.ts` `'devops-done'`: accept `--commands-file <path>` (parsed with the existing `readCommands`, merged after any `--command`, at most 200). The help text shows both forms.
2. `devops/guard.ts` `AOM_SPECS`, read-only scan only: add `summary-file`, `commands-file` and `command` to the `devops-done` value flags. A `*-file` value outside the scratch folder is refused.
3. `health/role-smoke.ts`: the `devops` case uses the file form. Add a `settingsProblem` check for `buildDevopsBoxSettings` (scratch is writable with Write and is a working directory).
4. `ceoDevops --wait`: end on every terminal status (`isDevopsRequestTerminal`, `cancelled` included). Print the summary or reason and the commands. Exit 0 for done, 1 otherwise.
5. No change to `gateDevopsShift`, `holdOutside` or the guard rules.

### 5.3 Server (`apps/server`)

New helper file `src/commands/devops-ada.ts`:

```ts
/** The request is Ada's own: filed by this organization's CEO agent (origin 'ceo'). */
export async function isAdaRequest(db: Queryable, req: Row): Promise<boolean> {
  if (req.origin !== 'ceo' || req.requested_by_kind !== 'agent') return false;
  return !!(await one(db, `SELECT 1 FROM agents WHERE id=$1 AND org_id=$2 AND role_key='ceo'`, [req.requested_by_id, req.org_id]));
}
/** The involvement hold for an item on Ada's request, or undefined when Ada cannot hold it (same test as ceo/routing.ts). */
export async function adaHold(tx: Tx, orgId: string, now: Date, matter: string)
  : Promise<{ deadline: string; involvement: string } | undefined> {
  if (!(await ceoActive(tx, orgId)) || !(await ceoReachable(tx, orgId, now)).ok) return undefined;
  if ((await involvementSwitch(tx, orgId, 'environment_problem')) !== 'ada') return undefined;
  return { deadline: new Date(now.getTime() + INVOLVEMENT_HOLD_MINUTES * 60_000).toISOString(), involvement: matter };
}
/** Thread line on the card of the request, when it has one (requirement 6). */
export function cardThreadNote(card: Row, body: string, data?: Record<string, unknown>): AppendInput { ... } // uses cardMessage
```

Use the landed names: `involvementSwitch(db, orgId, kind)` (`ceo/involvement.ts`) and `INVOLVEMENT_HOLD_MINUTES` (shared). Do not read the policy yourself.

0. **Environment problem handed to Ada (new; A4 did not hold).**
   - CEO `answer` action (`ceo/actions.ts` `execute`): add a branch for `item.subkind === DESK_SUBKIND.environmentProblem`, like the tester-loop branch. In one `withAppendTx`, lock the item, append the answer events, then call `environmentQuestionAnswered(ctx, tx, item, p.option, text, by, blockedCardIds)`. With `env-devops` this files the request. The answer guard at `actions.ts:147` already lets Ada answer only when switch 4 is `ada`.
   - `environmentQuestionAnswered` (`commands/env-questions.ts`): `by` gains an optional `agent?: { id: string; name: string }`. When it is set, the request is filed with `requestedBy: {kind:'agent', id, name}` and `origin: 'ceo'`. The card line reads "Ada sent the environment problem to DevOps; <ref> is parked until the request completes." The owner's path is unchanged.
   - CEO `devops` action (`actions.ts:957`): when switch 4 is `ada` (`effectiveSwitch(env.ceo.policy, 'environment_problem')`):
     - gate `'open'`: refuse with "This environment problem has an open question (<id>): answer it with option env-devops to send it to DevOps; that parks the card and files the request as yours."
     - gate `'answered'`: do not refuse. Add the earlier answer to the request's context and to the card line ("Ada filed it again after the answer: ...").
     When switch 4 is `owner`, the gate is unchanged.
   - Result: at Hands-off the card's environment question is held for Ada, she answers "Let DevOps fix it", and the request is hers. The rest of this section applies to it.
1. **Filing** (`ceo/actions.ts` `devops.execute`): when there is a card, append a card-thread line "Ada asked DevOps (request abcd1234): <text, 200 chars>". Reply: "Request sent to the DevOps engineer. You get its result when it ends." Do the same in the env-devops path of item 0.
2. **Card context** (`runner-gateway/brief.ts`): add `branch: card.branch_name` and `worktreePath: card.worktree_path` in `devopsCardBrief` when set, and `origin: req.origin` in `buildDevopsShiftStart`.
3. **Results to Ada** (`ceo/wakes.ts`): add `DevOpsRequestCancelled` to `interesting`. For `DevOpsRequestCompleted` and `DevOpsRequestCancelled` of an Ada request (`isAdaRequest`), when no open task watches it, enqueue `{ reason: 'devops_result', urgency: status === 'done' ? 'normal' : 'urgent', subjectKind: 'devops', subjectId, subjectLabel: summary, detail: { status, summary, commands, reason, cardRef }, dedupe: { key: 'devops:<id>:result', state: status } }`. Take the commands from the request's `EnvironmentChanged` or the handoff message `data.commands`. A cancel Ada made herself does not wake her (the existing actor and causation checks). A watched request keeps its `task_follow_up` wake, with the same `detail`. Add `devops_result` to the CEO wake prompt text.
4. **`devops_status`** (`ceo/gateway.ts`): add `commands`, and for a cancel the reason and who cancelled.
5. **Questions to Ada (revised mechanism)** (`commands/devops-routing.ts` `devopsQuestionEvents`): when `isAdaRequest(req)` and `adaHold(...)` returns a hold, skip `nextRoute`. Raise the `QuestionRaised` with `routedTo: 'manager'`, `chainLevel: 'desk'` and `triage: hold` (`matter: 'devops_question'`). The interceptor gives a question with no subkind `'owner'`, so it leaves the event as it is. The desk projection sets `held_for` from `triage.involvement`. The `QuestionRaised` wake (routedTo manager) wakes her. The existing 120-minute release (deadline sweep) and `releaseInvolvementHoldsWithoutCeo` hand it to the owner if she does not act. Ada answers with the existing `answer` action. `QuestionAnswered` resumes the request through `resumeDevopsAfterQuestion` (unchanged). Thread lines on the request and the card: "Question held for Ada (your involvement level: <label>)", "Ada answered: ...". In every other case: today's route, unchanged.
6. **Outside-the-box approvals (revised: reuse GWP-416).** Add no routing branch. GWP-416 already holds a non-destructive, non-switch `approval:devops` for Ada when switch 7 is `ada`, and `approve-devops` decides it and records `InvolvementDecisionTaken`. This card adds only the audit:
   - `approve-devops.execute` (`ceo/actions10.ts`) passes `involvement: { level, kind: 'devops_outside' }` to `resolveDevOpsApproval`, which sets it on `DevOpsApprovalResolved`. This is an optional parameter, and other callers are unchanged.
   - `resolveDevOpsApprovalIn` writes a line on the card thread when the request has a card and the resolution has `involvement`: "Approved by Ada: your involvement level is <label> (DevOps work outside the private space: Ada decides). Commands: ...".
   This applies to every request that GWP-416 already hands to Ada, not only Ada's own: it only records what GWP-416 already does. The switch items, destructive work (`approve-devops` turns it into a recommendation) and the runner's local yes stay the owner's, as landed.
7. **Wake for held DevOps approvals:** landed in GWP-416 (`wakes.ts:209` skips only items without `triage.involvement`). No change.
8. **Audit** (requirement 6): request thread and card thread lines for: filed by Ada; question held for Ada / answered by Ada / released to the owner; approval decided by Ada because of the level (with `InvolvementDecisionTaken`, landed); done (summary and commands), failed (reason), cancelled (by whom, reason). The request row records the requester (`requested_by_*`, `origin = 'ceo'`).

### 5.4 Web (`apps/web`, small)

`CardDevOpsRequests.tsx` and the DevOps list: "Asked by Ada" when `origin = 'ceo'`. A resolved approval with `involvement`: "Approved by Ada (involvement level)". No new page.

## 6. Acceptance criteria mapped

| AC | Design |
| --- | --- |
| Hands-off: Ada asks DevOps to fix a card's test environment; DevOps closes with devops-done; Ada gets summary, commands, outcome; terminal done; no owner item, approval or question | 5.3-0 (the held environment question is answered by Ada with env-devops, or a direct `ceo devops` when no question is open), 5.2-1 and 5.1-2 (file-form close), 5.3-3 and 5.3-4 (result wake), 5.3-5 (questions held), 5.3-6 (approvals held, landed). Precondition (GW2-07 8.1): the computer's `devopsRequests` is `auto`, and no switch item is needed. |
| Direct, recorded with Ada as requester | Existing for `ceo devops`. 5.3-0 makes the env-devops answer file the request as Ada's too. |
| Card context same as builder or tester | Existing `devopsCardBrief` plus branch and worktree (5.3-2). |
| Question to Ada first; not on the owner's Desk at Hands-off unless escalated | 5.3-5. |
| devops-done works in don't-ask mode; other modes unchanged | Section 3, 5.2-1 to 5.2-3, 5.1-2. |
| Outside-the-box: no owner approval on Hands-off and Check-ins; asks on a stricter level | Landed in GWP-416 (switch 7). 5.3-6 adds the trail. Hands-on: owner item, as today. |
| Failed or cancelled report back to Ada with reason; nothing orphaned | 5.3-3, 5.2-4, 5.3-4. Held items are released after 120 minutes or when Ada is unavailable (landed). |
| Skipped approvals and Ada requests visible on request and card thread | 5.3-0, 5.3-1, 5.3-5, 5.3-6, 5.3-8, 5.4. |
| Existing flows keep working | New branches are guarded by `isAdaRequest` plus the switch, by the CEO actor (item 0), or only add audit lines (item 6). Inline `devops-done` is unchanged. |

## 7. Tests

Unit (run per file):
- T1 (runner, first): reproduce. Build `buildDevopsBoxSettings` and check the taught close line against `closeLineIsDontAskSafe` (no `$`, backtick or `~`, and no absolute path outside scratch). It fails on today's inline form and passes on the file form. Add a gated real-runtime probe if available.
- T2 (runner): `devops-done --summary-file --commands-file` sends summary and commands. Inline still works. Both forms together merge the commands. A missing file is a usage error.
- T3 (runner): role-smoke devops case with files; the box `settingsProblem` check passes.
- T4 (runner): `ceoDevops --wait` ends on `cancelled` with exit 1 and prints the reason and commands.
- T5 (runner guard): `--summary-file <scratch>/x` passes; `--summary-file ~/.ssh/x` is refused.
- T6 (server): an Ada request with a card: requester Ada, `origin 'ceo'`, dispatched, card-thread line, and `devops.card` equal to a builder request's for the same card (branch and worktree included).
- T6b (server, new): switch 4 = ada. A card's environment question is held for Ada. Her `answer` with `env-devops` files a request with `origin 'ceo'` and Ada as requester, parks the blocked card (`TestEnvironmentParked`) and links the item. `ceo devops` for the same problem while the question is open is refused with the pointer. After a non-DevOps answer it is filed. Switch 4 = owner: the `devops` gate and the owner's Desk answer are unchanged.
- T7 (server wakes): done, failed and cancelled of an Ada request each enqueue one `devops_result` wake with status, summary, commands and reason. A watched request gives only `task_follow_up`. A builder request gives none. Ada's own cancel gives none.
- T8 (server routing): a question on an Ada request with switch 4 = ada and a reachable CEO has `held_for` set and is not on the owner's Desk. Ada's answer resumes the request. The deadline sweep releases it to the owner. A paused CEO, Hands-on, or a builder request: routed as today.
- T9 (server approval, revised): at Hands-off an `approve-devops` on a held approval re-queues the request, `DevOpsApprovalResolved.involvement` is set, and the card thread has the line. The owner's own approval has no `involvement` and no line.
- T10 (shared): schema additions parse old payloads. The prompt shows the card branch and worktree, the Ada line and the file-form close.

Regression (per file): runner `devops.test`, `devops-ceiling-steps`, `quiet-approvals*`, `devops-recheck-held`, `aom-ceo.test`, `role-smoke`. Server `devops`, `devops-cancel`, `devops-park`, `devops-queue`, `env-questions`, `ceo-actions`, `ceo-wakes`, and the GWP-416 involvement tests (routing, `approve-devops`). Web `card-devops-*`, `desk-devops-*`.

E2E (tester): the Hands-off flow end to end (zero owner Desk items and approvals) and the stricter-level variant. The existing specs are unchanged.

## 8. Risks

1. **Root cause not reproduced.** T1 comes first. If it shows another cause, stop and ask on the card.
2. **Ada approving and answering for her own request.** This is bounded by the landed limits: destructive work, switch items and the local yes stay the owner's, and every decision is recorded.
3. **Loops.** The `--again` repeat detection, her limits and the per-status wake dedupe bound them.
4. **Item 0 changes the CEO `answer` action for environment problems.** Before, it closed the question without any effect. Ada can answer only when switch 4 is `ada` (landed guard), so Hands-on is unchanged.
5. **GWP-420 and GWP-421 touch `apps/server/src/ceo`.** Merge main first and keep the wake change local to the two event cases.

## 9. Assumptions about GWP-416: checked against the landed code (2026-12-21)

| # | Assumption | Result |
| --- | --- | --- |
| A1 | A switch helper that gives `ada`/`owner` for `environment_problem` and `devops_outside`, with Hands-on giving `owner` | **Holds.** It is `involvementSwitch(db, orgId, kind)` in `apps/server/src/ceo/involvement.ts`, which returns `owner` when the CEO is paused or missing. `involvementRoute` is the shared, policy-level one. Use `involvementSwitch`. |
| A2 | `desk_items.held_for` plus the interceptor; a held item is off the owner's Desk, wakes Ada, and is released after 120 minutes or when the CEO is unavailable | **Holds** (`ceo/routing.ts`, `signals.ts` `releaseInvolvementHoldsWithoutCeo`, `INVOLVEMENT_HOLD_MINUTES`). The interceptor keys on the subkind, so a DevOps question (no subkind) is not held. 5.3-5 sets the hold on the event itself. |
| A3 | CEO action `approve-devops` through `resolveDevOpsApproval`, refusing destructive and switch items, recording `InvolvementDecisionTaken` | **Holds** (`ceo/actions10.ts`; the engine records the decision). A destructive item becomes a recommendation, not a refusal: the owner still decides. It covers every requester, so 5.3-6 drops its Ada-only branch and adds only the trail. |
| A4 | GWP-416 lifts `environmentProblemGate` in the CEO `devops` action when switch 4 is `ada` | **Does not hold.** The lift is only in the `answer` action's guard, and that action does not file the request for `env-devops`. See 5.3-0. |
| A5 | `InvolvementDecisionTaken` and `involvement_decisions` | **Holds** (fields `section`, `matter`, `basis`, `level`, `what`, `why`, `subject`). |
| A6 | Held `approval:devops` items wake Ada (`wakes.ts:209`) | **Holds**: the early return now applies only to items without `triage.involvement`. |

## 10. Question raised (answered)

Ada answered on the card: fix the refusal in this card with the file-form close, T1 first, inline unchanged, no permission widened, and the scan guard keeps `*-file` values inside scratch.

## 11. Files

- `packages/shared/src/devops/index.ts`, `src/prompt/devops.ts`, `src/prompt/commands.ts`, `src/events/devops.ts`
- `apps/runner/src/aom/aom-cli.ts`, `src/devops/guard.ts`, `src/health/role-smoke.ts`
- `apps/server/src/commands/devops-ada.ts` (new), `src/commands/devops-routing.ts`, `src/commands/devops.ts` (approval-resolved trail), `src/commands/env-questions.ts`, `src/ceo/actions.ts` (answer env branch, devops gate, filing line), `src/ceo/actions10.ts` (involvement on approve-devops), `src/ceo/wakes.ts`, `src/ceo/gateway.ts`, `src/runner-gateway/brief.ts`, and the CEO wake prompt text
- `apps/web/src/components/devops/CardDevOpsRequests.tsx` (labels)

About 400 changed lines plus tests, across shared, runner, server and web: large.
