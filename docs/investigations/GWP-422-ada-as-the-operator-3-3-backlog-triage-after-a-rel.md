# GWP-422 Ada as the operator (3/3): backlog triage after a release

Design report. First written 2026-12-20 against the working branch at `35b5c64ec`. Revised 2026-12-22 after GWP-420 landed (base `74b223aea`). Section 0 lists what changed.

Spec: GW2-07 (`docs/design/v2/GW2-07-INVOLVEMENT-LEVELS.md`, vault copy `projects/gwp/docs/`), sections 2, 4.2, 5, 6 and 7.1. Group `ada-operator`: GWP-420 (watch loop and level gate) has landed. GWP-421 (decision memory) is still in investigation.

## 0. Assumption review (2026-12-22)

Each assumption from section 11 was checked against the landed code (`apps/server/src/ceo/operator.ts`, `operator-log.ts`, `packages/shared/src/ceo/operator.ts`, `ceo/report.ts`, `ceo/engine.ts`, `ceo/actions5.ts`, `packages/shared/src/ceo/involvement.ts`, `ceo/decided-for-you.ts`).

| # | Holds? | What the landed code says | Change to this design |
| --- | --- | --- | --- |
| A1 | Yes, with naming notes | `operatorStep` runs inside the signal sweep. It has `ceo_operator_log` (migration 3062), the `release_backlog` kind, `operatorGate` with the release_backlog rule as its 3rd rule, `carryOut`, `actAsAda`, the "## What I did" section (`renderOperatorSection`, `placeOperatorSection`) and `data.ceo.operator`, in both `postCeoReport` and `renderCeoReportFallback`. There is **no** `effectiveLevel`: the level is `involvementOf(ceo.policy).level` (the stored policy). `actAsAda` is module-private and takes a `Found`. GWP-420 detects `release_backlog` from `release_ships.status IN ('committed','tagged','published') AND updated_at > now-6h`, with key `backlog:<projectId>:<version>` and `cls 'card.specify'`. | Section 5.8 is updated: read the level with `involvementOf`, export `actAsAda` (or a variant that takes `{action, params, reason, key}`), replace GWP-420's detection query, set `cls 'backlog.manage'`, and rewrite `apps/server/test/ceo-operator-backlog.test.ts`. |
| A2 | Yes, with notes | `outcome` has **no CHECK** in 3062, so no migration change is needed. Only the type `OperatorOutcome` gains `in_progress`. `operatorPass` skips an open row only when its outcome is `acted`, `woke_ada` or `failed`, so an `in_progress` row is run again on the next pass, with no cool-down (the cool-down only applies when no row is open). Two catches: `closeCleared` closes every open row whose key the pass did not detect, and the `acted` counter only counts `outcome === 'acted'`. | `detectTriageNeeds` must keep returning the key of every run with `completed_at IS NULL`. `operatorPass` counts `in_progress` toward `maxActsPerPass`. `operatorLine` gets an `in_progress` wording (5.8). |
| A3 | **No** | GWP-421 has not landed (it is still in investigation). There is no `recordDecisionIn` and no `correctedSituation`. The engine records `InvolvementDecisionTaken` only when the stored policy would have held the action back, or "go with your recommendations" lifted it. Neither happens for `backlog.manage` or `card.create_via_ba` (see A4). | Verdicts and reasons are recorded only as `BacklogItemTriaged` events and `backlog_triage_verdicts`, which requirement 5 allows ("in memory, when card 2/3 has landed"). There are **no** `recordDecisionIn` calls. Gate rule 6 (`ownerCorrected`) reads the existing `ceo_actions` instead: the owner undid an Ada action on this backlog item (5.2, 5.5). Writing the verdicts into memory is a follow-up for GWP-421 (section 9). |
| A4 | Yes | `applyInvolvement` maps only `card.approve_step`, `card.cancel`, `agent.retire`, `devops.approve`, `ci.fix_card` and `delivery.pin_bump`. `backlog.manage` and `card.create_via_ba` keep their stored mode. `involvementRoute` returns `'owner'` for an unknown subkind, so a `question/backlog_triage` item is never held for Ada. | None. Do not add `backlog_triage` to `SECTION3_SUBKINDS`, `REPORT_ONLY_SUBKINDS` or `INVOLVEMENT_SUBKIND_KIND`. |
| A5 | Yes | `involvementOf(p) = p.involvement ?? involvementPreset('hands_on')`. | Use `involvementOf(ceo.policy).level` (no `effectiveLevel`). |
| A6 | Yes | `actAsAda` uses origin `{kind: 'wake', scopeId: 'operator:<org>', untrusted: false}` and key `operator:<f.key>`. `backlog-update` and `backlog-send` need no evidence and have no reserved key, so a `decide` class executes. One landed detail matters: `backlog-send` **does not refuse** when the BA intake fails. It returns `executed` with `result.results[i] = {ok: false, error}`. | The "no BA" fallback (4.7) and any other send failure must read `result.results[0].ok`, not the run status (5.5). The `runAction` key is `triage:<runKey>:<itemId>`, not `operator:...`. |
| A7 | **No** (the mechanism) | `operatorSubjectsOfPeriod` is exported from `report.ts` but **nothing calls it**. "Decided for you" and "Handled by the team" read `involvement_decisions`, which is filled only by `InvolvementDecisionTaken`. | Triage is still not listed twice, because no `InvolvementDecisionTaken` is written for its acts (A3). The builder must **not** append `InvolvementDecisionTaken` for triage verdicts. IT-4 asserts that "Decided for you" has no triage entry. No filter is added. |

Other facts found in the landed code:

- `release_ships.tagged_at` is set by `ReleaseTagged`. `ReleasePublished` always follows a tag, so `tagged_at` is set on every published row that went through the events. GWP-420's test inserts rows with no `tagged_at`, so the trigger reads `COALESCE(tagged_at, published_at)` and ignores `committed` rows (no tag yet: the release has not gone out).
- The highest migration number is now **3065** (there are several 3059 and 3061 files). Take the next free number at build time.

## 1. The question

After a release, and when the GWP-420 loop says the backlog needs it, Ada (the CEO agent) gives every open backlog item of the project exactly one verdict: **release now**, **next batch**, **park** or **drop**, each with a reason. She acts on the verdict within the owner's involvement level. She never keeps releasing fixes for the same rare case. Reserved items go to the owner. Every verdict is recorded (in GWP-421 memory once that card lands; until then in the verdict history) and listed in her report.

## 2. What exists today (read in the code)

| Need | What exists | File |
| --- | --- | --- |
| Backlog store | Table `backlog_items` (status `open | done | dropped`, priority, tags, flagged, source owner/agent, card link). Projected from the events `BacklogItemAdded/Edited/Flagged/Dropped/Linked/Unlinked/Sent` on stream `backlog-<itemId>`. | `migrations/2320_backlog_items.sql`, `3039_backlog_item_cards.sql`, `projections/backlog.ts`, `packages/shared/src/events/backlog.ts` |
| The one drop path | `dropBacklogItemIn(ctx, tx, item, by: DropBy)` appends `BacklogItemDropped`. `DropBy` is a user or a finished card. **There is no reason**: the payload is `{itemId, cardId?, cardRef?}`. | `apps/server/src/commands/backlog.ts` |
| Becoming a card | `sendBacklogItem` runs the BA intake (`baIntakeIn`: draft card and `spec_card` task) and `BacklogItemSent` in one transaction. It needs an active BA. `sendBacklogItems` reports a failure per item and does not throw. | `commands/backlog.ts` |
| Ada's backlog actions | `backlog-add`, `backlog-update` (edit, flag, or `--drop`, class `backlog.manage`, no inverse today), `backlog-send` (class `card.create_via_ba`). They act with `env.owner` (the owner principal the CEO borrows). | `apps/server/src/ceo/actions5.ts` |
| Report lines | `backlogNoticeLines` lists new agent suggestions in the daily report (`postCeoReport`). It is marked by `BacklogSuggestionsReported`. GWP-420's "## What I did" is written by the server from `ceo_operator_log`. | `ceo/backlog-report.ts`, `ceo/report.ts` |
| A release | `release_ships` (one row per approved release of a repository). `ReleaseTagged` sets `status='tagged'` and `tagged_at`. `ReleasePublished` sets `status='published'` and `published_at`. | `migrations/2780_release_ships.sql`, `2790_release_publish.sql`, `projections/release.ts` |
| Park | Only for **cards**: `loopParkSubject(cardId)` and `parkPlan` park a crash-looping card with one blocking `loop_parked` Desk item. There is no park for a backlog item. | `commands/loop-breaker.ts` |
| Desk answer hooks | `answerDeskItem` calls per-subkind hooks inside the answer transaction (`testerLoopAnswered`, `needsSplitAnswered`, `environmentQuestionAnswered`, ...). Work that needs its own transactions runs after the commit (`after.*`). | `apps/server/src/commands/desk.ts` |
| Owner-reserved list | `OWNER_RESERVED_KEYS` and `HARD_NEVER`. None of them names a backlog item. `reservedKeyOfDesk` maps Desk subkinds. | `packages/shared/src/ceo/policy.ts` |
| CEO limits | `maxActionsPerHour` default 30 (decided actions per org), `maxActionsPerSubjectPerDay`, and the "owner undid this" guard (`genericLimit`). | `ceo/engine.ts` |
| Undo | `undoCeoAction` runs a stored `CeoInverse` (`action`, `params`, `preconditions`). | `ceo/commands.ts` |
| Operator loop (GWP-420) | `operatorStep` → `operatorPass` → `detectOperatorConditions` → `operatorGate` → `carryOut` → `ceo_operator_log` row per key. | `ceo/operator.ts`, `ceo/operator-log.ts`, `packages/shared/src/ceo/operator.ts` |

Three corrections to the card's "Affected areas":

1. **`ceo/shift.ts` `releaseBatch` is not a product release.** It releases a CEO shift batch whose brief could not be built. It has nothing to do with triage and is **not touched**. The release trigger is `release_ships.tagged_at`.
2. **`loopParkSubject` parks a card, not a backlog item.** It puts a blocking Desk item on a crash-looping card. Reusing it for backlog items would put one blocking Desk item per parked item on the owner's Desk, which is the opposite of this card. This design reuses its **semantics** (a park has a reason, the item stays where it is, and only an owner action or a change ends it) but not its code (5.4).
3. **"Next batch" has no product meaning today.** There is no release batch or milestone. This design defines it (4.3).

## 3. Options compared

### 3.1 Who decides the verdict: a fixed rule or Ada's judgment in a shift

| Option | For | Against |
| --- | --- | --- |
| A. Wake Ada with the backlog list. She triages it in a shift with `backlog-update` and `backlog-send`. | Full judgment | It costs tokens on every release. It is not deterministic, so "a second pass changes nothing" and "a repeated rare case is never released" cannot be guaranteed or unit-tested (the test plan asks for a unit test per class). The 30 actions per hour limit is hit by any backlog over about 25 items. |
| **B. Chosen: a pure verdict rule in shared code, run by the server in the GWP-420 operator step.** Acting verdicts go through `runAction` as Ada. | It is deterministic and unit-testable per class. It is idempotent per (item, run). It spends no tokens. Policy, reserved keys, audit and undo still apply. | The rule is coarser than judgment. That is mitigated: the owner sees every verdict with its reason, can undo a drop, and an undo sends Ada's next verdict on that item to the owner (gate rule 6). |

### 3.2 Where the verdict and the park live ("no parallel backlog store")

| Option | For | Against |
| --- | --- | --- |
| A. A new status `parked` in `BacklogStatus` | Parked items are easy to filter | It changes `assertOpen`, the filters, send, links and every client. A parked item could no longer be sent or edited without an unpark step. The schema `status` CHECK changes. |
| B. Only in GWP-421 decision memory | No backlog change | GWP-421 has not landed. Memory ages out and can be forgotten. The Backlog page would have to read CEO memory. |
| **C. Chosen: a verdict event on the item's own stream** (`BacklogItemTriaged` on `backlog-<itemId>`), projected into the latest-verdict columns on `backlog_items` plus a verdict history table. The item stays `open` when parked or held for the next batch. | One store: the backlog item's own stream. The Backlog page reads the same row. Park needs no status change. History gives the repeat check and the report. | Two new projection targets (columns and a history table). |

### 3.3 What "reserved" means for a backlog item

No reserved key names backlog items. Options: (a) every item the owner wrote is reserved, so all of them go to the Desk; (b) none are, so Ada may drop the owner's own ideas; (c) **chosen: two tiers.**

- **Reserved (every verdict goes to the owner):** the item touches an always-yours or owner-reserved matter, judged by its tags and title (5.7). An explicit `owner` tag is also reserved: it is the owner's way to say "keep your hands off this".
- **The owner's own (only park or drop go to the owner):** the owner wrote it (`source_kind='owner'`) or flagged it (★). Ada may release it now or hold it for the next batch, which is what the owner wants. She never closes or shelves it without them. This is the card's constraint, "Never drop or park a reserved item without the owner".

### 3.4 How "to the owner's desk" looks

- (a) One Desk item per item: this floods the Desk, against the card's goal ("a week needs the owner only for the reserved list").
- **(b) Chosen: one Desk question per triage run and project** (`question/backlog_triage`, not blocking). It lists every item Ada left for the owner with her suggested verdict and reason. The options are "Do what Ada suggests" and "Keep them open", and each item can also be handled on the Backlog page. A second pass updates that same item and never adds a second one.

## 4. Decisions on points the card leaves open

1. **The release trigger** = a `release_ships` row of the project with `COALESCE(tagged_at, published_at)` set (status `tagged` or `published`; a `committed` row has not gone out), 30 minutes after the project's newest such release (`TRIAGE.releaseQuietMinutes`). Several repositories of one project that release together make **one** run. The run key is `release:<newest shipId>`. It covers every tag since the last run.
2. **"When the loop says the backlog needs it"** (the second trigger): the project has ≥ `TRIAGE.untriagedThreshold` = 15 open items with no verdict, and the last run is ≥ 7 days old (or there never was one). Run key `sweep:<projectId>:<ISO week>`.
3. **"Next batch"** = the item stays open with that verdict, tied to the run. On the next run it is promoted to **release now** (it waited one batch), unless a park or drop rule applies to it first. So "the batch" is the set of items released at a triage run.
4. **Hands-on.** GW2-07 7.1 says Hands-on is exactly today's behaviour, and GWP-420 takes no action at Hands-on. The run still computes and records every verdict with state `suggested`, which is shown on the Backlog page and in the report. **Nothing is sent, dropped or put on the Desk.** That meets AC 1 (every item has a verdict) without changing today's behaviour.
5. **"Above the owner's level"** at Hands-off and Check-ins = the verdict's policy class is not `decide` in the effective policy (`ceo.effectivePolicy.classes[cls].mode`, as GWP-420's `gateInput` reads it). `release now` uses `card.create_via_ba`. `drop`, `park` and `next batch` use `backlog.manage`. `recommend` → left for the owner (Desk bundle). `never` → `suggested` (listed only). Also left for the owner: the owner undid an earlier Ada action on this item (gate rule 6).
6. **Caps.** Release now: at most `TRIAGE.releaseNowMax` = 5 items per run and project. The rest become next batch with the reason "over this batch's limit of 5". Acting verdicts go through `runAction`, so its hourly limit still applies. A verdict whose act hits a limit is recorded as `pending` and carried out on a later pass (5.5).
7. **No BA hired:** `release now` cannot become a card. The verdict becomes next batch with the reason "Hire a BA: release now needs one". It is listed and not retried every pass. (Revised, A6: this is read from `result.results[0].ok === false`; `backlog-send` does not refuse.)

## 5. Design

### 5.1 The verdict rule (shared, pure): `packages/shared/src/backlog/triage.ts` (new)

```ts
export const TRIAGE_VERDICTS = ['release_now', 'next_batch', 'park', 'drop'] as const;
export type TriageVerdict = (typeof TRIAGE_VERDICTS)[number];
export const TRIAGE_STATES = ['acted', 'pending', 'with_owner', 'suggested', 'owner_decided', 'owner_kept'] as const;
export type TriageState = (typeof TRIAGE_STATES)[number];

export const TRIAGE = {
  releaseQuietMinutes: 30,
  untriagedThreshold: 15,
  sweepDays: 7,
  releaseNowMax: 5,
  maxActsPerPass: 10,         // runAction calls (drops and sends) per operator pass; the rest stay pending
  repeatSimilarity: 0.7,      // token Jaccard of normalised titles
  repeatLookbackDays: 365,
  repeatLookbackMax: 500,     // earlier items and done cards compared, newest first
  parkedRunsBeforeDrop: 2,    // an unchanged item parked in 2 runs is dropped on the 3rd
  staleLowDays: 90,           // a low-priority item older than this, already parked once, is dropped
  deskListMax: 25,
} as const;

export const RARE_CASE_TAGS = ['rare-case', 'rare', 'edge-case', 'corner-case'] as const;
export const RARE_CASE_TEXT = /\b(rare(ly)?|edge[- ]case|corner[- ]case|intermittent(ly)?|one[- ]off|once in a while|occasionally|only (happens )?(when|if))\b/i;

export interface TriageItemFacts {
  id: string; title: string; description: string; priority: BacklogPriority; tags: string[];
  flagged: boolean; source: 'owner' | 'agent'; createdAt: Date; updatedAt: Date;
  liveLinkedCards: string[];                    // refs of linked cards that are not done or cancelled
  previous: { verdict: TriageVerdict; state: TriageState; runKey: string; at: Date; rule: string }[]; // newest first
  repeatOf?: { kind: 'item_dropped' | 'item_done' | 'item_open' | 'card_done'; id: string; label: string; at: Date; reason?: string };
}

export interface TriageDecision { verdict: TriageVerdict; rule: TriageRule; reason: string; repeatOfId?: string }
export type TriageRule =
  | 'covered_by_card' | 'repeat_dropped' | 'repeat_fixed' | 'repeat_open' | 'rare_case'
  | 'parked_unchanged' | 'stale_low' | 'waited_a_batch' | 'urgent' | 'normal' | 'low';

export function isRareCase(i: Pick<TriageItemFacts, 'title' | 'description' | 'tags'>): boolean;
export function titleTokens(title: string): string[];   // lowercase, alnum, stop words and "fix/follow-up/add/the/a/..." removed
export function similarity(a: string, b: string): number; // token Jaccard
export function triageVerdict(i: TriageItemFacts, now: Date): TriageDecision; // rules below, in this order
export function capReleaseNow(ds: Array<{ item: TriageItemFacts; d: TriageDecision }>, max: number): void; // overflow → next_batch, ranked by priority, flag, age
```

Rules, **in this order** (the order is the spec; one unit test each):

1. **Covered by a card.** `liveLinkedCards` is not empty → **park**: "<ref> will close it when it finishes". This is the only park that ends by itself, when the card finishes and the existing linked-card drop closes the item.
2. **Repeat of a dropped item** (`repeatOf.kind === 'item_dropped'`) → **drop**: "Same as "<label>", dropped on <date>: <its reason or 'by you'>".
3. **Repeat of a fix already made** (`item_done` or `card_done`):
   - and it is a rare case → **drop**: "Rare case already fixed in <ref> on <date>. Not fixing it again."
   - otherwise → **park**: "Looks like <ref>, which shipped on <date>. Kept in case it really came back; send it when it does."
4. **Repeat of another open item that has an earlier verdict** (`item_open`) → **drop**: "Duplicate of "<label>"". The earlier one keeps its place. Two open items with no verdict yet: the older one is kept and the newer one is the duplicate.
5. **Rare case** (`isRareCase`) → **park**: "A rare case: it waits until it happens again or you ask for it." This runs before the priority rules, so **a rare case is never released by a triage run**, whatever its priority or the number of runs (AC 3). Only the owner sends it.
6. **Parked and unchanged.** Parked in ≥ `parkedRunsBeforeDrop` runs and `updatedAt` is older than the first of those parks → **drop**: "Parked since <date> with no change". An edit ends the park clock.
7. **Stale and low.** Priority low, older than `staleLowDays`, parked at least once → **drop**: "Low priority and untouched for <n> days".
8. **Waited a batch.** The previous verdict was `next_batch` (state `acted`) → **release now**: "Waited one batch".
9. **Urgent.** Priority `critical` or `high`, or flagged → **release now**: "<Priority>" or "Flagged".
10. **Normal** → **next batch**: "Normal priority: goes with the next batch".
11. **Low** → **park**: "Low priority".

Rules 2 to 7 are **"the rule against loops of rare-case fixes"**. Rules 2 and 4 also catch an agent re-suggesting a dropped or parked item under a new wording.

### 5.2 Gate (shared, pure), same file

```ts
export type TriageOutcome = { state: 'act' } | { state: 'with_owner'; why: string } | { state: 'suggested'; why: string };
export interface TriageGateInput {
  verdict: TriageVerdict;
  level: InvolvementLevel;                // involvementOf(ceo.policy).level (revised, A5)
  classMode: (cls: 'card.create_via_ba' | 'backlog.manage') => 'decide' | 'recommend' | 'never'; // ceo.effectivePolicy
  reserved: { why: string; key?: OwnerReservedKey; hardNever?: boolean } | null; // 5.7
  reservedDelegated: boolean;             // ceo.effectivePolicy.delegated.includes(key)
  ownersOwn: boolean;                     // source owner or flagged
  ownerCorrected: boolean;                // revised (A3): the owner undid an Ada action on this item (5.5 step 4)
  ownerKept: boolean;                     // the owner answered "Keep them open" for this item and it is unchanged since
}
export function triageGate(i: TriageGateInput): TriageOutcome;
```

Order:

1. `level === 'hands_on'` → `suggested` ("Hands-on: I only suggest").
2. `reserved?.hardNever` → `with_owner` ("always yours"), whatever the delegation.
3. `reserved && !reservedDelegated` → `with_owner` (`reserved.why`).
4. `ownerKept && verdict ∈ {park, drop}` → `suggested` ("you kept it open on <date>"). The owner is **not asked again** about an item they kept, until it changes.
5. `ownersOwn && verdict ∈ {park, drop}` → `with_owner` ("yours: I don't park or drop your items").
6. `ownerCorrected` → `with_owner` ("you undid my last action on it").
7. `classMode(cls) === 'never'` → `suggested`. `'recommend'` → `with_owner`.
8. Otherwise → `act`.

Rule 7 matters for more than the bundle: if `runAction` were called on a `recommend` class it would raise its own `ceo_recommendation` Desk item per item. The gate keeps that from happening, so `runAction` is only called when the class is `decide`.

### 5.3 Events and data model

**Shared events** (`packages/shared/src/events/backlog.ts`):

```ts
// changed: an optional reason and who dropped it (old events replay unchanged)
defineEvent('BacklogItemDropped', z.object({
  itemId: Id, cardId: Id.optional(), cardRef: z.string().optional(),
  reason: z.string().max(500).optional(),
  by: z.enum(['owner', 'ceo', 'card']).optional(),     // absent on old events: card when cardId, else owner
})),
// new: the undo of Ada's drop (inverse 'backlog-reopen'), and nothing else
defineEvent('BacklogItemReopened', z.object({ itemId: Id, reason: z.string().max(500) })),
// new: one verdict of one triage run
defineEvent('BacklogItemTriaged', z.object({
  itemId: Id,
  runKey: z.string().max(120),
  releaseLabel: z.string().max(120).optional(),        // "v1.4.0" or "v1.4.0, api v2.1.0"
  verdict: z.enum(TRIAGE_VERDICTS),
  rule: z.string().max(40),
  reason: z.string().max(500),
  state: z.enum(TRIAGE_STATES),
  why: z.string().max(300).optional(),                 // why it is with the owner or only suggested
  repeatOfId: z.string().max(100).optional(),
  cardRef: z.string().optional(),                      // release now: the card it became
  deskItemId: Id.optional(),                           // with_owner: the bundle question
  level: z.enum(['hands_off', 'check_ins', 'hands_on']),
})),
```

`BacklogItemTriaged` is appended once per (item, run) with the first state. It is appended again for the **same** (item, run) only when the state changes: `pending` → `acted`, `with_owner` → `owner_decided` or `owner_kept`. The projection upserts on (item, run).

**Migration** `apps/server/migrations/30xx_backlog_triage.sql` (revised: the highest number on the base is 3065; take the next free number at build time):

```sql
ALTER TABLE backlog_items
  ADD COLUMN IF NOT EXISTS drop_reason     text,
  ADD COLUMN IF NOT EXISTS dropped_by      text CHECK (dropped_by IN ('owner','ceo','card')),
  ADD COLUMN IF NOT EXISTS triage_verdict  text,
  ADD COLUMN IF NOT EXISTS triage_state    text,
  ADD COLUMN IF NOT EXISTS triage_reason   text,
  ADD COLUMN IF NOT EXISTS triage_why      text,
  ADD COLUMN IF NOT EXISTS triage_run_key  text,
  ADD COLUMN IF NOT EXISTS triage_label    text,
  ADD COLUMN IF NOT EXISTS triaged_at      timestamptz;

-- Projection of BacklogItemTriaged: the verdict history (no foreign keys; rebuilt from events).
CREATE TABLE IF NOT EXISTS backlog_triage_verdicts (
  item_id      uuid NOT NULL,
  run_key      text NOT NULL,
  org_id       uuid NOT NULL,
  project_id   uuid NOT NULL,
  verdict      text NOT NULL,
  rule         text NOT NULL,
  reason       text NOT NULL,
  state        text NOT NULL,
  why          text,
  repeat_of_id text,
  card_ref     text,
  desk_item_id uuid,
  level        text NOT NULL,
  release_label text,
  created_at   timestamptz NOT NULL,
  updated_at   timestamptz NOT NULL,
  PRIMARY KEY (item_id, run_key)
);
CREATE INDEX IF NOT EXISTS backlog_triage_period ON backlog_triage_verdicts (org_id, updated_at DESC);

-- Operational (not projected): one row per triage run, the resume point of a partial run.
CREATE TABLE IF NOT EXISTS backlog_triage_runs (
  run_key       text PRIMARY KEY,
  org_id        uuid NOT NULL,
  project_id    uuid NOT NULL,
  trigger       text NOT NULL CHECK (trigger IN ('release','sweep','asked')),
  release_label text,
  release_at    timestamptz,            -- newest tagged_at the run covers
  level         text NOT NULL,
  started_at    timestamptz NOT NULL,
  completed_at  timestamptz,
  desk_item_id  uuid,
  counts        jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS backlog_triage_runs_project ON backlog_triage_runs (project_id, started_at DESC);
```

The new projection table must be added to the rebuild list in `projections/index.ts` (next to `involvement_decisions`). `backlog_triage_runs` is operational and is not in that list.

**Projection** (`projections/backlog.ts`):

- `BacklogItemDropped`: also write `drop_reason` and `dropped_by` (`p.by ?? (p.cardId ? 'card' : 'owner')`).
- `BacklogItemReopened`: `status='open'`, clear `dropped_by_card_*`, `drop_reason` and `dropped_by`.
- `BacklogItemTriaged`: upsert `backlog_triage_verdicts` on (item, run), and set the `triage_*` columns on `backlog_items` from the event. Use the event time, never now().
- `BacklogItemSent`, `BacklogItemDropped` and `BacklogItemEdited` leave the `triage_*` columns as they are. An edit makes `updated_at > triaged_at`, which the rule reads as "changed since".

**DTO** (`packages/shared/src/backlog/index.ts`, `BacklogItemDto`): add

```ts
dropReason: z.string().nullable().optional(),
droppedBy: z.enum(['owner', 'ceo', 'card']).nullable().optional(),
triage: z.object({ verdict: z.enum(TRIAGE_VERDICTS), state: z.enum(TRIAGE_STATES), reason: z.string(),
                   why: z.string().nullable(), releaseLabel: z.string().nullable(), at: z.string() }).nullable().optional(),
```

`backlogItemDto` maps them. `BacklogFilter` gets an optional `triage: TriageVerdict[]` and the state `with_owner`, used by the page's chips (5.10).

### 5.4 The drop path with a reason, and park

`apps/server/src/commands/backlog.ts`:

```ts
export type DropBy =
  | { kind: 'user'; user: AuthSession['user'] }
  | { kind: 'card'; cardId: string; cardRef: string }
  | { kind: 'ceo'; agentId: string };                      // new: Ada's verdict

export async function dropBacklogItemIn(ctx, tx, item, by: DropBy, reason?: string): Promise<void>
// payload gets reason (trimmed, max 500) and by: 'owner' | 'card' | 'ceo'; actor agentActor(agentId) for 'ceo'
export async function dropBacklogItem(ctx, user, itemId, reason?: string)        // the owner may give a reason too
export async function reopenBacklogItemIn(ctx, tx, item, user, reason)           // only for the undo of a 'ceo' drop
```

- The route `POST .../backlog/:id/drop` accepts an optional body `{ reason }`. The web drop dialog gets an optional "Why (optional)" field. That is how the owner's own drops show a reason too.
- `backlog-update` (`actions5.ts`) gets an optional `reason` (max 500). With `drop`, it calls `dropBacklogItemIn` with `{kind: 'ceo', agentId: env.agentId}` and the reason, and returns the inverse `{kind: 'inverse', action: 'backlog-reopen', params: {item}, preconditions: {status: 'dropped'}, label: 'Back on the backlog'}`. Mark the action `undoable` for drops so the engine does not treat it as irreversible. `undoCeoAction` gets a `backlog-reopen` branch inside its transaction (`reopenBacklogItemIn`).
- **Park has no event of its own.** A park is the `BacklogItemTriaged` verdict `park` on an `open` item. It needs no status change, the item can still be edited and sent, and it ends on any owner action (send, drop, edit) or on a later run. This is the loop breaker's park semantics on a backlog item: kept, not worked, with the reason shown, and released by an owner action. `loopParkSubject` stays card-only.

### 5.5 The run: `apps/server/src/ceo/backlog-triage.ts` (new)

```ts
export interface TriageRunInput { orgId: string; projectId: string; projectKey: string; runKey: string;
                                  trigger: 'release'|'sweep'|'asked'; releaseLabel?: string; releaseAt?: Date; openItems: number }
export interface TriageRunResult { complete: boolean; counts: Record<TriageVerdict | TriageState, number>;
                                   entries: TriageReportEntry[]; deskItemId?: string }
export async function runBacklogTriage(ctx: Ctx, ceo: CeoState, input: TriageRunInput, now: Date): Promise<TriageRunResult>
export async function detectTriageNeeds(db: Queryable, orgId: string, now: Date): Promise<TriageRunInput[]>
export async function triageEntriesOfPeriod(db: Queryable, orgId: string, since: Date): Promise<TriageReportEntry[]>
```

`detectTriageNeeds` returns (revised, A2) the union of:

- every `backlog_triage_runs` row of the org with `completed_at IS NULL` (so the operator row stays open until the run completes and `closeCleared` does not close it);
- a new release run (4.1) for each active project whose newest `COALESCE(tagged_at, published_at)` is older than 30 minutes, newer than the `release_at` of the project's last release run, and whose project has open backlog items;
- a new sweep run (4.2).

Steps of `runBacklogTriage` (each pass of the operator step calls it again until `complete`):

1. Upsert the `backlog_triage_runs` row (`INSERT ... ON CONFLICT (run_key) DO NOTHING`), with the level read fresh (`involvementOf(ceo.policy).level`).
2. Load the open items of the project (`status='open'`) that have **no** verdict row for this run, oldest first. Load their facts in bulk: live linked cards (`linkedCardsOf`), previous verdicts (`backlog_triage_verdicts`), and for repeats the last `repeatLookbackMax` dropped and done items and done cards of the project within `repeatLookbackDays` (title and description only). Compare `similarity(titleTokens)` ≥ `repeatSimilarity`, or an equal normalised title.
3. `triageVerdict` per item, then `capReleaseNow` over the run (counting the release-now verdicts already recorded for this run).
4. `triageGate` per item. Reserved and the owner's own come from 5.7. `ownerKept` comes from the previous verdict state `owner_kept` with `updatedAt ≤ at`. **`ownerCorrected` (revised, A3)**: `EXISTS (SELECT 1 FROM ceo_actions WHERE org_id=$1 AND subject_kind='backlog_item' AND subject_id=$item AND status='undone')`. That is the owner undoing Ada's earlier drop or send on this item. When GWP-421 lands, its correction lookup can replace or extend this query.
5. Per item:
   - `act` + `park` or `next_batch`: append `BacklogItemTriaged` (state `acted`, actor = Ada). These two verdicts do not go through `runAction`: they change nothing but the annotation, and the hourly action limit would otherwise starve a large backlog. (Revised, A3: there is no `recordDecisionIn` call.)
   - `act` + `drop`: append `BacklogItemTriaged` state `pending`, then `runAction` as Ada (GWP-420's `actAsAda`, exported and generalised to take `{action, params, reason, key}`): `backlog-update {item, drop: true, reason}`, key `triage:<runKey>:<item>`. `executed` (or `duplicate`) → `BacklogItemTriaged` state `acted`. `refused` because of a limit → stays `pending` and is retried next pass. Any other refusal → state `suggested` with the refusal text as `why`.
   - `act` + `release_now`: the same with `backlog-send {item}` and the same key form. Revised (A6): `executed` with `result.results[0].ok === true` → state `acted`, `cardRef` filled in. `result.results[0].ok === false` with the no-BA error → verdict `next_batch`, reason "Hire a BA: release now needs one", state `acted`. Any other `ok: false` → state `suggested`, `why` = the error.
   - `with_owner`: `BacklogItemTriaged` state `with_owner`, collected for the bundle.
   - `suggested`: `BacklogItemTriaged` state `suggested`.
   - **Never** append `InvolvementDecisionTaken` for a triage verdict (A7): "What I did" is where triage is listed.
6. **The bundle** (only when the level is not Hands-on and there are `with_owner` items): one Desk item per run, `kind 'question'`, `subkind 'backlog_triage'` (add to `DESK_SUBKIND`), `blocking: false`, `projectId`, `subject_key` `backlog_triage:<runKey>`. `openItemForSubject` finds an open one, which is then updated in place with the existing `DeskItemUpdated` event (title, body and data replaced), so it is **never doubled**. Title: "<KEY> backlog after <release label>: <n> items need you". Body: one line per item, up to `deskListMax`: "<title>: I suggest <verdict>. <reason>. (<why>)", then "and <m> more on the Backlog page (Waiting for you)". Options: `o1` "Do what Ada suggests", `o2` "Keep them open". Data: `{ runKey, projectId, items: [{ itemId, verdict, reason }] }`. The `with_owner` events carry `deskItemId`. `involvementRoute` sends this subkind to the owner (A4).
7. `complete` = no open item without a verdict for this run and no `pending` row. Then set `completed_at` and `counts`.

Determinism and idempotency (AC "a second pass changes nothing"):

- The primary key (item, run) means one verdict per item per run. Items that already have a verdict for the run are never re-evaluated in that run, except a `pending` act, which is retried with the same `runAction` key.
- The bundle is one Desk item per run (`subject_key`).
- A new run (the next release) evaluates the items again. The rule then reads the previous verdicts: a parked rare case stays parked (rule 5) or is dropped (rule 6). It is **never** released.

### 5.6 The owner's answer: `backlogTriageAnswered` (new, in `ceo/backlog-triage.ts`, called from `answerDeskItem`)

Called next to `environmentQuestionAnswered` when `item.subkind === 'backlog_triage'`:

- In the answer transaction: for `o2` ("Keep them open"), append `BacklogItemTriaged` state `owner_kept` (actor = the owner) for every listed item still open. For `o1` ("Do what Ada suggests"), set `after.backlogTriage = { items, user }`.
- After the commit, for `o1`: per item, in its own transaction, skip it if it is no longer open or was edited after its verdict. Otherwise apply the suggested verdict **as the owner**: drop → `dropBacklogItem(ctx, user, id, reason)`; release now → `sendBacklogItem(ctx, user, id)`; park and next batch need no act. Then append `BacklogItemTriaged` state `owner_decided`. A failure (for example no BA) is posted on the Desk item's thread and does not stop the other items.
- `onOwnerAnswer` (CEO learning) runs as for any owner answer.
- A free-text answer with no option is treated as `o2` (keep), the safe default.

### 5.7 Reserved and the owner's own: `backlogItemReservation(item)` (shared, `triage.ts`)

```ts
export const BACKLOG_RESERVED_TAGS: Record<string, { why: string; key?: OwnerReservedKey; hardNever?: boolean }> = {
  owner:       { why: 'you tagged it "owner"' },
  billing:     { why: 'billing is always yours', hardNever: true },
  pricing:     { why: 'billing is always yours', hardNever: true },
  payments:    { why: 'billing is always yours', hardNever: true },
  secrets:     { why: 'secrets are always yours', hardNever: true },
  security:    { why: 'security settings are always yours', hardNever: true },
  permissions: { why: 'who can act is always yours', hardNever: true },
  production:  { why: 'releases to your live site are yours', key: 'production_deploy' },
  release:     { why: 'publishing a release is yours', key: 'release_publish' },
  outbound:    { why: 'posting to outside systems is yours', key: 'outbound' },
};
export const RESERVED_TITLE_TEXT = /\b(secrets?|credentials?|passwords?|billing|payments?|pricing|permissions?)\b/i; // → hardNever
export function backlogItemReservation(i: { title: string; tags: string[] }): { why: string; key?: OwnerReservedKey; hardNever?: boolean } | null;
export const isOwnersOwn = (i: { source: 'owner' | 'agent'; flagged: boolean }) => i.source === 'owner' || i.flagged;
```

A reserved key the owner delegated (`ceo.effectivePolicy.delegated`) lifts the reservation (gate rule 3). `production_deploy` and `release_publish` are in `ALWAYS_YOURS_RESERVED`, so the overlay never delegates them. `hardNever` never lifts. The list is conservative on purpose: a false match costs one line on the bundle, while a miss could drop something the owner reserved.

### 5.8 Hooks into GWP-420's operator step (revised, A1 and A2)

GWP-420 landed `release_backlog` as "report only" (the third rule of `operatorGate`). This card changes **only** that kind:

- `packages/shared/src/ceo/operator.ts`:
  - delete the rule `if (i.kind === 'release_backlog') return { do: 'report', ... }`;
  - add `if (i.kind === 'release_backlog') return { do: 'act' }` **after** the hard-never and reserved rules and **before** the Hands-on rule. The triage gates each item itself (5.2), Hands-on included (suggest mode);
  - add `'in_progress'` to `OperatorOutcome`, with the `operatorLine` wording "Saw: <saw>. Doing: <did>";
  - add the optional `triage?: TriageReportEntry[]` to `OperatorEntry`. `renderOperatorSection` prints those as indented child lines under the entry (5.9).
- `apps/server/src/ceo/operator.ts`:
  - **`detectOperatorConditions`**: replace the landed `release_ships` query (`status IN ('committed','tagged','published') AND updated_at > now-6h`) with `detectTriageNeeds`. One `Found` per run: key `backlog:<runKey>`, `kind 'release_backlog'`, `cls 'backlog.manage'` (not `card.specify`), subject `{kind: 'project', id: projectId, label: '<KEY> backlog'}`, and the run input carried on the `Found` (a new optional field `triage?: TriageRunInput`).
  - **`carryOut`**: a `release_backlog` branch before the generic `f.act` path. It calls `runBacklogTriage(ctx, ceo, f.triage, now)` and returns `outcome` `acted` when `complete`, otherwise `in_progress`, with `verdict 'act'` and the saw/did text below.
  - **`operatorPass`**: leave the skip list (`acted`, `woke_ada`, `failed`) as it is. `in_progress` is not in it, so the row runs again next pass. Count `in_progress` like `acted` toward `OPERATOR.maxActsPerPass` (one triage run = one act).
  - **`actAsAda`**: export it and let it take `{action, params, reason, key}` instead of a `Found`, so triage can use it with its own key. GWP-420's callers pass `operator:<f.key>` as before.
- `ceo_operator_log.outcome` has no CHECK constraint (3062), so **no migration change is needed** for `in_progress`.
- Inside a run, at most `TRIAGE.maxActsPerPass` = 10 `runAction` calls (drops and sends) run per pass. The rest stay `pending` for the next pass.
- `saw`/`did` of the operator row: "Saw: <KEY> released <label> with <n> open backlog items." / "Did: triaged them: <a> released now (<refs>), <b> next batch, <c> parked, <d> dropped, <e> left for you." At Hands-on: "Did: suggested a verdict for each (Hands-on: nothing done)."
- `apps/server/test/ceo-operator-backlog.test.ts` (GWP-420's "reports once and takes no action") no longer describes the behaviour. It is a server test, not an E2E spec: the builder rewrites it into IT-1 and IT-3b (seed `tagged_at`, expect verdicts; at Hands-on still no action).

### 5.9 Report: "Ada's report lists the triage verdicts of the period"

- `triageEntriesOfPeriod(db, orgId, since)`: rows of `backlog_triage_verdicts` with `updated_at > since`, joined to the item title and project key. The state as of now, newest run first.
- Shared `renderTriageLines(entries)` (`packages/shared/src/backlog/triage.ts`), pure, grouped per run:

```
- Backlog after PAW v1.4.0 (12 items):
  - Released now: "Export to CSV" → PAW-61 (High). "Retry on 429" → PAW-62 (waited one batch).
  - Next batch: "Dark mode" (normal priority), ...
  - Parked: "Crash when the clock jumps back" (a rare case: it waits until it happens again or you ask).
  - Dropped: "Retry login on rare DNS error" (rare case already fixed in PAW-40 on 2026-12-02. Not fixing it again.)
  - Left for you: "Change the pricing page" (billing is always yours). See "PAW backlog after v1.4.0" on your Desk.
```

- Revised (A1): `operatorEntriesOfPeriod` attaches the triage rows of the run (key `backlog:<runKey>`) to the `release_backlog` entry as `triage`. Both `postCeoReport` and `renderCeoReportFallback` already call `renderOperatorSection` with those entries, so the lines appear under "## What I did" in both with no other change to `report.ts`. `data.ceo.operator` carries them to the web. An owner answer (`owner_decided`, `owner_kept`) on a run whose operator row is older than the period is not repeated: the report lists a run once, with the operator entry. The mail gets the same text (it is in `body`). If an operator entry has only `suggested` rows (Hands-on), the lines read "I suggest: ...".
- Revised (A7): no `InvolvementDecisionTaken` is written for triage, so "Decided for you" and "Handled by the team" never list it. `operatorSubjectsOfPeriod` is not used.
- `apps/web/src/components/ceo/DeskCeo.tsx` (GWP-420's "What I did" block): under a `release_backlog` entry with `triage`, a collapsible list of verdict chips (Released now, Next batch, Parked, Dropped, Left for you) with the reason and links (card, Backlog page filtered to the project).
- `backlogNoticeLines` is unchanged. A suggestion that already has a verdict in the period is left out of "New backlog suggestions", so it is not listed twice (one `NOT EXISTS` on `backlog_triage_verdicts` in `unreportedSuggestions`, and the `BacklogSuggestionsReported` marker still covers it).

### 5.10 Web: the Backlog page shows verdicts and reasons

`apps/web/src/pages/Backlog.tsx`, `apps/web/src/api/queries/backlog.ts`:

- Dropped items: under the existing "Dropped when <ref> finished", show "Dropped by Ada: <reason>" (`droppedBy='ceo'`), "Dropped by you: <reason>" (owner with a reason) or nothing (old items). `data-testid="backlog-drop-reason"`.
- Open items with a verdict: one badge, Parked (neutral), Next batch (info), Waiting for you (warning) or Ada suggests: <verdict> (neutral, Hands-on), and the reason as muted text under the title. `data-testid="backlog-triage"`. Done items show nothing new.
- Filter chips next to the status chips: "Parked", "Next batch", "Waiting for you" (`BacklogFilter.triage`).
- The drop dialog gets an optional "Why (optional)" text field. `useDropBacklogItem` sends `{ reason }`.
- Words go in the page's existing words list. No new page.

### 5.11 Ada asked in chat ("triage the backlog now")

New CEO action `backlog-triage { project }` (class `backlog.manage`, `apps/server/src/ceo/actions5.ts`, name added to `CEO_ACTIONS` in `packages/shared/src/ceo/ipc.ts`). It calls `runBacklogTriage` with `trigger 'asked'`, run key `asked:<projectId>:<yyyy-mm-dd>`, and returns the counts. That keeps one triage path for the loop and for a request. At Hands-on it runs in suggest mode and its message says "At Hands-on I only suggest; the suggestions are on the Backlog page". An unfinished `asked` run is picked up by the loop through `detectTriageNeeds` (open runs).

### 5.12 Files

- Shared: `src/backlog/triage.ts` (new: rule, gate, reservation, similarity, `renderTriageLines`), `src/backlog/index.ts` (DTO, filter), `src/events/backlog.ts` (3 changes), `src/ceo/ipc.ts` (`backlog-triage`), `src/ceo/operator.ts` (release_backlog → act, `in_progress`, `triage` child lines), `src/testing/index.ts` (`DESK_SUBKIND.backlogTriage = 'backlog_triage'`), `src/index.ts` exports.
- Server: `migrations/30xx_backlog_triage.sql` (new), `projections/backlog.ts`, `projections/index.ts` (rebuild list), `commands/backlog.ts` (drop reason and by, reopen), the backlog route (drop body), `ceo/actions5.ts` (reason, inverse, `backlog-triage`), `ceo/commands.ts` (`backlog-reopen` undo), `ceo/backlog-triage.ts` (new), `ceo/operator.ts` (detection, `carryOut` branch, `in_progress` count, exported `actAsAda`), `ceo/operator-log.ts` (attach triage rows to the entry), `commands/desk.ts` (one hook call and the `after` step), `ceo/backlog-report.ts` (the `NOT EXISTS`).
- Web: `pages/Backlog.tsx`, `api/queries/backlog.ts`, `components/ceo/DeskCeo.tsx`, `lib/desk.ts` (map the `triage` children).
- Not touched: `ceo/shift.ts`, `commands/loop-breaker.ts`, `apps/runner/src/git/release-ship.ts`, `ceo/decided-for-you.ts`, `ceo/report.ts` (beyond what `renderOperatorSection` already prints).

Size: about 700 to 900 changed lines plus tests, across shared, server and web. This is a **large** card.

## 6. Acceptance criteria mapped

| AC | Design | Test |
| --- | --- | --- |
| After a release, every open backlog item has exactly one verdict with a reason | Trigger 4.1. `runBacklogTriage` writes one `BacklogItemTriaged` per (item, run), with the primary key (item, run). The run completes only when no open item lacks a verdict. Hands-on records `suggested` verdicts. | U-rule, IT-1 |
| "Release now" items become cards. "Drop" items are closed through the existing drop, with the reason shown on the Backlog page | Release now → `backlog-send` → `sendBacklogItem` (BA intake, `BacklogItemSent`). Drop → `backlog-update --drop --reason` → `dropBacklogItemIn` (the one drop) with `reason` and `by: 'ceo'`, projected to `drop_reason`. Backlog page 5.10. | IT-1, W-1 |
| A rare-case fix that repeats an earlier fixed or dropped item is parked or dropped, not released. Running triage again does not release it | Rules 2 to 7 come before every release rule. Rare case → park, and it is never promoted. A repeat of dropped → drop. A rare repeat of fixed → drop. The second run reads the history. | U-rule (each repeat class), IT-1 second pass, IT-2 next release |
| Reserved items, or items above the owner's level, go to the owner's Desk instead of having a verdict acted on | Gate 5.2 rules 2 to 7 → `with_owner`, then one `backlog_triage` question per run (5.5 step 6), never acted. The answer hook 5.6. Hands-on: suggest only (4.4). | U-gate, IT-1, IT-3 |
| Ada's report lists the triage verdicts of the period | The triage rows are children of the `release_backlog` entry under "## What I did", which both `postCeoReport` and the fallback already render, plus `data.ceo.operator[].triage`. | IT-4, W-2, E2E |

## 7. Tests

**Unit (shared)**, `packages/shared/test/backlog-triage.test.ts`:

- **U-rule**: one case per rule 1 to 11, plus the order cases:
  - a rare case at `critical` → park, not release;
  - a rare case that is a repeat of a dropped item → drop (rule 2 wins);
  - a rare case that repeats a fixed item → drop; a non-rare one → park;
  - an item that waited a batch but is a rare case → park;
  - an item parked twice and unchanged → drop; edited after the park → not dropped;
  - stale low → drop.
- **U-cap**: 7 urgent items → 5 release now and 2 next batch, ranked by priority, flag and age.
- **U-similarity**: "Fix: retry login on rare DNS error" vs "Retry login when DNS fails (rare)" ≥ 0.7; unrelated titles < 0.7; stop words ignored.
- **U-gate**: level × reserved (tag, title, delegated, hard-never) × the owner's own × verdict × class mode × corrected × kept, against the expected outcome. Hands-on is always `suggested`. Hard-never is `with_owner` even when delegated. The owner's own with release now → `act`, with drop → `with_owner`.
- **U-operator-gate** (revised): `operatorGate` returns `act` for `release_backlog` at every level, including Hands-on; hard-never and reserved still come first. The existing `operatorGate` unit cases for `release_backlog → report` are updated.
- **U-render**: `renderTriageLines` per verdict and state, and the empty state. `renderOperatorSection` prints the triage children and the `in_progress` wording.

**Server integration**, `apps/server/test/backlog-triage.test.ts` (with `helpers/ceo.ts`, `appoint`, `keepOnline`, the test clock and `services.signals.run()` as in `ceo-operator-backlog.test.ts`):

- **Seed:** Ada active at **Check-ins**, a BA hired, project PAW. Open items:
  - (a) high, agent;
  - (b) normal, agent;
  - (c) low, agent;
  - (d) "Retry login on rare DNS error", agent, which repeats a **dropped** item (e) with a reason;
  - (f) a rare case that repeats a **done** card;
  - (g) tagged `billing` (reserved);
  - (h) an owner-written item that the rule would park (low);
  - (i) linked to a live card;
  - (j) a duplicate wording of (b).
- **Mark a release:** insert a `release_ships` row and append `ReleaseTagged` (so `tagged_at` is set). Move the clock 31 minutes and run the sweep (GWP-420 operator step).
- **IT-1 asserts:**
  - one verdict per open item;
  - (a) → card (`BacklogItemSent`, a draft card and a BA task);
  - (b) → next batch;
  - (c) → park;
  - (d) → dropped, with `drop_reason` naming (e) and `dropped_by='ceo'`;
  - (f) → dropped, "already fixed";
  - (g) and (h) → `with_owner`, on **one** `backlog_triage` Desk item, not acted;
  - (i) → park, "<ref> will close it";
  - (j) → drop as a duplicate;
  - the operator row is `acted` (or `in_progress` then `acted`), key `backlog:release:<shipId>`;
  - no `InvolvementDecisionTaken` for the triage acts (A7).
  - **Second pass** (clock +6 min): no new event, card or Desk item.
- **IT-2, next release:** a second `ReleaseTagged` later. (b) → release now (waited a batch). (c) → still parked. A re-added rare item like (d) → drop. Nothing rare is released.
- **IT-3, owner answers:** `o1` → (g) and (h) are applied as the owner (dropped with the reason, `owner_decided`). Then a new release and `o2` on a new bundle → `owner_kept`. The next run does not ask again for the unchanged kept items.
- **IT-3b, levels:** at Hands-on (and with no involvement block), every verdict is `suggested`, with no card, no drop and no Desk item. With `backlog.manage` set to `recommend`, park, drop and next batch are `with_owner` and no `ceo_recommendation` Desk item is raised.
- **IT-3c, undo then re-triage** (revised, A3): undo Ada's drop of (d) → open again (`BacklogItemReopened`). The next run gives (d) `with_owner` ("you undid my last action on it"), not a second drop.
- **IT-4, report:** `postCeoReport` and the fallback contain the triage lines under "## What I did"; `data.ceo.operator` has the `release_backlog` entry with its `triage` children; "Decided for you" lists no triage entry.
- **IT-5, limits:** 30 drops with `maxActionsPerHour` lowered to 5. Some are `pending` after pass 1 and the operator row is `in_progress`. They complete over later passes with no duplicate drop, the row is not closed in between, and the run completes.
- **IT-7, sweep trigger:** 15 untriaged items and no run for 7 days → one `sweep:` run.
- `ceo-operator-backlog.test.ts` is rewritten (5.8): a `committed` row with no tag starts no run.

**Regression** (run per file): `backlog.test.ts`, `backlog-links.test.ts`, `ceo-report-front-door.test.ts`, `ceo-actions*` (`backlog-update` and `backlog-send`), `release-ship.test.ts`, `ceo-operator*.test.ts`, `ceo-decided-mail.test.ts`, and the desk answer tests (`desk*.test.ts`).

**Web**, `apps/web/src/pages/Backlog.test.tsx` and `apps/web/src/test/desk-ceo.test.tsx`:

- **W-1**: a dropped item shows "Dropped by Ada: <reason>". A parked item shows the badge and its reason. The chips filter. The drop dialog sends the reason.
- **W-2**: the report shows the triage group under "What I did".

**E2E (tester, new spec):** after a release, the owner sees the triage in Ada's report on the Desk. No existing spec changes, so no `aom e2e-change`. Browser E2E has been waived in agent shifts before (ledger GWP-254, GWP-253): say so if it cannot run.

## 8. Risks

1. **The rule is coarse.** An item could be parked or dropped that judgment would release. Mitigations: every verdict carries its reason and is on the Backlog page and in the report. Ada's drop is undoable. The owner's own items are never parked or dropped by Ada. An undo sends Ada's next verdict on that item to the owner.
2. **Repeat matching gives false positives** (two different bugs with similar titles). The threshold is 0.7 on normalised tokens. A repeat of a **fixed, non-rare** item is only parked, never dropped. Only repeats of **dropped** items and rare repeats of fixed items are dropped.
3. **The reserved word list** may miss a reserved item or catch a harmless one. It is conservative, the owner can tag `owner`, and it is one exported list that is easy to extend.
4. **Same files as GWP-421 and GWP-419** (`ceo/operator.ts`, `ceo/operator-log.ts`, `DeskCeo.tsx`, `engine.ts`). Merge the main branch first.
5. **Hourly action limit.** A big backlog takes several passes. It is visible (`pending`, "in progress" in the report), and nothing is lost or doubled. `detectTriageNeeds` keeps an open run's key alive, so `closeCleared` does not close its row.
6. **Migration number clash.** Take the next free number at build time (base highest: 3065).

## 9. Out of scope

- A new backlog status.
- A guard in `aom backlog suggest` against agents re-suggesting dropped rare cases. Triage drops such repeats anyway. A guard at suggestion time would change agent-facing behaviour and belongs in its own card if wanted.
- Releasing next-batch items on a schedule other than the next triage run.
- `ceo/shift.ts` and `loop-breaker.ts` (section 2).
- **Writing triage verdicts into decision memory** (revised, A3). GWP-421 has not landed. When it lands, its builder records a memory per acted verdict (`sourceRef triage:<runKey>:<item>`) and can extend gate rule 6 with its correction lookup. Requirement 5 allows this order ("in memory, when card 2/3 has landed").

## 10. Card Brief (for the builder)

See the `aom brief` text. In short: the shared pure rule and gate first, with all unit tests. Then the events, migration and projection. Then the run and the GWP-420 hook. Then the Desk bundle and answer. Then the report and the web. The traps:

- the rule order;
- one verdict per (item, run) and one Desk item per run;
- `releaseBatch` is not a release;
- `loopParkSubject` is not used;
- never park or drop the owner's own or a reserved item without the owner;
- Hands-on only suggests;
- `backlog-send` reports a failed intake in `result.results`, not as a refusal;
- an unfinished run must stay detected, or `closeCleared` closes its operator row;
- no `InvolvementDecisionTaken` and no memory calls for triage.

## 11. Assumptions about dependencies (as reviewed on 2026-12-22)

| # | Assumption | Dependency | Status |
| --- | --- | --- | --- |
| A1 | GWP-420 lands `operatorStep`, `ceo_operator_log`, the `release_backlog` kind with its report-only gate rule, `carryOut`, `actAsAda`, the level and the "## What I did" section with `data.ceo.operator`. | GWP-420 | Holds. Naming adjusted: `involvementOf(...).level`, `actAsAda` exported and generalised, detection replaced (section 0, 5.8). |
| A2 | GWP-420's operator row can take a new outcome `in_progress` that is re-run on the next pass, with no cool-down. | GWP-420 | Holds (no CHECK; not in the skip list). Needs the key kept alive and the act count (5.8). |
| A3 | GWP-421 lands `recordDecisionIn` and `correctedSituation`, and the engine records decision memory for loop-origin `runAction` calls. | GWP-421 | **Does not hold.** No memory calls. Gate rule 6 reads undone `ceo_actions` on the item. Memory is a GWP-421 follow-up (section 9). |
| A4 | GWP-416's overlay leaves `backlog.manage` and `card.create_via_ba` at their stored mode, and never holds a `backlog_triage` question for Ada. | GWP-416 | Holds. |
| A5 | The level is `hands_on` when the involvement policy is absent (GW2-07 7.3). | GWP-416 | Holds (`involvementOf`). |
| A6 | `actAsAda`'s origin is accepted by `runAction` for `backlog-update` and `backlog-send` with no owner turn. | GWP-420 | Holds. Send failures come back in `result.results` (5.5). |
| A7 | GWP-419 skips what "What I did" lists through `operatorSubjectsOfPeriod`. | GWP-419 | **Mechanism does not hold** (unused). The outcome still holds because triage writes no `InvolvementDecisionTaken`. No filter is added. |
