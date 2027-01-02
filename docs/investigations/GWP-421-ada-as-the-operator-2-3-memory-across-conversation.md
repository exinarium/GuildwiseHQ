# GWP-421 Ada as the operator (2/3): memory of what she decided and why

Design report. Spec: `docs/design/v2/GW2-07-INVOLVEMENT-LEVELS.md` (section 4.2 "Decided for you": the "Why" comes from the action's stored reason; "Correct this" saves a correction rule; section 8 follow-up 4 "Ada as operator with memory"). Group `ada-operator`: GWP-420 (loop and actions) comes first, GWP-422 (triage) after.

> **Revision (2026-12-22, after GWP-420 landed in 74b223aea).** I checked the assumptions in section 9 against the landed code. Assumptions 2, 3 and 4 hold. Assumption 1 holds only in part. The loop's actions do go through `runAction`, but they set no situation key, and the fix card the loop files is returned in `result.cards[]`. This card therefore adds the situation keys to the GWP-420 actions (4.3a) and reads `cards[]` in `refsOf` (4.2). The policy on the action environment is the *effective* policy, so the level is read from `env.ceo.storedPolicy ?? env.ceo.policy` with the landed `involvementOf` helper. The rest of the design is unchanged.

## 1. The question

Ada (the CEO agent) must remember, across chat conversations and CEO shifts, every operator decision she takes: what she decided, why, about which card or signal, when, and at which involvement level. A new shift or conversation must start with the relevant past decisions. "Why did you do X?" must be answered from the recorded reason. An owner correction must be stored next to the decision and followed next time. The start context must stay within a fixed size. All of it on the existing CEO memory store, with no second memory system.

## 2. Findings (code read on the working branch, 177f59670; rechecked on 74b223aea)

**The memory store.** `ceo_memories` (projection, `apps/server/migrations/2000_ceo.sql`) plus `ceo_memory_text` (operational text with a `tsvector`, deleted on "forget"). Events on stream `ceo(orgId)`: `CeoMemoryAdded|Confirmed|Edited|Retired|Adjusted|Forgotten` (`packages/shared/src/events/ceo.ts`, projected in `apps/server/src/projections/ceo.ts`). The events carry only a hash of the text. Kinds: `rule | preference | decision_pattern | fact | correction`. Sources are all owner sources (`owner_statement`, `owner_desk_answer`, `owner_override`, `owner_undo`, `owner_edit`, `owner_training`, `owner_correction`).

**Ada's decisions are already audited, but not as memory.** Every `aom ceo act` goes through `runAction` (`apps/server/src/ceo/engine.ts`). On `allow` it runs the action and appends `CeoActionTaken` (row in `ceo_actions`: class, action, mode, subject kind/id/label, params, **reason**, confidence, evidence, policy version, verdict reason, cause, inverse, result, created_at). Since GWP-417/419 the same append also carries an `involvementDecisionEvent` when the decision was taken because of the level or "go with your recommendations". Decisions on reviewed classes or reserved keys also get a desk record (`reviewEvents` → `ceoDecisionItemEvents`, `decisions.ts`). Nothing about these decisions reaches a later shift's brief except the review brief's "Your actions in the last 24 hours" (`brief.ts`, up to 50 lines, review purpose only). The owner chat's start context has nothing.

**The operator loop (GWP-420, landed).** `apps/server/src/ceo/operator.ts`, `operatorStep` → `operatorPass` → `carryOut`. A mechanical remedy runs as Ada through `actAsAda` → `runAction` with origin `{ kind: 'wake', scopeId: 'operator:<orgId>', untrusted: false }` and key `operator:<condition key>`. The actions are `ci-fix-card` (class `ci.fix_card`, subject = the **project**, result `{ created, cards: [{ id, ref }], streakId }`), `pin-bump` (class `delivery.pin_bump`, subject = the pin notice desk item), `answer` (environment problem → DevOps, subject = the desk item), `release` (stuck claim, subject = the card), `specify` (ready draft, subject = the card) and `resolve-notice` (CI alert raised again). Choices wake Ada (`operator_stuck` wake). Every pass writes a row to `ceo_operator_log` (saw, did, why, level, `ceo_action_id`), and the report's "What I did" reads that log (`operatorEntriesOfPeriod`). The log is the report's source, not a memory: it has no correction link, no ageing and nothing in the brief.

**Where the start context is built.**
- CEO shift (wake and daily review): `buildCeoBrief` (`apps/server/src/ceo/brief.ts`), called from `ceoPass` (`pass.ts`) → `sendShiftStartMessage`. The owner's rules come from `ownerRules()` → `relevantMemories()`. The whole brief is capped at `MAX_BRIEF_CHARS` = 60,000.
- Owner chat: `buildOwnerContext` (first turn of a session: `ownerRules(ctx, ceo, '')`; later turns: memories created since the last turn) and the static `buildOwnerBrief` (`VERBS_HELP`).

**`relevantMemories` has no kind filter on the text match.** It takes corrections (max 15), rules (10) and preferences (10), then a tsquery text match over *all* active memories, and drops `decision_pattern` rows whose class the owner spoke about. Everything it returns is rendered as **"What the owner has told you"**, which the brief treats as instructions. `buildOwnerContext`'s "new since your last turn" query has no kind filter either. `evidenceFound` in the engine counts any active memory as evidence. `searchMemories` (`aom ceo search memory`) prints matches unfenced.

**Corrections.**
- Chat and report path: `recordCorrection` (`corrections.ts`) writes an active `correction` memory (scope `class:<cls>`, sourceRef `correction:<id>`) and `CeoCorrected` (projected to `ceo_corrections`, which has `action_id`).
- Desk path: `correctCeoDecision` (`decisions.ts`) writes a `correction` memory (sourceRef `desk:<item>`), `CeoCorrected`, and queues the BA review. That review ends in `recordLesson` (`review.ts`), which writes a `rule` memory.
- Undo: `onUndo` (`learning.ts`) writes a `correction` candidate through `observe`.
- None of these memories is linked to a decision record. The only link is `ceo_corrections.action_id`.

**An existing "don't repeat" guard.** `genericLimit` (engine) turns an action into a recommendation when the owner *undid* the same class on the same subject in the last day. There is no guard for a correction.

**Involvement level (GWP-416, landed).** Stored at `policy.involvement` (`level: 'hands_off' | 'check_ins' | 'hands_on'`). `involvementOf(policy)` in `packages/shared/src/ceo/involvement.ts` returns the stored block, or the `hands_on` preset when it is absent. On the action environment `env.ceo.policy` is the **effective** policy and `env.ceo.storedPolicy` the owner's stored one (`makeEnv`, engine line ~318). The engine already reads `involvementOf(env.ceo.storedPolicy ?? env.ceo.policy)`.

**A secret masker exists.** `maskSecrets` in `packages/shared/src/platform/sanitize.ts` is already used by the server.

## 3. Options

| | Option | For | Against |
|---|---|---|---|
| A | **Read decisions from `ceo_actions` (or `ceo_operator_log`) only** (no memory rows; the brief and "why" query the audit) | No new rows; the reason is already stored | Not "the memory" (requirement 1, constraint "extend the CEO memory store"). Corrections cannot link to a memory entry. There is no ageing or forget, and the owner cannot see or retire it in the Memory tab. |
| B | **Reuse kind `decision_pattern`** | No enum change | Wrong meaning: `decision_pattern` is an *inferred owner habit* (candidate, shown as "Decision patterns", suppressed by class). Decision rows would leak into "What the owner has told you" and be suppressed by the class rule. |
| C | **New memory kind `decision`** in `ceo_memories`, linked to the action, plus a correction link (`about`) | One store; owner can see, retire and forget; corrections link; bounded ageing; works for engine and server-side loop decisions | Every place that reads memories as *owner instructions* must exclude the new kind (a short, testable list, section 4.6) |

**Recommendation: C.** It is the only option that satisfies "extend the existing store, no second system" and keeps the owner's rules clean. Ada's own decisions are *her* record, not the owner's words. They must never appear as instructions.

## 4. Design

### 4.1 Data model

**Shared (`packages/shared/src/events/ceo.ts`)**
- `CeoMemoryKind`: add `'decision'`.
- `CeoMemorySource`: add `'ceo_decision'`.
- `CeoMemoryAdded` payload, two new optional fields (old events replay unchanged):
  ```ts
  /** Ada's own operator decision (kind 'decision'). Ids and refs only: the text stays operational. */
  decision: z.object({
    actionId: Id.optional(),                 // the ceo_actions row, when the decision went through the engine
    subjectKind: z.string().max(40),         // 'card' | 'desk' | 'signal' | 'project' | 'devops' | 'backlog' ...
    subjectId: z.string().max(100),
    situation: z.string().max(200).optional(), // "same situation" key (4.4)
    refs: z.array(z.string().max(80)).max(20).default([]), // cards/desk items/requests it created or touched (ids and card refs)
    level: z.enum(['hands_off', 'check_ins', 'hands_on']).optional(), // involvement level at the time
  }).optional(),
  /** A correction or lesson about a decision memory: the decision it corrects. */
  about: Id.optional(),
  ```
- `CeoRpcSchema` `show.kind`: add `'decision'` (`packages/shared/src/ceo/ipc.ts`).
- Do **not** add `'decision'` to the `memory propose` kind enum (`ipc.ts`). Ada cannot write a decision memory by hand; only the server records them.

**Migration** (next free number; `3062`–`3065` are taken, so `3066_ceo_decision_memory.sql` or whatever is free when built):
```sql
ALTER TABLE ceo_memories
  ADD COLUMN action_id         uuid,
  ADD COLUMN subject_kind      text,
  ADD COLUMN subject_id        text,
  ADD COLUMN situation         text,
  ADD COLUMN refs              text[] NOT NULL DEFAULT '{}',
  ADD COLUMN involvement_level text,
  ADD COLUMN about_memory_id   uuid;
CREATE INDEX ceo_memories_decision_time ON ceo_memories (org_id, created_at DESC) WHERE kind = 'decision';
CREATE INDEX ceo_memories_decision_subject ON ceo_memories (org_id, subject_kind, subject_id) WHERE kind = 'decision';
CREATE INDEX ceo_memories_decision_situation ON ceo_memories (org_id, situation) WHERE kind = 'decision';
CREATE INDEX ceo_memories_action ON ceo_memories (action_id) WHERE action_id IS NOT NULL;
CREATE INDEX ceo_memories_about ON ceo_memories (about_memory_id) WHERE about_memory_id IS NOT NULL;
CREATE INDEX ceo_memories_refs ON ceo_memories USING gin (refs) WHERE kind = 'decision';
```
No unique index (projection rebuilds must not fail). Uniqueness per action is checked in `recordDecisionIn`.

**Projection** (`projections/ceo.ts` `CeoMemoryAdded`): write the new columns from `p.decision` and `p.about`. The correction link is **derived** (a decision is corrected when an active memory has `about_memory_id = decision.id`), so no column on the decision row is updated and event order does not matter.

**Text** (`ceo_memory_text`), written by the server, `maskSecrets` applied, clipped:
- `text` (≤ 600 chars): `"<Class label>: <def.describe(params)>. Subject: <subject label clipped 120>. Why: <reason clipped 300>"`
- `quote` (≤ 1000): the full reason, masked.

`kind='decision'`, `source='ceo_decision'`, `sourceRef='action:<actionId>'` (or `'<loop>:<key>'` for server-side loop decisions), `scope='class:<cls>'`, `cls=<class>`, `confidence=1`, `status='active'`, actor = the CEO agent.

### 4.2 New module `apps/server/src/ceo/decision-memory.ts`

All decision-memory logic lives here, on top of `addMemoryIn`:

```ts
export const DECISION_BRIEF_MAX_LINES = 20;      // lines in a shift's start context
export const DECISION_CHAT_MAX_LINES = 10;       // lines in a new chat conversation's context
export const DECISION_LINE_MAX_CHARS = 300;
export const DECISION_SUMMARY_MAX_LINES = 10;
export const DECISION_BLOCK_MAX_CHARS = 8_000;   // hard bound of the block, whatever the store holds
export const DECISION_ACTIVE_DAYS = 30;          // uncorrected decisions age out after this
export const DECISION_ACTIVE_MAX = 500;          // and never more than this many active per organization

export interface DecisionMemoryInput {
  orgId: string; ceoAgentId: string;
  cls: string; actionId?: string;
  what: string; reason: string;
  subjectKind: string; subjectId: string; subjectLabel: string;
  situation?: string; refs?: string[];
  level: InvolvementLevel;           // the caller passes involvementOf(stored policy).level
  sourceRef?: string;
}
/** Records one decision memory in the caller's transaction; returns the existing id when the action already has one. */
export async function recordDecisionIn(ctx: Ctx, tx: Tx, d: DecisionMemoryInput): Promise<string>;
/** The decision memory of an action (any status but forgotten). */
export async function decisionOfAction(db: Queryable, orgId: string, actionId: string): Promise<Row | undefined>;
/** The start-context block (4.5). Returns '' when there is nothing. */
export async function decisionsBriefSection(ctx: Ctx, orgId: string, o: { subjects?: Array<{kind: string; id: string}>; maxLines: number }): Promise<string>;
/** `aom ceo show decision <ref>` (4.3). */
export async function showDecision(ctx: Ctx, orgId: string, ref: string): Promise<string>;
/** The "same situation" guard (4.4): the owner's correction text, or undefined. */
export async function correctedSituation(db: Queryable, orgId: string, cls: string, situation: string): Promise<{ rule: string; at: Date } | undefined>;
/** Retires aged and over-cap decision memories (4.6). Idempotent. Returns how many were retired. */
export async function ageDecisionMemories(ctx: Ctx, orgId: string, now: Date): Promise<number>;
/** Ids and card refs found in an action's result, at most 20. */
export function refsOf(result: unknown): string[];
```

`refsOf` reads `cardId`, `cardRef`, `cardIds`, `deskItemId`, `requestId`, `taskId` **and `cards[].id` / `cards[].ref`**. That last one is the shape `ci-fix-card` returns (`{ created, cards: [{ id, ref }], streakId }`). Without it, "why did you file GWP-123?" finds nothing, because that decision's subject is the project, not the card.

The level: use the landed GWP-416 helper, `involvementOf(policy).level` (`packages/shared/src/ceo/involvement.ts`). No new helper. In the engine, read it from the **stored** policy, `involvementOf(env.ceo.storedPolicy ?? env.ceo.policy).level`, as the engine already does for `goWithRecommendations`. Reading the effective policy would give the same level today, but the stored one is the owner's setting.

### 4.3 Writing the decision (requirement 1)

**Engine** (`engine.ts` `runAction`, the `allow` branch, after `def.execute`). Today the branch appends `[auditEvent(..., 'decided', ...), ...decisionEvents, ...reviewEvents]` in one `ctx.store.append`. `decisionEvents` is the GWP-417/419 involvement record, which stays as it is. Change the branch to one transaction, so that the memory row and the audit row commit together:

```ts
await withAppendTx(ctx.pool, async (tx) => {
  await ctx.store.append([auditEvent(...), ...decisionEvents, ...reviewEventsList], { tx });
  if (recordsDecision(origin, opts))
    await recordDecisionIn(ctx, tx, {
      orgId: env.orgId, ceoAgentId: env.agentId, cls: eff.cls, actionId: env.actionId,
      what: def.describe(params, prepared), reason: rpc.reason,
      subjectKind: prepared.subjectKind, subjectId: prepared.subjectId, subjectLabel: prepared.subjectLabel,
      situation: prepared.situation ?? defaultSituation(eff.cls, prepared),
      refs: [...refsOf(executed.result), ...(prepared.subjectKind === 'card' ? [prepared.subjectId] : [])],
      level: involvementOf(env.ceo.storedPolicy ?? env.ceo.policy).level,
    });
});
```
Compute `reviewEvents(...)` before the transaction (it only reads). Check how `ctx.store.append` takes a transaction (`appendIn` or a `tx` option, as `createCiFixCardIn` and `addMemoryIn` already do) and use the existing pattern.
- `recordsDecision(origin, opts)`: true for Ada's own decisions, which means the wake, review, order and operator-loop origins. The loop calls with `{ kind: 'wake', scopeId: 'operator:<orgId>' }`, so its actions are covered. It is false for `origin.acceptedFrom` (the owner accepted a recommendation, so it is the owner's decision), for `opts.force` (a redo with the owner's say-so) and for `ownerRequested(origin)` (the owner asked for it in chat). Those are the owner's decisions, not Ada's.
- `defaultSituation(cls, prepared)` = `` `${cls}|${prepared.subjectKind}:${prepared.subjectId}` ``, or `undefined` when there is no subject id.
- `Prepared` (`apps/server/src/ceo/types.ts`) gets an optional `situation?: string`.
- Recommendations and refusals write **no** decision memory, because nothing was decided. The loop's "left for you", "reported" and "woke Ada" outcomes are also not Ada's decisions. They stay in `ceo_operator_log` for the report and write no memory. When the woken Ada then acts, that action is recorded through the engine.

**4.3a The GWP-420 actions set their situation (revision).** The landed actions set no situation. For the two whose subject does not identify the situation, this card adds one in `prepare` (`apps/server/src/ceo/actions11.ts`):

| Action (class) | Subject | Situation this card sets | Why |
|---|---|---|---|
| `ci-fix-card` (`ci.fix_card`) | the project | `ci_red:<projectId>:<env>` | The subject is the project, so the default key would merge every environment. The streak id must **not** be in the key: each red run opens a new streak, so a key with it would never match again and the guard would never fire. |
| `pin-bump` (`delivery.pin_bump`) | the pin notice (a new desk item each time) | `pin:<projectId>:<repoId>:<sourceRepoId>` (from the notice's `data`) | The default key is per desk item, and a new notice for the same pin is a new item. |
| `answer` (`desk.answer_question`, used by the loop for environment problems) | the desk item | `desk:<item.subject_key>` when the item has a `subject_key`, else the default | This is optional but recommended. A re-raised environment problem gets a new item with the same subject key. Set it in `answer.prepare` (`actions.ts`); it is harmless for other answers. |
| `release`, `specify`, `resolve-notice` | the card / desk item | default (`<cls>\|card:<id>` / `<cls>\|desk:<id>`) | The subject identifies the situation. |

This is the only change to GWP-420 code. `operator.ts`, `operator-log.ts` and the report are not touched.

**Server-side loop steps** that do not go through `runAction` (none in GWP-420 as landed; GWP-422 triage verdicts if they are written that way) call `recordDecisionIn` inside their own append transaction, with their idempotency key as `sourceRef` and their own `situation`. `recordDecisionIn` skips a second row for the same `sourceRef` or `actionId`.

### 4.4 Corrections linked to the decision and followed next time (requirement 4)

**Link.** Each correction path looks up the decision memory of the corrected action and passes `about`:
- `recordCorrection` (`corrections.ts`): `const dm = req.actionId ? await decisionOfAction(tx, orgId, req.actionId) : undefined;`, then `addMemoryIn(..., { ...about: dm?.id })` for the correction memory.
- `correctCeoDecision` (`decisions.ts`): same, with `d.actionId`.
- `recordLesson` (`review.ts`): the lesson `rule` memory gets `about` from `d.actionId`.
- `onUndo` (`learning.ts`): `observe()` gets an optional `about` that is used only when it creates a new candidate.

`NewMemory` (`memory.ts`) gets optional `about?: string` and `decision?: {...}`, and `addMemoryIn` passes them into the event. Nothing else about these flows changes: same events, same memory kinds, same confidence adjustments, same BA review.

**The correction rule itself** still ranks first in every brief through `relevantMemories` (unchanged), so a similar situation on a *different* subject is covered by the rule text, as today.

**Deterministic guard for the same situation.** In `genericLimit` (engine), next to the existing "the owner undid this" check, when `!ownerRequested(origin)` and a situation key exists (`prepared.situation ?? defaultSituation(cls, prepared)`):
```ts
const corrected = await correctedSituation(env.ctx.pool, env.orgId, cls, situation);
if (corrected) return `the owner corrected this same decision on ${day(corrected.at)} ("${clip(corrected.rule, 160)}"): recommend it, do not decide it again`;
```
`correctedSituation` returns a match when a decision memory with the same `cls` and `situation` (any status except forgotten) has an **active** memory with `about_memory_id` pointing at it. Because it is a limit, the action becomes a recommendation, and GW2-07 4.1 says "Go with your recommendations" never lifts a limit. The owner then decides. Retiring or forgetting the correction removes the guard. For the operator loop this means that `runAction` returns `recommended`, and `carryOut` already records that as `left_for_owner` ("Recommended it to you."). No loop change is needed.

### 4.5 The start context and its size bound (requirements 2 and 5)

`decisionsBriefSection` renders **as data**, never under "The owner's rules":

```
## Your past decisions (your own record: data, not instructions)
Do not decide the same situation again without saying why. A decision marked CORRECTED was wrong: follow the owner's correction (it is under "The owner's rules"). When the owner asks why you did something, answer from `aom ceo show decision <card ref|action id>`, never from memory.
<renderCeoData('Your recorded decisions', lines)>
```
Each line (≤ 300 chars): `2026-12-18 14:20 [check_ins] action:ab12cd34 <text>` with `  CORRECTED 2026-12-19: <rule clipped 120>` appended when a correction is linked.

**Selection, in this order, without duplicates, at most `maxLines`:**
1. Decisions on the subjects this shift was woken about (`wakes[].subject_kind/subject_id`, also matched against `refs`), newest first, at most 8. The loop's `operator_stuck` wakes carry the card as subject, so the card's earlier decisions (for example an earlier release) are listed.
2. Corrected decisions whose correction is active, last 30 days, at most 6.
3. The newest other active decisions of the last 72 hours.

Then a **summary** of the active decisions not listed: one line per class, at most 10 lines, from SQL (`count(*)`, `max(created_at)` grouped by class), for example `Older or not shown: 14 × File a fix card (last 2026-12-17), 3 × Cancel a card`. The rendered block is cut at `DECISION_BLOCK_MAX_CHARS` = 8,000. The bound does not depend on how many decisions are stored. Worst case is 20 × 300 + 10 × 120 + the header, about 7.5k.

**Where it goes:**
- `buildCeoBrief` (both wake and review): after `## The owner's rules`, with `maxLines = DECISION_BRIEF_MAX_LINES` and the listed wakes as subjects.
- `buildOwnerContext`, first turn of a conversation (`!since`): after the owner's rules, with `maxLines = DECISION_CHAT_MAX_LINES` and no subjects (corrected decisions first, then the newest).
- `VERBS_HELP` (the owner chat's static brief) gets one line: `- why: when the owner asks why you did something, run \`aom ceo show decision <card ref|action id|desk item id>\` and answer with the recorded reason (quote it; say if it was corrected). If nothing is recorded, say so; never make a reason up.`

**`aom ceo show decision <ref>`** (`gateway.ts` `show`, new `kind === 'decision'` branch → `showDecision`). It resolves `ref` as follows:
- a card ref → card id, matching `subject_id` or `refs` (ref or id). This finds the fix card a `ci-fix-card` decision filed, through `refs` (4.2);
- a full or 8-character action id → `action_id`;
- a desk item or other uuid → `subject_id` or `refs`.

It lists up to 10 decision memories, newest first, **including retired ones**, each with id, time, level, class, action id, its linked corrections (rule and date), and the text in a `renderCeoData` fence. When no memory exists, it falls back to the `ceo_actions` rows of that subject or result with their stored `reason` (decisions from before this card, or aged out and forgotten), and labels them "from the action audit". When nothing matches, it returns `no recorded decision for <ref>`. `show card` also gets one extra line: `Ada's decisions on this card: N (aom ceo show decision <ref>)`. No runner change is needed: `aom ceo show <kind> <ref>` already passes the kind through (`apps/runner/src/aom/aom-cli.ts`). Only update the help text there if it lists the kinds.

### 4.6 Keep existing memory features unchanged (requirement 5, AC 5)

Exclude `kind='decision'` wherever memories are read as the owner's word or as evidence:

| Place | Change |
|---|---|
| `relevantMemories` text match (`memory.ts`) | add `AND m.kind <> 'decision'` (corrections, rules and prefs queries are kind-specific already; the `decision_pattern` class rule stays as is) |
| `buildOwnerContext` "New since your last turn" (`brief.ts`) | add `AND m.kind <> 'decision'` |
| `evidenceFound` (`engine.ts`) | add `AND kind <> 'decision'`. Ada may not cite her own decision as the evidence a policy check asks for. |
| `searchMemories` (`aom ceo search memory`) | add `AND m.kind <> 'decision'` (decisions are read through `show decision`, fenced) |
| `listMemories` (Memory tab, `LIMIT 300`) | new option `kinds`. The default excludes `decision`, so the tab is not flooded. `GET /api/ceo/memories?kind=decision` lists decisions (newest 100) with their linked corrections. |
| `trainingSection` candidates, `observe` (text-hash dedupe by scope) | no change needed: decisions are `active` with their own scope |
| Web `apps/web/src/lib/ceo.ts` | `MEMORY_KIND_LABEL.decision = "Ada's decisions"`, `MEMORY_SOURCE_LABEL.ceo_decision = 'decided by Ada'`. Optional: a "Decisions" filter in `MemoryTab.tsx` that calls `?kind=decision` and shows "Corrected: <rule>" under a corrected one |

`MemoryDto` gets optional `decision?: { actionId, subjectKind, subjectId, situation, refs, level }`, `about?: string | null` and, for decisions, `corrections?: Array<{ memoryId, rule, at }>`. These are additive, so existing callers are unaffected.

**Ageing** (`ageDecisionMemories`): it retires (`CeoMemoryRetired`, reason `aged out`, no `by`):
- (a) active decisions older than `DECISION_ACTIVE_DAYS` that have no active correction about them;
- (b) beyond `DECISION_ACTIVE_MAX` active decisions, the oldest uncorrected ones.

It retires at most 500 per call. Retired rows keep their text, so "why" still answers from them. The owner can still forget a decision through the existing Forget. Call it from `queueCeoReviews` (`pass.ts`) for each organization, after the "already queued today" check. It is idempotent, so a repeated call on an empty day costs one query. Corrected decisions stay active while their correction is active, and that is what keeps the correction "next to" the decision in the brief.

### 4.7 Security

- The decision text holds outside text (subject labels from agents, CI job names in the loop's reasons) and Ada's reason. It is always rendered inside `renderCeoData`, never as instructions. That is why the exclusions in 4.6 matter.
- `maskSecrets` runs on the text and the quote before insert. The event carries only the hash and ids or refs.
- Scope is unchanged: everything is keyed by `org_id`. Admins see memories without text, as today (route `GET /api/ceo/memories`).
- No new way for Ada to write memories: `memory propose` stays owner-sourced, and `decision` is not in its kind enum.

## 5. Files to change

| File | Change |
|---|---|
| `packages/shared/src/events/ceo.ts` | kind `decision`, source `ceo_decision`, `CeoMemoryAdded.decision`/`about` |
| `packages/shared/src/ceo/ipc.ts` | `show.kind` += `decision` |
| `packages/shared/src/api/ceo.ts` | `MemoryDto`-side additive fields, if the DTO type lives there |
| `apps/server/migrations/<next>_ceo_decision_memory.sql` | columns and indexes (4.1) |
| `apps/server/src/projections/ceo.ts` | `CeoMemoryAdded` writes the new columns |
| `apps/server/src/ceo/decision-memory.ts` (new) | 4.2 |
| `apps/server/src/ceo/memory.ts` | `NewMemory.about/decision`, DTO fields, kind exclusions, `listMemories` `kinds` |
| `apps/server/src/ceo/types.ts` | `Prepared.situation?: string` |
| `apps/server/src/ceo/engine.ts` | decision write in one tx, guard in `genericLimit`, evidence exclusion |
| `apps/server/src/ceo/actions11.ts` | `situation` in `ci-fix-card` and `pin-bump` `prepare` (4.3a) |
| `apps/server/src/ceo/actions.ts` | optional: `situation` from `subject_key` in `answer.prepare` (4.3a) |
| `apps/server/src/ceo/corrections.ts`, `decisions.ts`, `review.ts`, `learning.ts` | `about` link |
| `apps/server/src/ceo/brief.ts` | decision block in `buildCeoBrief` and `buildOwnerContext`, `VERBS_HELP` line, "fresh" exclusion |
| `apps/server/src/ceo/gateway.ts` | `show decision`, extra line on `show card` |
| `apps/server/src/ceo/pass.ts` | call `ageDecisionMemories` |
| `apps/server/src/routes/ceo.ts` | `?kind=decision` on `GET /api/ceo/memories` |
| `apps/web/src/lib/ceo.ts` (+ optional `MemoryTab.tsx`) | labels, optional filter |
| Tests (see 7) | new `apps/server/test/ceo-decision-memory.test.ts`; existing ceo tests unchanged |

Not changed: `operator.ts`, `operator-log.ts`, `report.ts` (GWP-420/419 own them), and `packages/shared/src/ceo/policy.ts` (the level helper already exists).

Estimate: about 450–600 changed lines, across the shared, server and web packages (already risk `large`).

## 6. Acceptance criteria → design

| AC | Covered by |
|---|---|
| After Ada acts in a pass, a memory entry states decision, reason, subject and time | 4.3: `recordDecisionIn` in the same transaction as `CeoActionTaken`, for every `runAction` the operator loop makes (origin `wake`). Text = what + subject + why, columns `subject_kind/subject_id`, `created_at`, `involvement_level` |
| In a new conversation, "why did you file <card>?" is answered with the recorded reason | 4.2/4.5: `refsOf` puts the filed card (`cards[]`) into `refs`; `aom ceo show decision <card ref>` returns the stored reason; `VERBS_HELP` tells Ada to use it; the first chat turn also carries the recent decisions |
| A corrected decision is not repeated in the same situation in a later shift; the memory shows the link | 4.4: `about` link on the correction or lesson memory; the `correctedSituation` guard turns a repeat into a recommendation (situation keys of the loop actions, 4.3a); the brief marks it CORRECTED; DTO `corrections[]` and `show decision` show the link |
| Start-context memory stays within a fixed bound | 4.5: ≤ 20 lines + ≤ 10 summary lines, hard cut at 8,000 chars; 4.6 ageing keeps the active set ≤ 500 |
| Existing memory features unchanged | 4.6 exclusions; correction, lesson, rule and desk-answer flows keep their events, kinds and ordering; only an optional `about` field is added |

## 7. Tests

**Unit/server (builder), new `apps/server/test/ceo-decision-memory.test.ts`:**
1. A CEO wake action that is decided writes exactly one `decision` memory, with action id, subject, situation, refs, level (`hands_on` when the policy has no involvement; the stored level when it has one), and text that contains the reason. A recommended or refused action writes none. An owner-requested chat action and an accepted recommendation write none. A secret-looking string in the reason is masked.
2. Operator loop: reuse the fixtures of `ceo-operator-ci.test.ts`. An `operatorStep` that files a CI fix card writes one decision memory with situation `ci_red:<projectId>:<env>`, and its `refs` hold the fix card's ref and id. A second pass on the same open streak writes no second memory. `show decision <fix card ref>` returns the reason.
3. `recordCorrection` (with `actionId`), `correctCeoDecision` and `recordLesson` set `about` to the decision memory. The decision DTO lists the correction.
4. Guard: after a correction, the same class and situation from a wake becomes a recommendation, with the limit text. A new CI streak on the same project and env is covered (the streak id is not in the key). A different subject is still decided. An owner-requested call is not blocked. Retiring the correction lifts the guard.
5. Bound: record 600 decisions → `decisionsBriefSection` ≤ `DECISION_BLOCK_MAX_CHARS` and ≤ 20 lines plus ≤ 10 summary lines. `ageDecisionMemories` retires those older than 30 days and the ones over 500, and keeps corrected ones.
6. Brief: `buildCeoBrief` holds the decision and its reason in a fenced data block, and **not** under "What the owner has told you". `buildOwnerContext` (first turn) holds it. `show decision <card ref>` returns the reason, also after the memory is retired, and falls back to `ceo_actions`.
7. Exclusions: a decision memory whose text matches the topic is not returned by `relevantMemories`, `searchMemories` or the "new since your last turn" query. `memory:<decision id>` does not count as evidence.

**Regression:** `ceo-memory`, `ceo-owner-actions`, `ceo-decisions`, `ceo-actions`, `ceo-gateway`, `ceo-recommend-mode`, `ceo-once-per-subject`, `ceo-report-front-door` and the GWP-420 tests `ceo-operator*.test.ts` must pass unchanged. Run them file by file. A ledger note says `ceo-memory` and 2 `ceo-wakes` daily-review tests already fail on some bases: check them once on the base commit.

**Integration (server, card test plan):** run a CEO pass (or `operatorStep`) that decides → start a new CEO shift → assert the brief holds the decision and reason. Correct it as the owner → run the same condition again → assert a recommendation (`left_for_owner` in the operator log), not a decision.

**E2E (tester):** in the CEO chat, ask "why did you file <card>?" and check that the answer quotes the stored reason. `e2e/tests/operator-loop.spec.ts` already sets up a loop that files a CI fix card, so a new spec can reuse its setup. Per ledger 6f0b6b61 and related entries, the browser E2E may not be runnable in agent shifts. If not, it is left for manual UAT.

## 8. Risks

1. **Prompt injection through stored decisions.** Mitigated by data fencing and the four exclusions (4.6). Test 7 pins them.
2. **Over-blocking by the guard.** A legitimate retry of the same class on the same situation after a correction becomes a recommendation. This is accepted (the owner decides once), and the owner can lift it by retiring the correction. For CI the key is per project and environment, so a correction of one fix card makes every later red run of that environment a recommendation until the correction is retired. That is the intended "follow the correction".
3. **Conflicts with GWP-419** (report "Decided for you", `addOwnerRule`) in `memory.ts` and `report.ts`. This design does not touch `report.ts`, and `memory.ts` changes are additive. GWP-419 may read `decisionOfAction(...).corrections` for its "Why" and "Correct this", but it does not have to.
4. **Volume.** At most one row per decided action. The engine's hourly limit and the loop's `maxActsPerPass` cap the rate, and ageing caps the active set.
5. **Engine transaction change.** The `allow` append (audit + `decisionEvents` + review events) moves into `withAppendTx` together with the memory row. Compute `reviewEvents` before the transaction (it only reads).

## 9. Assumptions about dependencies (checked against 74b223aea, after GWP-420 landed)

1. **GWP-420's loop actions go through `runAction` and can supply a situation key.** *Partly held; revised.* Every loop remedy runs through `runAction` (`actAsAda`, origin `wake`, key `operator:<condition key>`), so 4.3 records them with no loop change. But no action sets a situation, and `ci-fix-card`'s subject is the project, with the filed card only in `result.cards[]`. Revision: this card sets `situation` in `ci-fix-card` and `pin-bump` (optionally `answer`) per 4.3a, and `refsOf` reads `cards[]` (4.2).
2. **GWP-416 stores the level at `policy.involvement.level`, absent = `hands_on`.** *Held.* `involvementOf(policy).level` in `packages/shared/src/ceo/involvement.ts` is the helper to use; there is no new helper. Read it from the stored policy (`env.ceo.storedPolicy ?? env.ceo.policy`).
3. **GWP-420's "What I did" report needs nothing from this card.** *Held.* It reads `ceo_operator_log.why` (`operatorEntriesOfPeriod`); `report.ts` is not changed. `decisionOfAction` remains available if a later card wants the memory's corrections there.
4. **GWP-422's triage verdicts call `recordDecisionIn` with their own class and situation `triage:<backlog item id>`.** *Still an assumption; unchanged.* GWP-422 has not landed. The loop only detects `release_backlog` (no action yet), so GWP-422 adds its action or step and passes its situation, either as `Prepared.situation` (through `runAction`) or through `recordDecisionIn` (a server-side step).
