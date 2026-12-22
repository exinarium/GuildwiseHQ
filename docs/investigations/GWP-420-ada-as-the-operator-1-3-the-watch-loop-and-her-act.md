# GWP-420: Ada as the operator (1/3): the watch loop and her actions within her involvement level

Design report. Date: 2026-12-20, revised 2026-12-22 after GWP-416 and GWP-398 landed (section 11 lists what changed). Base read: working branch at `0646628c6`; assumption review at `b990998f2`. Spec: GW2-07 (`docs/design/v2/GW2-07-INVOLVEMENT-LEVELS.md`, vault copy `projects/gwp/docs/`), sections 2, 3, 4.2, 5, 6 and 7.1. Group `ada-operator`: this card first, then GWP-421 (memory) and GWP-422 (backlog triage). Depends on GWP-416 (involvement core) and GWP-398 (Ada directs DevOps). Both have landed.

## 1. The question

Ada (the CEO agent) should watch the board on a steady cadence without an owner prompt. She should detect stuck cards, environment problems, red CI on the working branch, submodule pins that lag a merge, drafts ready to run and the backlog after a release. She acts on each one only where the owner's involvement level allows it. Every action must be idempotent across passes, and every action goes in a "What I did" section of her report.

## 2. What exists today (read in the code)

| Need | What exists | File |
| --- | --- | --- |
| A steady cadence with no tokens spent | `SignalSweep` runs `sweep(ctx)` every `reporterSeconds` (60 s). It releases held Desk items (`releaseExpired`, and `releaseInvolvementHoldsWithoutCeo` from GWP-416), reconciles `ba_signals` from deterministic detectors, queues the daily review and sweeps topics. A raised or urgent signal wakes Ada through `registerCeoWakes`. | `apps/server/src/ceo/signals.ts`, `detectors.ts`, `wakes.ts` |
| Ada's shifts | `ceoPass` (dispatcher pass) takes pending `ceo_wakes` into one CEO shift, bounded by `maxWakesPerHour`. | `apps/server/src/ceo/pass.ts`, `gate.ts` |
| Acting as Ada, with policy and audit | `runAction(env, rpc, origin)`: idempotency on `ceo_actions.idem_key` (`rpc.key`), validation, `prepare`, paused-project refusal, generic limits (`maxActionsPerHour`, `maxActionsPerSubjectPerDay`, recent undo), `evaluatePolicy` (reserved keys, `HARD_NEVER`, class mode), then execute or recommend, and `CeoActionTaken`. `makeEnv(ctx, ceo, agent, owner, origin)` builds the env with no shift; it sets `env.ceo.policy = ceo.effectivePolicy` and `env.ceo.storedPolicy = ceo.policy` (GWP-416). | `apps/server/src/ceo/engine.ts` |
| The involvement level (GWP-416) | `loadCeo` returns `policy` (the stored policy) and `effectivePolicy` (`applyInvolvement(policy)`). Pure helpers in `packages/shared/src/ceo/involvement.ts`: `involvementOf(p).level`, `effectiveSwitch(p, kind) → 'ada' \| 'owner'`, `involvementRoute(p, deskKind, subkind, facts) → 'owner' \| 'ada' \| 'report'`, `involvementReservedKey(p, deskKind, subkind, facts)`, `SECTION3_SUBKINDS`. Server: `involvementSwitch(db, orgId, kind)` and `involvementLevelOf(db, orgId)` in `ceo/involvement.ts` (both read `ceoActive`, so an inactive CEO gives `owner` or `hands_on`). The routing interceptor (`ceo/routing.ts`) holds section 3 items and items whose switch is "Ada" for 120 min (`INVOLVEMENT_HOLD_MINUTES`). It closes report-only sub-kinds at once and records `InvolvementDecisionTaken` (table `involvement_decisions`). | `packages/shared/src/ceo/involvement*.ts`, `apps/server/src/ceo/involvement.ts`, `routing.ts`, `state.ts` |
| Stuck cards | Detectors exist for `loop` (loop breaker episode, question loop), `blocked` (> `REPORTER.blockedHours` = 4 h), `unclaimed` (> 30 min, unworkable), `rework` (≥ 3 rounds), `finalize_failures`. A refused handoff writes a card thread line (`handoffRefusalEvents`). A spent budget is a `stop_loss` Desk question (`commands/stop-loss.ts`). | `detectors.ts`, `commands/shifts.ts` |
| Stuck-card remedies | CEO actions `release` (`card.release`), `release-backoff` (`card.release_backoff`), `reassign`, `raise-model`, `message`, `answer`, `send-to-tester`. | `actions.ts`, `actions2.ts`, `actions6.ts` |
| Environment problems | One Desk question per problem (`environment_problem`, `subject_key` = `env:<workstation>:<target>:<signature>`). Answering "Let DevOps fix it" (`ENV_OPTION_DEVOPS`) files one DevOps request for the problem and parks the cards (`environmentQuestionAnswered`). GWP-416 and GWP-398 lifted Ada's refusal when `effectiveSwitch(policy, 'environment_problem') === 'ada'` (`answer` prepare in `ceo/actions.ts`), and Ada's answer files the request as hers: `origin: 'ceo'`, `requestedBy` = Ada (`env-questions.ts`, `by.agent`). `isAdaRequest` in `commands/devops-ada.ts` recognises it. | `commands/env-questions.ts`, `commands/devops-ada.ts`, `ceo/actions.ts` |
| **CI red on the working branch** | CI runs only on deploy commits of the working branch (`ci-gate.ts`, `trigger 'auto'`). A held deploy that fails CI opens a **CI streak** per (project, environment) (`ci_streaks`, `ensureCiStreak`) and a `ci_blocked` Desk item (`refreshCiBlockNotice`). `createCiFixCard` already files **one fix card per streak** ("a second press returns the same card", `liveFixCards`, table `ci_fix_cards`). Later failures in the same streak are posted as comments on that card (`settleManualChecks`, `fixCardComments`). The card names the failing repositories, commits and jobs (`holdFailureFacts`, `ciFixCardDraft`). Today only an owner or manager can create it (`ciActorOrThrow`, route `POST .../ci/fix-card`). | `apps/server/src/delivery/ci-gate.ts`, `ci-streak.ts`, `ci-manual.ts`, `ci-runs.ts` |
| Submodule pins | `requestSubmodulePin(ctx, {projectId, deployRepo, sourceRepoId, envs, trigger})` asks a holder of D to move D's pin of X to `latestMerge(X)`. A failure raises a `submodule_pin` Desk notice (`subject_key` `submodule_pin:<project>:<deployRepo>`). It is called from `deliveryPass` (`delivery/triggers.ts:212`). | `apps/server/src/delivery/submodule-pin.ts` |
| Drafts | CEO action `specify` (`card.specify`, decide by default): a draft with no missing fields is specified (`specifyCardIn`, `CardSpecified`). With missing fields, the BA completes them. | `ceo/actions2.ts` |
| The report | `postCeoReport` posts the `ceo_report` Desk item, with `data.ceo.actions` from `ceo_actions`, the digest and the mail. `renderCeoReportFallback` writes it when Ada cannot ("## Needs you", "## Decisions the CEO took in the last 24 hours", ...). The web shows it in `CeoReportBlock`. | `ceo/report.ts`, `mail/ceo.ts`, `apps/web/src/components/ceo/DeskCeo.tsx` |

**Planner's open point: where CI red on the working branch is detected.** It is the open CI streak. A streak is per environment and is fed by deploys of the working branch, which is the only place CI runs today. This card needs no new CI integration.

## 3. Options compared

### 3.1 Who does the watching: server rules or a model wake per pass

| Option | For | Against |
| --- | --- | --- |
| A. A CEO wake every N minutes ("look at the board"), and Ada decides everything in a shift | Full judgment | It costs tokens every pass. It competes with `maxWakesPerHour`. It cannot be deterministic or idempotent across passes (a model can file twice). It is hard to test. It adds a scheduled wake kind, which comes close to a second scheduler. |
| **B. Chosen: a deterministic operator step inside the existing signal sweep.** Mechanical remedies run as Ada through `runAction`. Judgment cases become a targeted wake. | No tokens for routine work. It is idempotent by key. It is testable with the existing fake runner and clock. Policy, reserved keys, limits, audit and undo all still apply, because it acts through `runAction`. It reuses the sweep, so there is no new timer. | The remedies are rules, not judgment. That is mitigated: anything that needs judgment wakes Ada with the facts. |

The sweep already says "nothing here spends tokens and no agent polls". The operator step keeps that promise. Ada's judgment is used only where it is needed (section 5.4).

### 3.2 Where the "act or not" decision sits

- (a) Spread through each action's `prepare`: the level rules would end up in 6 places.
- **(b) Chosen:** one pure function `operatorGate()` in `packages/shared/src/ceo/operator.ts`. It is unit-tested per condition × level × switch × reserved. `runAction`'s own `evaluatePolicy` stays as the second, independent check.

### 3.3 Idempotency store

- (a) `ba_signals` alone. It has one row per fingerprint, but it is resolved when the condition clears, so a flapping signal re-raises and could act again.
- (b) `ceo_actions.idem_key` alone. It only holds decided or recommended calls, not "left for the owner" or "wake sent", and it has no notion of an open episode.
- **(c) Chosen:** a small `ceo_operator_log` table with one open row per key. The key also feeds `runAction` as `rpc.key = operator:<key>`, so a second insert is impossible at two layers. A 6-hour cool-down after a key closes stops a flapping signal.

### 3.4 CI fix card

- (a) A new card-creation path for the loop. It duplicates `createCiFixCard` and loses the streak bookkeeping.
- **(b) Chosen:** split `createCiFixCard` into `createCiFixCardIn(ctx, tx, actor, projectId, env, split)` with the actor as a parameter. The route keeps calling it with the user. A new CEO action `ci-fix-card` calls it with Ada. The existing "one card per streak" rule is the dedupe.

### 3.5 Environment problem to DevOps

- (a) The CEO `devops` action with the problem text. The `devops` action now refuses while the problem's question is open and tells Ada to answer it with `env-devops` (GWP-398). Answering with anything else also withdraws the requests for the same problem.
- **(b) Chosen:** Ada answers the held `environment_problem` question with `ENV_OPTION_DEVOPS` through the existing `answer` action. That is the one path that files one request per problem and parks the cards. Since GWP-398 it already files the request as Ada's own (`origin: 'ceo'`, `requestedBy` = Ada), so card C's "results and questions come back to Ada first" applies. No change to `env-questions.ts` is needed.

## 4. Decisions on points the card or design leaves open

1. **"Stuck" thresholds** (card and design are silent; planner point 3). Reuse the existing constants, with no new knobs: blocked > `REPORTER.blockedHours` (4 h). Claimed with no shift activity > `OPERATOR.claimIdleHours` = 2 h. Refused handoff: 2 refusals on the same card with no accepted outcome since. Budget spent: an open `stop_loss` item older than 30 min. Constants go in `packages/shared/src/ceo/operator.ts`.
2. **"Distinct failure" for CI** = one CI streak (project, environment). This is the existing "never two fix cards" model. Later failing commits in the same streak go on the same card as comments (existing). The card's wording "one card per distinct failure" is satisfied by the streak. The builder notes this on the card.
3. **"Held" draft.** A draft is held when any of these is true: it has a dependency that has not merged; a person created it (the owner's or a member's own draft is theirs to start); it has an open Desk item; its project is paused; or it was edited in the last 30 minutes (someone is still writing it). "Fully specified" = `cardMissing(tx, card)` is empty. Ada never starts a draft that would need the BA: the loop only specifies a complete draft.
4. **Report sections** (planner points 1 and 2). GW2-07 4.2 has "Needs you", "Decided for you" and "Handled by the team" (GWP-419). The card adds "What I did". Order: **Needs you → What I did → Decided for you → Handled by the team.** "What I did" is the full list of the operator loop's actions and leftovers for the period, as the card's acceptance criterion requires. An entry that is also an involvement decision (`InvolvementDecisionTaken`, recorded by GWP-416 in `involvement_decisions`) also appears in "Decided for you", which has Correct this. "Handled by the team" skips subjects that have an operator-log entry in the period, so a CI streak or pin Ada acted on is not listed twice: `operatorSubjectsOfPeriod(orgId, since)` is exported here for that filter. **GWP-419 had not merged at the review (it was in test).** Whichever card lands second puts the sections in this order and applies the filter (section 11, A6).
5. **"The owner's chosen check-ins."** The daily report is the vehicle. A scheduled check-in brief (`scheduled_brief` wake) gets the same "What I did" lines in its brief text, through the same renderer, so Ada can include them.
6. **Hands-on.** Per GW2-07 7.1, Hands-on is exactly today's behaviour. The loop takes **no new action** at Hands-on. It only records what it saw ("report") so the report still lists it. Changing the level changes this on the next pass.

## 5. Design

### 5.1 Shared: `packages/shared/src/ceo/operator.ts` (new)

```ts
import type { InvolvementKind, InvolvementLevel, SwitchValue } from './involvement-schema.ts';
import type { OwnerReservedKey } from './policy.ts';

export const OPERATOR_KINDS = ['stuck', 'environment', 'ci_red', 'pin_lag', 'draft_ready', 'release_backlog'] as const;
export type OperatorKind = (typeof OPERATOR_KINDS)[number];

export const OPERATOR = {
  intervalMinutes: 5,      // one operator step per organization every 5 minutes (the sweep runs every 60 s)
  maxActsPerPass: 5,       // per organization
  maxWakesPerPass: 3,
  cooldownHours: 6,        // a key closed less than 6 h ago does not act again (flap guard)
  claimIdleHours: 2,
  stopLossWaitMinutes: 30,
  handoffRefusals: 2,
  draftQuietMinutes: 30,
} as const;

export type OperatorVerdict =
  | { do: 'act' }                                  // Ada acts herself, through runAction
  | { do: 'wake'; reason: string }                 // judgment needed: wake Ada with the facts
  | { do: 'desk'; why: string }                    // the owner's: leave it on (or raise it to) the owner's Desk
  | { do: 'report'; why: string };                 // no action at this level; listed in the report only

export interface OperatorGateInput {
  kind: OperatorKind;
  level: InvolvementLevel;                         // involvementOf(ceo.policy).level (stored policy; absent block = hands_on)
  switchOf: (k: InvolvementKind) => SwitchValue;   // (k) => effectiveSwitch(ceo.policy, k)  (GWP-416, stored policy)
  reservedKey?: OwnerReservedKey | null;           // involvementReservedKey(ceo.policy, deskKind, subkind, facts) for an item, or the remedy's key
  reservedDelegated: boolean;                      // ceo.effectivePolicy.delegated.includes(reservedKey)
  hardNever: boolean;                              // the remedy touches a HARD_NEVER class
  classMode: 'decide' | 'recommend' | 'never';     // ceo.effectivePolicy.classes[cls].mode
  needsJudgment: boolean;                          // the remedy is a choice (stuck by loop, unclaimed ...)
  switchKind?: InvolvementKind;                    // the GW2-07 switch that governs it (env: environment_problem, stop-loss: budget_extension)
}

export function operatorGate(i: OperatorGateInput): OperatorVerdict { /* rules below, in this order */ }
```

Revised in the review: `switchOf` replaces the earlier `route` input. GWP-416's `involvementRoute` takes a **Desk** kind and sub-kind (and returns `'report'` too), not an `InvolvementKind`. The per-kind switch is `effectiveSwitch`. Pass the **stored** policy (`ceo.policy` from `loadCeo`, or `env.ceo.storedPolicy` inside an action) to `involvementOf`, `effectiveSwitch`, `involvementRoute` and `involvementReservedKey`. Read class modes and `delegated` from the **effective** policy (`ceo.effectivePolicy`). This is the split GWP-416's own actions use (`actions10.ts`). No wrapper or extra `applyInvolvement` call is needed.

Rules, in this order (the order is part of the spec; unit-test each):

1. `hardNever` → `desk` ("always yours"). The loop never calls the action.
2. `reservedKey && !reservedDelegated` → `desk` ("reserved for you"). The reserved list is never bypassed.
3. `kind === 'release_backlog'` → `report` ("backlog triage comes in GWP-422").
4. `level === 'hands_on'` → `report` ("Hands-on: as today"). The existing owner Desk item or wake path is untouched.
5. `switchKind && switchOf(switchKind) === 'owner'` → `desk` (the switch is "Ask me").
6. Section 3 kinds (`ci_red`, `pin_lag`) with `classMode !== 'decide'` → `report` ("your setting for <class> keeps this from me"). **Never `desk`**: GW2-07 section 3 says these are never asked at Hands-off and Check-ins.
7. Other kinds with `classMode === 'never'` → `report`. With `'recommend'` → `act` anyway: `runAction` turns it into its normal recommendation. This is today's meaning of recommend, and it is not a new owner question kind.
8. `needsJudgment` → `wake`.
9. Otherwise → `act`.

The function takes the level, the switches and the modes as inputs, so it stays pure.

Policy classes (`packages/shared/src/ceo/policy.ts`): add two classes to `ACTION_CLASSES`, `CLASS_LABEL` and `DEFAULT_CEO_POLICY`, both `decide` by default (`withNewClasses` in `ceo/state.ts` fills them in for existing organizations):
- `ci.fix_card`: "File a fix card for red CI on the working branch"
- `delivery.pin_bump`: "Move a submodule pin to the latest merge"

In `applyInvolvement` (`packages/shared/src/ceo/involvement.ts`), add the section 3 routing next to the other `setClass` lines: when `inv.level !== 'hands_on'`, `setClass(e, 'ci.fix_card', 'decide')` and `setClass(e, 'delivery.pin_bump', 'decide')`. `setClass` already keeps an explicit `never`. At Hands-on the stored mode stays, and the gate does not call these actions anyway (rule 4).

Report types (`packages/shared/src/api/desk.ts`, in the `ceoReport` DTO): add an optional `operator: OperatorReportEntry[]`:

```ts
{ key: string; kind: OperatorKind; at: string; saw: string; did: string;
  outcome: 'acted' | 'woke_ada' | 'left_for_owner' | 'reported' | 'failed';
  link?: { kind: 'card' | 'devops' | 'desk' | 'ci' ; id: string; label: string };
  why?: string;        // the reason (for acted) or why it was left for the owner
  actionId?: string }  // ceo_actions row, when acted through runAction
```

Words for the report: `renderOperatorSection(entries)` in the same file. It is pure and shared by the server report, the fallback, the mail and the check-in brief.

### 5.2 Server: data model (new migration `30xx_ceo_operator_log.sql`; at the review the highest was `3061`, so use `3062` or the next free number after merging main)

```sql
CREATE TABLE IF NOT EXISTS ceo_operator_log (
  id           uuid PRIMARY KEY,
  org_id       uuid NOT NULL,
  project_id   uuid,
  key          text NOT NULL,            -- e.g. 'ci:<project>:<env>:<streak>'
  kind         text NOT NULL,            -- OperatorKind
  status       text NOT NULL CHECK (status IN ('open','closed')),
  verdict      text NOT NULL,            -- act | wake | desk | report
  outcome      text NOT NULL,            -- acted | woke_ada | left_for_owner | reported | failed
  saw          text NOT NULL,
  did          text NOT NULL,
  why          text,
  subject_kind text, subject_id text,    -- card / devops / desk / ci streak
  ceo_action_id uuid,                    -- the runAction audit row, when acted
  level        text NOT NULL,            -- the level it was decided at (the report chip)
  first_seen_at timestamptz NOT NULL,
  last_seen_at  timestamptz NOT NULL,
  closed_at     timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS ceo_operator_log_open ON ceo_operator_log (org_id, key) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS ceo_operator_log_period ON ceo_operator_log (org_id, first_seen_at DESC);
```

A plain table, written in the operator step's transaction, like `ceo_wakes` and `ceo_flags`. It is not projected from events: the facts it holds are already in `CeoActionTaken`, `CiFixCardsCreated`, the DevOps request stream and the wake rows. If the team prefers an event, add `CeoOperatorNoted` with the same payload and project it. That is optional, not required.

The verdict can change while a row is open. For example, the owner moves a switch to "Ada decides" while the row says `left_for_owner`. Then the row is updated in place, and the action runs once on the next pass. "Once per open key" holds, because the act branch also writes `outcome = 'acted'`, and an `acted` row never acts again.

### 5.3 Server: the operator step (`apps/server/src/ceo/operator.ts`, new)

Hook: `sweep(ctx)` in `ceo/signals.ts` calls `await operatorStep(ctx, now).catch(log)` after `reconcileSignals` and before `queueCeoReviews`. **No new timer.** It runs after the hold releases, so an item released to the owner because Ada is unavailable is not acted on in the same sweep.

```ts
export async function operatorStep(ctx: Ctx, now: Date): Promise<OperatorRun> {
  for (const orgId of await activeCeoOrgs(ctx.pool)) {           // same query as queueCeoReviews: enabled, not paused, agent set
    if (!(await dueFlag(ctx.pool, orgId, 'operator_pass_at', OPERATOR.intervalMinutes, now))) continue;
    const ceo = await ceoActive(ctx.pool, orgId);                 // read fresh every pass: a level change applies next pass (AC7)
    if (!ceo) continue;
    const level = involvementOf(ceo.policy).level;                // GWP-416; stored policy, absent block = hands_on
    const found = await detectOperatorConditions(ctx, orgId, now); // 5.4
    let acts = 0, wakes = 0;
    for (const f of rank(found)) {                                 // oldest first; ci_red and environment before drafts
      const open = await openRow(ctx.pool, orgId, f.key);
      if (open?.outcome === 'acted' || open?.outcome === 'woke_ada') { await touch(open, now); continue; } // idempotent
      if (!open && (await closedWithin(ctx.pool, orgId, f.key, OPERATOR.cooldownHours, now))) continue;  // flap guard
      const v = operatorGate(gateInput(f, ceo, level));            // switchOf = (k) => effectiveSwitch(ceo.policy, k); modes from ceo.effectivePolicy
      if (v.do === 'act' && acts >= OPERATOR.maxActsPerPass) continue;                  // next pass
      if (v.do === 'wake' && wakes >= OPERATOR.maxWakesPerPass) continue;
      const r = await carryOut(ctx, ceo, f, v, now);               // 5.5; writes/updates the row in one tx
      if (r.outcome === 'acted') acts++; if (r.outcome === 'woke_ada') wakes++;
    }
    await closeCleared(ctx.pool, orgId, found.map((f) => f.key), now); // open rows whose condition is gone → closed
  }
}
```

- `dueFlag` uses `ceo_flags` (`flag = 'operator_pass_at'`) with an upsert, so two server processes cannot both run a pass for the same org (`UPDATE ... WHERE at < now - interval RETURNING`).
- A CEO that is paused, disabled, has no agent, or is not active: no pass. Items stay on the owner's Desk as today (GW2-07 2, "if Ada is paused"), and GWP-416's `releaseInvolvementHoldsWithoutCeo` releases the holds.
- `runAction` keeps its own limits (`maxActionsPerHour`, `maxActionsPerSubjectPerDay`). A limit that is hit gives a `refused` result, and the row records `outcome = 'failed'` with the limit text, which is listed in the report. It is retried on a later pass only after the cool-down.

### 5.4 Detection (`detectOperatorConditions`)

Each detector returns `{ key, kind, projectId, saw, subject, remedy, needsJudgment, reservedKey?, switchKind?, cls }`. Reuse the existing queries. Do not duplicate them. The open `ba_signals` rows (`blocked`, `loop`, `unclaimed`) are read from the table, not recomputed. For a condition that is a Desk item, take `reservedKey` from `involvementReservedKey(ceo.policy, item.kind, item.subkind, facts)`, so a section 3 merge item is not counted as `finalize_merge` below Hands-on, as in GWP-416.

| Kind | Source | Key | Remedy (act) | Judgment / switch |
| --- | --- | --- | --- | --- |
| `stuck`: claimed, idle | `cards.claim_id` set, no shift started or ended for the card in `claimIdleHours`, no running shift | `stuck:<card>:idle:<claim_id>` | `release` (back to the queue): "resumed" | no |
| `stuck`: blocked on a question routed to Ada or the manager | open `ba_signals` kind `blocked`, whose `card_blockers` item is not the owner's (routed to manager, or held for Ada: `desk_items.held_for` set) | `stuck:<card>:blocked:<blocked_since>` | wake `operator_stuck` (urgent) with the item: Ada answers it with `answer` | judgment |
| `stuck`: blocked on an owner item (reserved, or above the level) | the same, with the blocker reserved or owner-routed | same | none: `desk` (the item is already on the Desk; **no second item**) | `reservedKey` from `involvementReservedKey` |
| `stuck`: loop or refused handoff | open `ba_signals` kind `loop`, or ≥ `handoffRefusals` refusal lines since the last accepted outcome | `stuck:<card>:loop:<episode>` / `stuck:<card>:handoff:<n>` | wake `operator_stuck` with the cause. Ada picks `raise-model`, `reassign`, `message` or `send-to-tester` | judgment |
| `stuck`: budget spent | open `stop_loss` Desk item older than `stopLossWaitMinutes` | `stuck:<card>:stop_loss:<item>` | wake `operator_stuck`: Ada arbitrates with `answer` (GWP-416 cap `INVOLVEMENT_STOP_LOSS_ARBITRATIONS` = 6, enforced in `answer`) | `switchKind: 'budget_extension'` |
| `stuck`: unclaimed | open `ba_signals` kind `unclaimed` | `stuck:<card>:unclaimed:<queued_at>` | wake (staffing: hire, scale or reassign) | judgment |
| `environment` | open `environment_problem` Desk items (held for Ada by GWP-416, or on the Desk) | `env:<subject_key>` | `answer` with `ENV_OPTION_DEVOPS` (5.5). Card C's mechanism takes it from there | `switchKind: 'environment_problem'` |
| `ci_red` | open `ci_streaks` (`closed_at IS NULL`) of active projects | `ci:<project>:<env>:<streak>` | new action `ci-fix-card` (`ci.fix_card`) | section 3 |
| `pin_lag` | open `submodule_pin` Desk notice (failed or unsupported bump) **or** a recipe environment whose deploy repo D's newest pinned X commit (`commit_submodule_pins` of D's newest deployed commit) ≠ `latestMerge(X)` for longer than `MERGE_DEBOUNCE_MS` + 10 min, and no `repo.bump_submodule` command pending for (D, X) | `pin:<project>:<D>:<X>:<mergeCommit>` | new action `pin-bump` → `requestSubmodulePin` | section 3 |
| `draft_ready` | `cards.status='draft'`, not held (section 4.3), `cardMissing` empty | `draft:<card>` | `specify` | no |
| `release_backlog` | a `ReleaseCommitted` (or the release-published event the builder confirms) since the last pass, with open backlog items in the project | `backlog:<project>:<release>` | none: `report` "the backlog needs triage" until GWP-422 | no |

Note on `pin_lag`. If the second source (comparing pins with `latestMerge`) turns out to cost a probe, keep only the first source (the open notice) and the pending-command check. The notice is the case the owner sees today. Do not add a probe to the sweep.

### 5.5 Carrying out (`carryOut`)

All acts go through one helper:

```ts
async function actAsAda(ctx: Ctx, ceo: CeoState, f: Found, action: CeoActionName, params: Record<string, unknown>) {
  const agent = await one(ctx.pool, 'SELECT id, name FROM agents WHERE id=$1', [ceo.agentId]);
  const owner = await ownerPrincipal(ctx, ceo.orgId);
  const origin: CallOrigin = { kind: 'wake', scopeId: `operator:${ceo.orgId}`, untrusted: false };
  const env = makeEnv(ctx, ceo, agent, owner, origin);         // sets env.ceo.policy = effective, env.ceo.storedPolicy = stored
  return runAction(env, { op: 'act', action, params, reason: f.reason, confidence: 0.9, evidence: f.evidence,
                          key: `operator:${f.key}`, dryRun: false }, origin);
}
```

- `untrusted: false`: the condition comes from the server's own records, not from text an agent wrote. Text from agents (question bodies) is passed only as wake detail. Wakes about agent questions stay `untrusted: true`, as today.
- `reason` is a fixed, plain sentence per kind ("CI on staging has failed since 14:02 (commit a1b2c3d, job test). One fix card per failing streak."). GWP-421 stores it as the decision's "why".
- Result mapping: `executed` → `acted`. `recommended` → `left_for_owner` (why: the verdict reason). `refused` → `failed` (why: the message). `duplicate` → keep the existing row.

New CEO actions (`apps/server/src/ceo/actions11.ts` — `actions10.ts` already holds GWP-416's `approve-step` and `approve-devops` — registered in `registry.ts`; add their names to `CEO_ACTIONS` in `packages/shared/src/ceo/ipc.ts`):

1. `ci-fix-card` `{ project, env }`, class `ci.fix_card`. `prepare`: the open streak, or refuse "CI is not failing". `execute`: `createCiFixCardIn(ctx, tx, {actor: ceoBy(env)}, ...)` with `split: 'one'`, then resolve the `ci_blocked` item as acknowledged with the note "Fix card <ref> filed by Ada", when it is held for Ada (`held_for` set) or the level is not Hands-on (section 3: not on the Desk). Result: `{ cards, streakId, runs: [{runId, repo, commit}] }`. The fix card's text already names the failing run and commit (`ciFixCardDraft`). Add the run id line if it is missing. No inverse (creating a card is undone by cancelling it; leave it to the owner). Change in `ci-manual.ts`: extract `createCiFixCardIn` with an actor type `{ kind: 'user', user } | { kind: 'agent', agentId }`. `createCardIn` needs a `user`: pass `ownerPrincipal` with `acting.actor = agentActor(ada)` (the existing `CardActing` parameter), and `CiFixCardsCreated.by` becomes optional, with `byAgentId` (check `ci_fix_cards.created_by` in the projection, `projections/delivery.ts`, and write the owner id or make the column nullable).
2. `pin-bump` `{ project, deployRepo, sourceRepo }`, class `delivery.pin_bump`. `prepare`: the env names of the recipe whose `repo` is D and that list an `after_merge` trigger. Refuse when nothing merged in X. `execute`: `requestSubmodulePin(ctx, {projectId, deployRepo, sourceRepoId, envs, trigger: 'after_merge'})`. On `'sent'`, resolve the open `submodule_pin` notice with "Ada asked <workstation> to move the pin". On `'unsupported'`, the row is `failed` with the notice's reason (the runner is too old, or post-as). That one is a machine problem: hand it to DevOps through card C (`devops` action) only when the reason is the runner version. Otherwise report it.
3. Existing actions reused: `release`, `specify`, `answer`.

Environment problems (`answer` with `ENV_OPTION_DEVOPS`): the `answer` action resolves the Desk item, and `environmentQuestionAnswered` files the request. **No change needed (revised):** GWP-398 already passes `by.agent` from the `answer` action, and `environmentQuestionAnswered` then files the request with `origin: 'ceo'` and `requestedBy` = Ada, which `isAdaRequest` (`commands/devops-ada.ts`) recognises. The `answer` prepare allows it only when `effectiveSwitch(policy, 'environment_problem') === 'ada'`. This matches gate rule 5.

Wakes (`do: 'wake'`): `enqueueWake(db, orgId, { reason: 'operator_stuck', urgency: 'urgent' for blocked or stop_loss, else 'normal', subjectKind: 'card', subjectId: cardId, subjectLabel, detail: { cause, saw, deskItemId?, signalId? }, dedupe: { key: 'operator:' + f.key, state: cause } }, now)`. Add `operator_stuck` to the CEO wake prompt text (shared prompt for the CEO brief) with one instruction per cause: "blocked: answer the question or escalate it; loop or refused handoff: raise the model, reassign, or send it back with a note; stop_loss: arbitrate within your cap; unclaimed: staff it". The row records `woke_ada`. The action Ada then takes is in `ceo_actions`, and the report joins it by subject (5.6).

Desk (`do: 'desk'`): no new Desk item when one exists (the blocker, the `environment_problem` item, the stop-loss item). **The loop never raises a new owner question kind.** When the subject has no owner item yet, the loop raises nothing either. It records `left_for_owner` with the why, and the report says it. The single exception the card asks for: "a reserved item … becomes a desk item for the owner". That holds through the existing item, which GWP-416's routing interceptor sends to the owner (`involvementRoute` → `'owner'` for always-yours keys and for switches set to "Ask me").

### 5.6 Report: "What I did"

`apps/server/src/ceo/report.ts`:

```ts
export async function operatorEntriesOfPeriod(db: Queryable, orgId: string, since: Date): Promise<OperatorReportEntry[]>
// rows of ceo_operator_log with first_seen_at > since OR (status='open' AND last_seen_at > since),
// joined to ceo_actions (when acted) and, for woke_ada rows, to Ada's ceo_actions on the same subject since first_seen_at
// ("Ada then: Raised the model of PAW-12 to ..."). Card refs and request ids resolved for links.
export async function operatorSubjectsOfPeriod(db: Queryable, orgId: string, since: Date): Promise<Set<string>> // for the "Handled by the team" filter
```

- `postCeoReport`: compute the entries for the last 24 h. Insert `renderOperatorSection(entries)` into `body` right after Ada's own text and before the topics and backlog lines. Add `data.ceo.operator = entries`. Add it to the mail text (`sendReportMail` gets the same section). Because the server adds it, Ada cannot leave it out, and the fallback report has it too.
- `renderCeoReportFallback`: the same section right after "## Needs you". If GWP-419 has merged, it goes before "Decided for you". If not, it goes before the existing "## Decisions the CEO took in the last 24 hours" (revised, A6).
- `queueCeoReviews`: an org with operator entries in the last 24 h counts as "something to say" (today only `ceo_actions` and the digest do).
- The daily-review CEO brief (`ceo/brief.ts`): list the entries as context and tell Ada that the server adds the section, so she should not repeat it.
- The scheduled check-in brief: the same rendered lines as context.

Section text (plain words, GW2-07 tone):

```
## What I did
- Saw: CI on Staging has failed since 14:02 (commit a1b2c3d, job "test"). Did: filed PAW-61 "Fix the failing CI on Staging". Why: one fix card per failing streak.
- Saw: PAW-44 had been claimed for 2 hours with no activity. Did: put it back in the queue.
- Saw: the test database on sams-pc ran out of shared memory (asked by PAW-40). Did: sent it to DevOps (request 3f2a91c0).
- Left for you: PAW-38 waits on your approval to merge (high-risk change). Why: your switch "Changes to sensitive code" is set to Ask me.
- Saw: release 1.4 went out and 12 backlog items are open. The backlog needs triage.
```

Empty state: "Nothing needed me since the last report." The section is always present, so the owner learns where to look (as GW2-07 4.2 does for "Decided for you").

Web (`apps/web/src/components/ceo/DeskCeo.tsx` `CeoReportBody`): one block "What I did (n)" above the existing "The last 24 hours" list (and above "Decided for you" once GWP-419 has merged). Each entry: `saw`, `did`, a link (card page, DevOps request, Desk item, CI page via `ciResultLink`) and `why`. Left-for-owner entries get the chip "Left for you". `apps/web/src/lib/desk.ts` maps `data.ceo.operator`. No new page.

### 5.7 Files

- `packages/shared/src/ceo/operator.ts` (new), `src/ceo/policy.ts` (2 classes), `src/ceo/involvement.ts` (2 `setClass` lines in `applyInvolvement`), `src/ceo/ipc.ts` (2 action names), `src/api/desk.ts` (DTO), the CEO wake prompt text (reason `operator_stuck`), and `src/index.ts` / `src/ceo/index.ts` exports.
- `apps/server/migrations/30xx_ceo_operator_log.sql` (new, next free number; `3062` at the review).
- `apps/server/src/ceo/operator.ts` (new), `ceo/actions11.ts` (new), `ceo/registry.ts`, `ceo/signals.ts` (one call), `ceo/report.ts`, `ceo/pass.ts` (`queueCeoReviews` "something to say"), `ceo/brief.ts` (context lines).
- `apps/server/src/delivery/ci-manual.ts` (extract `createCiFixCardIn`), `src/delivery/submodule-pin.ts` (no change expected; the pending-command check can live in `operator.ts`). `src/commands/env-questions.ts`: **no change** (GWP-398 already did it).
- `apps/web/src/components/ceo/DeskCeo.tsx`, `src/lib/desk.ts`.
- `apps/server/src/mail/ceo.ts`: unchanged if it renders the report text as given. Otherwise add the section.

Size: about 600 to 800 changed lines plus tests, across shared, server and web. Already marked large.

## 6. Acceptance criteria mapped

| AC | Design | Test |
| --- | --- | --- |
| Check-ins: a card stuck past the threshold is acted on (nudged, resumed or escalated) with no owner Desk question, and it appears in the report | 5.4 `stuck` rows: `release` for an idle claim (resumed), an `operator_stuck` wake for blocked, loop or stop-loss cases (escalated to Ada). Gate rules 4 to 9. No Desk item is ever created by the loop (5.5). Report 5.6. | IT-1 |
| Red CI on the working branch: exactly one fix card naming the run and commit; a second pass files none | `ci_red` per open streak. `ci-fix-card` reuses the "one card per streak" rule. The `ceo_operator_log` open key plus `runAction` idem key `operator:ci:...` give two layers. | U-dedupe, IT-2 |
| A lagging pin: pin bump through `requestSubmodulePin`, no owner question at Hands-off or Check-ins | `pin_lag` → `pin-bump` → `requestSubmodulePin`. Gate rule 6 never yields `desk` for section 3 kinds. The `submodule_pin` notice is held for Ada by GWP-416 and resolved by her action. | IT-3 |
| An environment problem goes to DevOps directly (card C) and is in the report | `environment` → `answer` with `ENV_OPTION_DEVOPS` → `createDevOpsRequestIn` marked as Ada's (origin `ceo`, already landed with GWP-398), so card C routes the result and questions to her. | IT-4 |
| A complete, unheld draft is started; a held or underspecified one is not | `draft_ready` with the "held" rules (4.3) and `cardMissing`, then `specify`. | U-draft, IT-5 |
| A reserved item, or one above the level, becomes a desk item and is never acted on | Gate rules 1, 2 and 5 → `desk`. The existing owner item stays. The loop never calls the action. The report lists it as "Left for you". | U-gate, IT-6 |
| A level change changes the next pass, with no restart | `ceoActive` (→ `loadCeo`) and `involvementOf(ceo.policy)` are read fresh in every `operatorStep`. An open `left_for_owner` row is re-evaluated each pass (5.2). | IT-7 |
| The report has "What I did" with every action, its link and its reason | 5.6. Server-built, so it is in the fallback and the mail too. | IT-8, W-1 |

## 7. Tests

Unit (shared, per file):
- **U-gate** `operator-gate.test.ts`: the table of kind × level × (switch ada/owner) × reserved (delegated/not) × hardNever × classMode against the expected verdict. It must cover: Hands-on is always `report` except hard-never or reserved (`desk`); `ci_red` and `pin_lag` are never `desk` at Hands-off or Check-ins; `environment` with switch `environment_problem` = owner → `desk`; `release_backlog` is always `report`.
- **U-overlay** (extend GWP-416's `involvement` tests): `applyInvolvement` sets `ci.fix_card` and `delivery.pin_bump` to `decide` at Hands-off and Check-ins, keeps an explicit `never`, and leaves them as stored at Hands-on.
- **U-dedupe** (server unit or integration): keys are stable across passes for the same streak, pin target and card episode. A different streak or merge commit gives a new key.
- **U-draft**: the held rules (dependency not merged, made by a person, open Desk item, paused project, edited in the last 30 minutes) and `cardMissing` non-empty → not ready.
- **U-section**: `renderOperatorSection` for each outcome, and the empty state.

Server integration (`apps/server/test/ceo-operator.test.ts`, with `helpers/ceo.ts`, `helpers/delivery.ts`, `fake-runner.ts` and the test clock):
- Seed an org with Ada active at **Check-ins** (`involvementPreset('check_ins')` in the stored policy). Seed:
  - a card claimed and idle for 3 h;
  - an open CI streak with a failed run (held deploy, `ci_blocked` item);
  - an open `submodule_pin` notice with a newer merge in X and a runner that is new enough;
  - an `environment_problem` item (held for Ada);
  - a complete draft made by the BA, plus a draft made by a person and an incomplete draft;
  - a card blocked on a reserved item the level does not delegate (for example `vault_conflict` or `working_branch`; `finalize_failed` and `requirement_gap` are handed to Ada at Check-ins by GWP-416).
- **IT-1..6:** run `sweep` twice, moving the clock past `intervalMinutes`. Assert:
  - exactly one `release` action;
  - exactly one fix card (`ci_fix_cards` count 1), naming the run and commit;
  - one `repo.bump_submodule` command;
  - one DevOps request with `origin='ceo'` and `problem_key` set;
  - one `CardSpecified`, and the two other drafts untouched;
  - the reserved item untouched and still open, with no new Desk item of any kind for the owner;
  - every operator row: one per key, no duplicates on the second pass.
- **IT-7:** switch the level to **Hands-on** between passes (owner policy update). Seed a new CI streak. Assert no fix card and an operator row `reported`. Switch to **Hands-off**. Assert the fix card on the next pass.
- **IT-8:** `postFallbackReview` and `postCeoReport` contain "## What I did" listing all of the above, with refs and reasons, and `data.ceo.operator` has the entries.
- **Rate limit:** seed 8 ready drafts. Assert 5 specified in pass 1 and 3 in pass 2.
- **Flap guard:** close a streak, then reopen it with the same streak id within 6 h. Assert no second action.

Web: **W-1** `desk-ceo.test.tsx`: the report shows "What I did (n)" with links and the "Left for you" chip.

Regression, run per file: `ceo-signals-sweep`, `ceo-report-front-door`, `ceo-actions*`, `ceo-wakes*`, the involvement and routing tests from GWP-416, the CI manual and fix-card tests (search `ci-manual`/`ci-fix`), `env-questions`, `submodule-pin*`, `delivery-triggers*`.

E2E (tester): a Check-ins owner sees the actions in Ada's report on the Desk and no Desk question for CI or pins. Browser E2E has been waived in this environment before (ledger). Say so if it cannot run. No existing spec changes, so no `aom e2e-change`.

## 8. Risks

1. **The loop acts while the owner is mid-thought** (for example, starting a draft). Mitigation: people's drafts are held, a 30-minute quiet period applies, and every act is undoable where an inverse exists (`specify` has no cancel-draft inverse; the report links the card and the owner can move it back). This is the conservative choice.
2. **Double action with Ada's own wake.** Ada may also be woken by the same signal (`BaSignalRaised` wakes) or by an item GWP-416 holds for her. `runAction`'s recent-action guard (`RECENT_ACTION_MS`), the Desk item's `FOR UPDATE` status check in `answer`, and `enqueueWake`'s per-subject dedupe stop a second action after the loop acts on a subject. The loop's own wakes use `dedupe.key = operator:<key>`.
3. **Flapping signals flood the board.** There is one open row per key, a 6-hour cool-down, 5 acts and 3 wakes per pass, and `runAction` hourly limits. A limit hit is reported, not retried every minute.
4. **Section 3 conflicts with an owner-set class.** If the owner set `ci.fix_card` to Never, rule 6 reports instead of asking. It never creates a Desk recommendation for CI or pins at Hands-off or Check-ins.
5. **Stored and effective policy mixed up.** GWP-416 keeps both. The level, switches, routes and reserved keys read the stored policy. Class modes and `delegated` read the effective policy. Getting this wrong makes Hands-on look like Hands-off or the reverse. U-gate and IT-7 cover it.
6. **Same files as GWP-419** (`report.ts`, `DeskCeo.tsx`) **and GWP-421** (`ceo/*`). Merge main first. Keep the report change to one inserted section and one `data` field.
7. **Pin lag by comparison** may need a commit probe. Do not probe in the sweep. Fall back to the notice-based source (5.4 note).

## 9. Out of scope

Memory of decisions (GWP-421: it reads `ceo_operator_log` through `sourceRef = operator key`), backlog triage (GWP-422), new owner Desk kinds, the stop-loss cap itself (GWP-416), and Ada answering workstation holds (GW2-07 follow-up 5).

## 10. Assumptions about the dependencies (as written on 2026-12-20)

| # | Assumption | Dependency | If wrong |
| --- | --- | --- | --- |
| A1 | GWP-416 gives a pure way to read the effective level and per-kind route: `CeoPolicy.involvement` (absent = `hands_on`) and `involvementRoute(policy, kind) → 'ada' \| 'owner'` for the kinds `environment_problem`, `budget_extension` and the others in GW2-07 section 2. `loadCeo` returns the overlaid (effective) policy. | GWP-416 | Wrap whatever it exports in `effectiveLevel` and `gateInput` in `ceo/operator.ts`. If only the raw policy is returned, call `applyInvolvement` there. |
| A2 | GWP-416 holds section 3 Desk items (`ci_blocked`, `submodule_pin`, `environment_problem` at switch 4 = Ada) for Ada (`desk_items.held_for`) at Hands-off and Check-ins, releases them to the owner after 120 min or when the CEO is unavailable, and never holds a reserved item. | GWP-416 | The loop still works: it resolves the open item after acting. |
| A3 | GWP-416's overlay can carry two new classes (`ci.fix_card`, `delivery.pin_bump`) in its section 3 mapping (`decide` at Hands-off and Check-ins). | GWP-416 | Leave them at their `decide` default. The gate already blocks them at Hands-on (rule 4). |
| A4 | GWP-416 lifts the environment answer guard for Ada when switch 4 = Ada, so the `answer` action with `ENV_OPTION_DEVOPS` is allowed. | GWP-416 / GWP-398 | Lift it in `actions.ts` behind the same switch, for the operator path only. |
| A5 | GWP-398 identifies "Ada's own DevOps request" by `origin = 'ceo'` and `requested_by` = the org's CEO agent, and routes results and questions to her. A request filed through `environmentQuestionAnswered` with those values is treated the same. | GWP-398 | Use GWP-398's entry point instead, and keep one request per problem key. |
| A6 | GWP-416 records `InvolvementDecisionTaken` for decisions taken because of the level. GWP-419 renders "Decided for you" and "Handled by the team" in `report.ts`. | GWP-416 / GWP-419 | "What I did" stands alone. The GWP-419 builder adds the `operatorSubjectsOfPeriod` filter when it lands. |

## 11. Assumption review (2026-12-22, working branch `b990998f2`, after GWP-416 and GWP-398 merged)

| # | Result | What the landed code shows | Change to the design |
| --- | --- | --- | --- |
| A1 | **Revised** | `CeoPolicy.involvement` exists and is absent = Hands-on (`involvementOf`). But `involvementRoute(p, deskKind, subkind, facts)` is keyed by **Desk** kind and sub-kind and returns `'owner' \| 'ada' \| 'report'`. The per-`InvolvementKind` switch is `effectiveSwitch(p, kind)`. `loadCeo` returns **both** `policy` (stored) and `effectivePolicy` (`applyInvolvement`), and `makeEnv` swaps them into `env.ceo.policy` (effective) and `env.ceo.storedPolicy`. Server helpers `involvementSwitch` and `involvementLevelOf` exist. | Gate input `route` becomes `switchOf = (k) => effectiveSwitch(ceo.policy, k)`. Level = `involvementOf(ceo.policy).level`. Class modes and `delegated` come from `ceo.effectivePolicy`. Reserved key of an item = `involvementReservedKey(ceo.policy, ...)`. No `effectiveLevel` wrapper and no extra `applyInvolvement` call (5.1, 5.3, 5.4, risk 5). |
| A2 | Holds | `ceo/routing.ts` holds items whose `involvementRoute` is `'ada'` (section 3 sub-kinds including `ci_blocked` and `submodule_pin` below Hands-on, and `environment_problem` by its switch) for `INVOLVEMENT_HOLD_MINUTES` = 120. `releaseInvolvementHoldsWithoutCeo` in the sweep releases them when Ada is not active or reachable. Always-yours reserved keys, never-Ada Desk levels and kept sub-kinds go to the owner. Reserved keys the level delegates (for example `finalize_merge` via "finish without") may be held, which matches gate rule 2 (reserved **and not delegated** → desk). | None. Note in IT-6: use a reserved item the level does not delegate. |
| A3 | Holds | `applyInvolvement` uses `setClass` per class and can carry two more lines. `withNewClasses` fills new default classes for existing organizations. | Make the two `setClass` lines explicit in `applyInvolvement` (5.1) and test them (U-overlay). |
| A4 | Holds | `answer` prepare in `ceo/actions.ts` refuses an `environment_problem` item only when `effectiveSwitch(env.ceo.policy, 'environment_problem') === 'owner'`. | None. |
| A5 | Holds | The `answer` action passes `agent: { id, name }` to `environmentQuestionAnswered`, which files the request with `origin: 'ceo'` and `requestedBy` = Ada. `isAdaRequest` in `commands/devops-ada.ts` recognises it. | The planned change to `commands/env-questions.ts` is dropped: it has already landed (3.5, 5.5, 5.7). |
| A6 | **Revised** | GWP-416 records `InvolvementDecisionTaken` (routing interceptor, engine, finalize) into `involvement_decisions`. GWP-419 ("Decided for you", "Handled by the team") had **not** merged; it was in test. `report.ts` has "## Needs you" and "## Decisions the CEO took in the last 24 hours". | The order stays Needs you → What I did → Decided for you → Handled by the team. Whichever of GWP-419 and this card lands second puts the sections in that order and applies `operatorSubjectsOfPeriod` to "Handled by the team". If this card lands first, "What I did" goes after "Needs you" and before the existing decisions section (4.4, 5.6). |

Other corrections from the landed code (not assumptions): `apps/server/src/ceo/actions10.ts` already exists (GWP-416's `approve-step` and `approve-devops`), so the new actions go in `actions11.ts`. The highest migration at the review was `3061`, so the new table takes the next free number. The names `ci-fix-card`, `pin-bump`, `ci.fix_card`, `delivery.pin_bump`, `operator_stuck` and `ceo_operator_log` are still free.
