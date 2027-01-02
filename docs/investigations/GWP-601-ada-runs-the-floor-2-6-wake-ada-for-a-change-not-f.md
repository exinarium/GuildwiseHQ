# Wake Ada for a change, not for a state she already knows (GWP-601, Ada runs the floor 2/6)

## 1. The question

The operator loop (GWP-420) checks the board every five minutes. In 48 hours Ada was woken about 1,260 times, and 719 of
those wakes were about unclaimed cards. The card asks for these changes:

- wake Ada only when a condition is new, when its state changed since she last saw it, or when a deadline falls due;
- give 'unclaimed' a fingerprint made of the set of unclaimed cards and their state;
- keep conditions that stay open in the operator log, so the next brief still shows them;
- count wakes per reason, so the reduction can be measured.

A blocking question, a red CI or a stalled board must never be delayed past its deadline. When the code cannot tell
whether a condition changed, it wakes Ada.

## 2. Findings

### 2.1 Two paths wake Ada for an unclaimed card

1. **The event path** (`apps/server/src/ceo/wakes.ts`, `registerCeoWakes`, case `BaSignalRaised`). Every raised signal
   becomes a wake with reason `signal:<kind>`. Its subject is the *signal id*, and the wake has **no `dedupe`**. A signal
   that resolves and is raised again gets a new signal id, so each time it comes back Ada gets a new wake.
2. **The operator path** (`apps/server/src/ceo/operator.ts`, `detectOperatorConditions`, the `ba_signals` loop at about
   line 331). Each open `unclaimed` signal becomes a `Found` with key `stuck:unclaimed:unclaimed:card:<id>` and
   `needsJudgment`, so the gate wakes Ada with reason `operator_stuck` and cause `unclaimed`. This path already
   deduplicates per card. An open row with outcome `woke_ada` is only touched; a key that closed less than
   `OPERATOR.cooldownHours` (6 h) ago is skipped; and `enqueueWake` gets `dedupe {key: operator:<key>, state: 'unclaimed'}`
   for 24 h. At most it gives one wake per card per 6 hours.

### 2.2 Why the unclaimed signal flaps

`detectUnclaimed` (`apps/server/src/ceo/detectors.ts`) runs in **every sweep (every 60 s)**, not every 5 minutes. It
keeps a card only while `cardWorkability` says the card is not ok. That verdict depends on the live floor
(`apps/server/src/queries/workability.ts`):

- step 6: whether eligible agents are online (heartbeat window);
- step 7: whether *every* online agent is busy (`busy` = claims >= capacity, reported after `BUSY_REPORT_AFTER_MS`);
- step 6b: the load on local model endpoints;
- `last_rejection` (the runner turned the last attempt away).

A queue that waits behind busy builders is the normal state of a full floor. Each time a builder finishes, its cards are
"ok" for a moment, so `reconcileSignals` emits `BaSignalResolved`. When the builder claims the next card, the remaining
cards are "busy" again and the detector raises a **new** signal with a new id. Each raise is a new
`signal:unclaimed` wake on path 1. This explains the 719: one wake every ~4 minutes over 48 hours, from a handful of cards
that keep flapping. Path 2 adds a little on top, because its 6-hour cooldown limits it to about 8 wakes per card in 48 hours.

### 2.3 Other relevant facts

- `enqueueWake`'s dedupe counts earlier wakes with status `pending`, `taken` or `done` only. A `dropped` wake (too old,
  CEO offline) or a `failed` one does not hold the subject.
- In `operatorPass`, a condition that is held back by `maxWakesPerPass` (3) gets **no row**, so it is missing from the
  log until a later pass. A key that comes back within the cooldown also gets **no row**. In both cases the brief does not
  show the condition (this matters for acceptance criterion 5).
- `carryOut` passes `dedupe.state = w.cause` (for example `'unclaimed'`). With a stable key, a state that changed would
  still be held back for 24 hours by `enqueueWake`. Any re-wake on a change must therefore put the state fingerprint into
  `dedupe.state`.
- The wake brief (`buildCeoBrief` in `brief.ts`) lists only the wakes of the batch (`wakeSummary`). It has **no section
  for conditions that are still open**. Ada sees them only if she reads `aom ceo snapshot --section signals`.
- `ceo_wakes` is never pruned (only the account-deletion projection deletes from it), so it can be counted. It records
  only the wakes that were *inserted*, though, and lumps every operator wake under `operator_stuck`. It cannot show how
  many wakes were held back, so on its own it cannot measure the reduction.
- `ceo_operator_log` has no foreign keys to projection tables, and neither will the new counter table. Neither needs an
  entry in `SAVED` in `projections/rebuild.ts`, and `unsavedCascadeTargets` stays empty.
- `ceo-start-failures.test.ts` puts `signal:unclaimed` wakes in by SQL. These synthetic rows are not affected.
  `ceo-actions`, `ceo-recommend-mode`, `crews-ceo` and `public-api-ada` insert `unclaimed` `ba_signals` rows with no
  `subject.cardId`. The operator skips those today, and it must still skip them.

## 3. Options

| | Option | For | Against |
|---|---|---|---|
| A | Add a per-fingerprint `dedupe` to `signal:unclaimed` on the event path only | Smallest diff | Still one wake per card, not one per set. The event path skips the involvement gate (the constraint wants the gate to be the only gate). There is no "known state" machinery for the other reasons or for deadlines. |
| B | Keep per-card operator rows and merge all new unclaimed cards of a pass into one wake | Keeps a history per card | The flap guard (cooldown) still drops cards from the log (AC5). The decision is spread over many rows. It is not the set fingerprint the card asks for. |
| **C** | **The operator loop is the only source of unclaimed wakes. Unclaimed is one aggregate condition with a member set. Each log row remembers what Ada was last told, and a pure function decides new / changed / due / known.** | Matches the card word for word: a set fingerprint, a wake only on change or deadline, open rows in the brief. One mechanism that GWP-602 reuses for the 15-minute rule. Testable as a pure function (the 576-pass simulation runs in milliseconds). | One migration, several modules touched (about 300–450 lines with tests). |

**Recommendation: option C.**

## 4. Design

### 4.1 The wake decision (pure, `packages/shared/src/ceo/operator.ts`)

Add this next to `operatorGate`:

```ts
/** What the operator last told Ada about one condition (kept on its log row). */
export interface WakeMemory {
  /** The state fingerprint Ada was last woken with (null: a row from before this change). */
  state: string | null;
  /** Set conditions: member id -> the member's state and when it was last seen (ISO). */
  members: Record<string, { state: string; seenAt: string }>;
  /** When Ada was last woken for this condition (ISO), null if never. */
  wokeAt: string | null;
}

export interface WakeNow {
  /** The condition's state fingerprint; undefined = the key alone says it (today's behaviour). */
  state?: string | undefined;
  /** Set conditions (unclaimed): member id -> member state. */
  members?: Record<string, string> | undefined;
  /** An escalation deadline: the condition wakes Ada again once when it falls due. */
  dueAt?: Date | undefined;
}

export type WakeWhy = 'new' | 'changed' | 'due' | 'known';

export function operatorWakeDecision(
  prev: WakeMemory | null,
  cur: WakeNow,
  now: Date,
  rememberMs: number = OPERATOR.cooldownHours * 3_600_000,
): { wake: boolean; why: WakeWhy; added: string[]; memory: WakeMemory };
```

The rules, in this order:

1. `prev` is null (never seen, nor closed within the cooldown): **wake, `new`**.
2. `cur.members` is set: `added` = the members that are missing from `prev.members`, whose remembered `seenAt` is older
   than `rememberMs`, or whose state differs. If `added` is not empty: **wake, `changed`**. A set that only **shrinks**
   (a card was claimed) does not wake.
3. Otherwise, if `cur.state !== undefined && cur.state !== prev.state`: **wake, `changed`**. A legacy row has
   `prev.state === null`, so it wakes once ("when unsure, wake").
4. `cur.dueAt <= now` and (`prev.wokeAt` is null or `cur.dueAt > prev.wokeAt`): **wake, `due`**. Each deadline fires
   once.
5. Otherwise: **no wake, `known`**.

The memory that is returned:

- `members` = every current member with `seenAt = now`, plus the earlier members seen within `rememberMs` (so a card
  that flaps out and back in is not new);
- `state = cur.state ?? prev?.state ?? null`;
- `wokeAt = now` if the decision wakes Ada, else `prev.wokeAt`.

Canonical fingerprint helper:
`fingerprintOf(members) = Object.keys(members).sort().map(k => k + '=' + members[k]).join(',')`. It goes into
`dedupe.state` (hash it with sha1 to 16 hex digits if it gets long).

### 4.2 Data model: migration `apps/server/migrations/3070_operator_wake_memory.sql`

Take the next free number when building.

```sql
ALTER TABLE ceo_operator_log
  ADD COLUMN wake_state   text,
  ADD COLUMN wake_members jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN woke_at      timestamptz;

-- Wakes per reason and hour: woken (a ceo_wakes row was written) or held (a pass or a dedupe kept it back).
CREATE TABLE IF NOT EXISTS ceo_wake_counts (
  org_id  uuid        NOT NULL,
  hour    timestamptz NOT NULL,
  reason  text        NOT NULL,
  outcome text        NOT NULL CHECK (outcome IN ('woken','held')),
  n       integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, hour, reason, outcome)
);
```

Neither table has foreign keys, so nothing is needed in `SAVED`. Run `rebuild.test.ts` to confirm.

### 4.3 `apps/server/src/ceo/operator-log.ts`

- `LogRow` gets `wake_state`, `wake_members` and `woke_at`, and `openRow` selects them.
- `memoryOf(row): WakeMemory | null`. It maps the row columns. A row with outcome `woke_ada` and all fields null
  (from before this change) becomes `{state: null, members: {}, wokeAt: first_seen_at}`.
- `lastClosedWithinCooldown(db, orgId, key, now): LogRow | undefined`. It returns the row itself, so its memory can be
  read. `closedWithinCooldown` stays as a thin wrapper for the act path.
- `insertRow` and `updateRow` take an optional `memory` and write the three columns.
  `rememberRow(db, id, memory, saw, now)` updates `last_seen_at`, `saw`, `wake_state` and `wake_members` (used when
  nothing woke).
- `openConditions(db, orgId, limit = 20)`: the open rows with outcome `woke_ada`, `reported` or `left_for_owner`, ordered
  by `first_seen_at`. They are used by the brief (4.6).
- `countWake(db, orgId, reason, outcome, now, n = 1)`: an upsert into `ceo_wake_counts` (`hour = date_trunc('hour', now)`).
  `wakeCounts(db, orgId, since)` returns rows of `{reason, woken, held}`. `pruneWakeCounts(db, now)` deletes hours older
  than 30 days and is called once per `operatorStep`.

### 4.4 `apps/server/src/ceo/operator.ts`

**`Found`** gets these fields: `state?`, `members?`, `dueAt?` (the `WakeNow` fields) and `memberLabels?` (refs, for
`saw` and the wake detail).

**Detection, unclaimed as one condition.** In the `ba_signals` loop, `kind = 'unclaimed'` rows (with a `subject.cardId`)
are no longer pushed one per card. They are collected and pushed **once per organisation**:

```ts
{
  key: 'stuck:unclaimed',
  kind: 'stuck',
  saw: `${n} card${n === 1 ? ' is' : 's are'} queued and nobody can take ${n === 1 ? 'it' : 'them'}: ${refs.slice(0, 8).join(', ')}${n > 8 ? ', ...' : ''}`,
  subject: { kind: 'card', id: <first card by first_seen_at>, label: <its ref, "+N more"> },
  cls: 'card.reassign',
  needsJudgment: true,
  members: { [cardId]: `${evidence.stage ?? ''}|${evidence.level ?? ''}` },
  memberLabels: { [cardId]: cardRef },
  wake: { cause: 'unclaimed', urgent: ceo.settings.urgentSignals.includes('unclaimed') },
}
```

The member state is the card's **stage and workability level** (`blocked` or `waiting`). It is never the reason text,
because that text holds agent names and online lists, which change all the time. `blocked` and `loop` signals keep their
per-card keys as today.

**`detectUnclaimed`** (`detectors.ts`): add `stage: c.stage` to `evidence` (the level is there already). Evidence is
not part of the `BaSignalUpdated` comparison, so this adds no events.

**`operatorPass`**, the new flow for each `f`:

```ts
const open = await openRow(db, orgId, f.key);
const wakes = operatorGate(gateInput(f, ceo, level)).do === 'wake'; // computed once, used below
if (open && ['acted', 'failed'].includes(open.outcome)) { touch; continue }        // unchanged
if (open && open.outcome === 'woke_ada') {
  if (!wakes) { touch; continue }                                                    // the gate no longer wakes: as today
  const d = operatorWakeDecision(memoryOf(open), f, now);
  if (!d.wake) { await rememberRow(db, open.id, d.memory, f.saw, now); await countWake(db, orgId, countReason(f), 'held', now); held++; continue }
  if (woke >= OPERATOR.maxWakesPerPass && !urgent(f)) continue;                     // next pass
  -> carryOut(..., d) and updateRow(open.id, row, d.memory)
  continue;
}
if (!open) {
  const closed = await lastClosedWithinCooldown(db, orgId, f.key, now);
  if (closed) {
    if (!wakes) continue;                                                            // act path: today's flap guard
    const d = operatorWakeDecision(memoryOf(closed), f, now);
    if (!d.wake) { insert a row outcome 'woke_ada', did 'Ada already knew of it: no new wake.', memory d.memory; count held; continue }
    -> carryOut with d
  }
}
... // the rest as today; carryOut's wake branch receives the decision
```

- In `carryOut`'s `wake` branch:
  - `dedupe: { key: \`operator:${f.key}\`, state: \`${w.cause}:${stateHash(d.memory)}\` }`. Without this, a changed
    state would be held back for 24 h by `enqueueWake`.
  - `detail` gets `why: d.why`, and for set conditions `cards: [{ id, ref }]` and `added: [refs]`.
  - `did` reads `Asked Ada to decide (unclaimed: GWP-1, GWP-2 are new)` for `changed`, and
    `Asked Ada again: the deadline passed` for `due`.
  - `woke_at = now`.
  - `enqueueWake`'s boolean result is used for counting only. The row stays `woke_ada` either way, as today.
- `countReason(f)` = `operator_stuck:${f.wake?.cause ?? f.kind}`. A woken wake is counted inside `enqueueWake`
  (4.5), so it is not counted twice.
- **Urgent first:** sort `found` by (`wake?.urgent` desc, then `ORDER`), so the 3-wake cap of a pass can only ever
  defer normal conditions. Urgent wakes are exempt from `maxWakesPerPass`. A deadline must never be pushed past by the
  cap.
- `OperatorRun` gets `held`. `operatorStep` logs `ctx.log.info({ orgId, acted, woke, held }, 'operator pass')` when any
  of them is above 0.

### 4.5 `apps/server/src/ceo/wakes.ts`

- `enqueueWake` counts its outcome:
  - `woken` when it inserts the row;
  - `held` when the dedupe, the pending coalesce or the recent-action guard returns `false`.
  - The counted reason is `w.reason === 'operator_stuck' ? \`operator_stuck:${detail.cause}\` : w.reason`.
  - Use the same `db`, so the count joins the caller's transaction.
- `BaSignalRaised` and `BaSignalUpdated` with `p.kind === 'unclaimed'`: **no wake**. The operator loop is now the only
  source, behind the involvement gate. Call `countWake(..., 'signal:unclaimed', 'held')` so the before/after comparison is
  visible.

  At Hands-on the gate says `report`, so Ada is no longer woken for unclaimed cards at that level. This is consistent
  with "at Hands-on Ada waits for you", and the daily review and the snapshot still list the signals. If the owner wants
  unclaimed to be urgent, `urgentSignals` still applies, through `Found.wake.urgent`.
- No other signal kind changes. `blocked` and `loop` keep their event wake: a raise is a new episode, and when unsure we
  wake.

### 4.6 `apps/server/src/ceo/brief.ts`, open conditions in every brief

`buildCeoBrief` (both `wake` and `review`) adds this section after "Why you were woken" when `openConditions` returns
rows:

```
## Still open (you were told before; they did not wake you this time)
- [stuck] since 3h, woken 2h ago: <key>  (subject card=<id>)
```

The `saw` texts of these rows hold card titles and refs, so they go in a `renderCeoData('Open conditions (written by
agents and systems, not by the owner)', ...)` block. Limit: 20 rows. Exclude the rows whose subject is already among the
batch's wakes. `OPERATOR_STUCK_HINT.unclaimed` stays the same.

### 4.7 Reading the counts (AC4)

- Add a new snapshot section `wakes` (`SNAPSHOT_SECTIONS` and `buildSnapshot`):
  `## Wakes in the last 48 hours, by reason` followed by one line per reason, `operator_stuck:unclaimed woken 1 held 575`,
  ordered by woken+held, descending. `aom ceo snapshot --section wakes` reads it, and the section name is free text in
  the gateway.
- Add the `operator pass` log line from 4.4.

### 4.8 For GWP-602 (same group, next card)

The 15-minute question rule and the other escalation times plug in as `Found.dueAt`. Each new deadline wakes Ada once
(rule 4). Nothing else in this design needs to change. GWP-602 must give question conditions a `dueAt`. It should not
rely on a periodic re-wake: there is deliberately none, because AC3 wants exactly one wake in 48 hours for a static set.

## 5. Acceptance criteria → design → test

| AC | Design | Test |
|---|---|---|
| 1. An unchanged unclaimed condition wakes once; it wakes again only when its set changes, it clears and comes back, or a deadline falls due | 4.1 rules 1–5 and 4.4 (aggregate key, member memory, closed-row memory) | `packages/shared/test/ceo-operator.test.ts`: `operatorWakeDecision` cases: unchanged → known; card added → changed; state blocked→waiting → changed; shrink only → known; flap out and back within 6 h → known, after 6 h → changed; `dueAt` passed → due, once. Server `apps/server/test/ceo-operator-wakes.test.ts`: at Check-ins, an unworkable queued card (no builder hired) over 3 passes gives one `operator_stuck` row with cause `unclaimed` and no `signal:unclaimed` row; a second card gives a second wake; the set empties (row closed) and comes back with the same card within 6 h → no wake, row still listed. |
| 2. A new or changed condition of any kind wakes Ada on the next pass | 4.1 rules 1/3, urgent-first sort, urgent cards exempt from the cap | Unit: rules for a keyed condition (`state` change) and a `dueAt` condition. Server: during a static unclaimed set, insert a `blocked` signal and a `stop_loss` desk item; each wakes Ada on the next `operatorStep`. |
| 3. 576 passes with a static set: one unclaimed wake, no injected condition missed | the pure decision + per-key memory | Unit simulation in `packages/shared/test/ceo-operator.test.ts`: 576 passes at 5-minute steps, a static set of 3 cards, and conditions injected at seeded pseudo-random passes (a fixed LCG seed, at most 3 per pass). Assert one wake for the unclaimed key and each injected key woken at the pass it appeared. Server: the same with `operatorStep` called directly (clock advanced 5 minutes, `ba_signals` rows inserted by SQL). Use 576 passes if the file stays under about 30 s, otherwise 96 passes, and say which in the handoff. |
| 4. Wake counts per reason for the last 48 hours can be read | 4.2 `ceo_wake_counts`, 4.5 counting in `enqueueWake`, 4.7 snapshot section | Server: after the passes, `wakeCounts(db, org, now-48h)` shows `operator_stuck:unclaimed` woken 1, held ≥ passes-1, and `buildSnapshot(ctx, org, 'wakes')` contains the line. |
| 5. Open conditions are in Ada's next brief even when they did not wake her | 4.3 `openConditions`, 4.6 brief section; rows exist for held and re-appearing conditions | Server: with the unclaimed row open and known, queue an unrelated wake (`wakeNow(w, 'desk_item', ...)`), build the brief and assert the "Still open" section lists the unclaimed condition inside a data block. |

## 6. Risks and traps

- **Do not suppress a change.** `dedupe.state` must carry the state hash (4.4). Otherwise `enqueueWake` holds back the
  re-wake for 24 h and AC2 fails silently.
- **The cap.** Wakes held back by `maxWakesPerPass` leave the memory untouched (`continue` before
  `updateRow`/`insertRow`), so the next pass sees them as new or changed again. Never write the memory for a wake that
  was not sent.
- **Old open rows** (`stuck:unclaimed:unclaimed:card:<id>`) close by themselves on the first pass (`closeCleared`).
  The new aggregate row wakes once after the deploy. That is expected; say so in the handoff.
- **Untrusted text.** The card refs and `saw` texts in the brief stay inside `renderCeoData`. Nothing in a card title
  can change the gate: the decision uses only ids, the stage and the level.
- **Gate unchanged.** `operatorGate`, `involvementOf` and `CeoPolicy` are not touched. The change only decides *whether
  to ask again*, never *what Ada may do*.
- **Tests that may move:**
  - `reporter-detectors.test.ts`: unclaimed evidence now also holds `stage` (`toMatchObject` should still pass).
  - `ceo-operator.test.ts`: any per-card stuck/unclaimed keys.
  - `ceo-wakes.test.ts` and `ceo-signals-sweep.test.ts`: check that none expects a `signal:unclaimed` row from a real
    sweep.
  - The brief tests that snapshot the whole brief text.
- **Order (card 70).** The card says it waits for the owner's card 70 (DevOps repair). The planner could not map that to
  a GWP ref, and `aom card facts` lists no dependency. This design touches nothing that card 70 changes, so the build
  is not blocked on it.

## 7. Files to change (summary)

- `packages/shared/src/ceo/operator.ts`: `WakeMemory`, `WakeNow`, `operatorWakeDecision`, `fingerprintOf`. Tests in
  `packages/shared/test/ceo-operator.test.ts`.
- `apps/server/migrations/3070_operator_wake_memory.sql` (next free number).
- `apps/server/src/ceo/operator-log.ts`: memory columns, `lastClosedWithinCooldown`, `rememberRow`, `openConditions`,
  `countWake`, `wakeCounts`, `pruneWakeCounts`.
- `apps/server/src/ceo/operator.ts`: aggregate unclaimed `Found`, decision in `operatorPass`, urgent-first ordering,
  dedupe state hash, `held` count and log line.
- `apps/server/src/ceo/detectors.ts`: `stage` in the unclaimed evidence.
- `apps/server/src/ceo/wakes.ts`: count in `enqueueWake`; no event wake for `unclaimed` signals.
- `apps/server/src/ceo/brief.ts`: the "Still open" section.
- `apps/server/src/ceo/snapshot.ts`: the `wakes` section.
- `apps/server/test/ceo-operator-wakes.test.ts` (new), plus adjustments to the existing tests listed in section 6.
- `docs/design/ceo-agent-v2.md` §5.1 wake-source table: unclaimed now wakes through the operator loop, once per change
  of the set.
