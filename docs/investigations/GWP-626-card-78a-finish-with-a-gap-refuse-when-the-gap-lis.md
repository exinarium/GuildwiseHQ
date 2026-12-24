# GWP-626 (Card 78a): finish with a gap, repairs from the 24 December review (backlog 0dce546a)

## 1. The question

Backlog item 0dce546a lists the review findings on "finish with a gap" (GWP-604). The CEO supplied its text on the card:

1. `execute` of `finish-with-gap` pairs the gaps with the locked Desk item's missing list by index, without checking it is
   still the list `prepare` checked. A `DeskItemUpdated` rewrite in between could finish an item with no gap rule.
   Compare the gap key and refuse if it changed.
2. When the owner accepts Ada's recommendation, record it as decided by the owner (`env.acceptedFrom`, as `actions12`
   does).
3. `raisedAt` uses the item's `created_at`, which does not move on a rewrite. The check-run rule "finished after the gap
   item" should use the time of the last rewrite.
4. `placeGapSection` keeps an Ada-written `## Finished with a gap` heading and drops the server list. It should replace
   it.
5. Tests: non-fallback `postCeoReport` placement, the owner accepting a recommendation, two cards finished with gaps in
   one report.
6. Design 4.7/4.8 prompt text for `not_run` and the `security`/`neverRan` checklist flags is not built.
7. (GWP-593, Card 69: wire `ctx.services.checkRuns`, run ids within 64 characters.) **Not this card**: the card covers
   points 1 to 6 only.

The card adds that the refusal must hold on **every** path that finishes with a gap (the CEO action and the owner's
Desk path), and that nothing is finished, merged or recorded when the list changed.

## 2. Findings: what development has (base `ea549ab1b`)

| Point | On development? | Evidence |
| --- | --- | --- |
| 1 | **No.** | `apps/server/src/ceo/actions14.ts:67-99` checks `p.gaps` against `item.data.missing` read in `prepare`. `execute` (`:107-118`) locks the item again and calls `resolveRequirementGapIn`, which reads `missing` from the locked row (`finalize.ts:870`) and pairs `decider.gaps[i]` by index (`:916`). Nothing compares the two lists. The owner path (`commands/desk.ts:595-600`) passes no list at all, and the web sends only `{resolution:'approved'}` (`apps/web/src/pages/Desk.tsx:1606-1615`). |
| 2 | **No.** | `actions14.ts:113-125` always passes `{kind:'ceo', ...}` and closes the item with `by: ceoBy(env)`. `actions12.ts:93`, `:150`, `:229` show the pattern (`env.acceptedFrom` means the owner decides). |
| 3 | **No.** | `actions14.ts:82`: `raisedAt: new Date(item.created_at)`. The rewrite (`finalize.ts:439-460`) emits `DeskItemUpdated`, whose projection (`projections/desk.ts:247-253`) changes `data` and `updated_at` but not `created_at`. |
| 4 | **No.** | `apps/server/src/ceo/report.ts:74-77`: `if (/^## Finished with a gap\b/m.test(report)) return report;`. |
| 5 | **No.** | `apps/server/test/ceo-finish-with-gap.test.ts` has one report test (empty day, `:345`). None posts a non-fallback report, accepts a recommendation or reports two cards. |
| 6 | **Partly.** | Built: `criterionStatus` and `neverRan` in `apps/runner/src/review/run.ts:203-232`. Not built: the reviewer instruction still says `status is met, not_met or unclear` (`apps/runner/src/review/instructions.ts:40`). The checklist JSON format in the reviewer (`packages/shared/src/roles/builtin.ts:83`) and BA (`:197`) prompts and the CLI hint (`apps/runner/src/aom/aom-cli.ts:698`) do not mention `security` / `neverRan`. |

None of points 1 to 6 is fully done on development, so every point gets a commit.

### 2.1 Where the list can change under a decision

- `requirementGapEvents` (`finalize.ts:421`) reuses an open requirement-gap item when finalize runs again. If the
  identity `gapKey(missing)` (`finalize.ts:413`: kind, text, verdict and reason per item) differs, it rewrites title, body
  and `data.missing` with `DeskItemUpdated`.
- **CEO, decide mode:** `prepare` and `execute` run in one call, seconds apart. A finalize in between rewrites the list.
- **CEO, recommend mode:** the recommendation stores the call's params (`engine.ts:426`, `ceo_actions.params` via the
  audit event). The owner presses "Do it" hours later. `acceptRecommendation` (`ceo/accept.ts:35`) re-runs the action
  with the **stored** params, so `prepare` checks Ada's old, index-based gaps against **today's** list. If the length
  matches, her reason for old item 2 is recorded against a different item 2. This is the worst case, and the fingerprint
  must travel **in the params**.
- **Owner on the Desk:** the person reads the body, then presses "Finish anyway". A rewrite in between makes the owner
  agree to, and file follow-ups for, a list they never saw.

### 2.2 Every entry point that can finish a requirement gap

| Entry | Path | Today |
| --- | --- | --- |
| Web Desk "Finish anyway" and "Go with Ada's recommendation" | `POST /api/desk/:id/resolve` → `resolveDeskItem` → `closeItem` → `resolveRequirementGapIn` | No list check |
| `POST /api/desk/:id/decide` (choice `approved`) | `desk/decide.ts` `carryOut` → the resolve route | No list check |
| Push "approve" (link token, held direct answers) | `push/desk-actions.ts:302`, `push/direct-answers.ts:400` → `resolveDeskItem` | Refused by level in practice (merge level), but not by a list rule |
| Public API `desk.resolve` | `routes/public-api/desk-writes.ts:108` | Keys are refused for this item (owner-kept matter, `public-api/never.ts`), but not by a list rule |
| CEO `finish-with-gap`, decided or accepted | `actions14.ts` → `resolveRequirementGapIn` | No list check |

All of them meet in **`resolveRequirementGapIn`** (`finalize.ts:851`), inside the caller's transaction and after the
Desk item row is locked. That is the one place the check must live, so that it holds for every path by construction.

## 3. Options for point 1 (the main point)

| Option | For | Against |
| --- | --- | --- |
| A. Compare only inside the CEO action (`prepare` key vs. `execute` key) | Small | Misses the owner path and the accept-later case (`prepare` re-runs against the new list). Fails AC "every entry point" |
| B. Compare timestamps (`updated_at` of the item) | Easy to send | The card forbids wall-clock alone. `updated_at` also moves on unrelated events (Ada's annotation `projections/ceo.ts:315`, escalation), so it gives false refusals |
| **C. A fingerprint of the list (`gapListKey`) that the decider sends with the decision. `resolveRequirementGapIn` compares it with the locked row's list and refuses on a mismatch (recommended)** | One check for all paths. Compares the list itself. Works for accept-later because the key is stored in the params. Small wire change (one optional field) | Clients must send the key. A client that sends none is refused on "Finish anyway" (see 4.1, decision D1) |

The fingerprint reuses the identity that already decides a rewrite (`gapKey`), so "the list changed" means the same
thing in both places: a gap added, removed, reordered, or its kind, text, verdict or reason changed.

## 4. Design

Six commits, one per point, in this order: 1, 2, 3, 4, 5, 6. Each has its own test.

### 4.1 Point 1: refuse when the gap list changed (all paths)

**Shared (`packages/shared/src/ceo/gap-finish.ts`).** Two refusal texts:

```ts
export const GAP_LIST_CHANGED =
  'the gap list changed since it was checked (a gap was added, removed or changed): nothing was finished; look at the list again and decide on the new one';
export const GAP_LIST_UNCONFIRMED =
  'this decision does not say which gap list it was taken on: nothing was finished; reload the item, look at the list again and decide';
```

**Server key (`apps/server/src/commands/finalize.ts`).** Replace the private `gapKey` with an exported
`gapListKey(missing)`. Its input is the same as `gapKey`'s today, hashed so it is short enough for a URL or CLI flag:

```ts
/** Identity of a missing list: a gap added, removed, reordered or reworded gives another key. */
export function gapListKey(missing: readonly ChecklistItem[]): string {
  const id = JSON.stringify(missing.map((m) => [m.kind, m.text, m.verdict, m.reason]));
  return createHash('sha256').update(id).digest('hex').slice(0, 24);
}
export const gapListOf = (item: Row): ChecklistItem[] =>
  ((item.data as { missing?: ChecklistItem[] } | null)?.missing ?? []) as ChecklistItem[];
```

`requirementGapEvents` uses `gapListKey(before) !== gapListKey(missing)` for its `changed` test. This keeps today's
behaviour. The key is **computed, never stored**, so older items work without a migration.

**The one check (`resolveRequirementGapIn`).** Add a required argument `expectedListKey: string | null` (after `note`,
before `decider`). Order inside the function:

1. Card no longer held by this item → `return null` (unchanged, idempotent).
2. `resolution === 'rejected'` → keep open (unchanged; no key needed, since keeping open is always safe).
3. `approved`: `if (!expectedListKey) throw conflict('gap_list_unconfirmed', GAP_LIST_UNCONFIRMED)`;
   `if (expectedListKey !== gapListKey(gapListOf(item))) throw conflict('gap_list_changed', GAP_LIST_CHANGED)`.
   `item` is the row the caller locked `FOR UPDATE`. The `DeskItemUpdated` projection waits on that lock, so the list
   cannot change under the check.
4. Everything else as today (follow-ups, `RequirementGapAccepted`, landing checks, `finalizeTail`).

The throw rolls the whole transaction back: no backlog item, no `RequirementGapAccepted` (so no `card_gap_finishes` row),
no `FinalizeRequested`, and the Desk item stays open. Do the check before the first `addBacklogItemIn`, not after.

**Owner path.**
- `packages/shared/src/api/desk.ts`: `ResolveDeskItemRequestSchema` and `DecideDeskItemRequestSchema` get
  `gapListKey: z.string().min(8).max(80).optional()`. `DeskItemDtoSchema.data` gets `gapListKey: z.string().max(80).optional()`
  with a doc comment. All are optional, so older clients still parse.
- `apps/server/src/queries/desk.ts` (the `data` block near `:390-470`): for `subkind === 'requirement_gap'`, set
  `data.gapListKey = gapListKey(gapListOf(r))`. Add `requirement_gap` to the condition that builds `data`. Body and
  key come from the same row read, so the key is the key of the list shown.
- `commands/desk.ts`: `CloseOptions.gapListKey?`. `resolveDeskItem` passes `req.gapListKey`. The requirement-gap branch
  (`:595-600`) calls `resolveRequirementGapIn(ctx, tx, user, item, resolution, note, opts.gapListKey ?? null)`.
- `desk/decide.ts` `carryOut` case `resolve`: pass `...(req.gapListKey ? { gapListKey: req.gapListKey } : {})` (thread
  `req` or the key into `carryOut`).
- Push, the CEO turn confirm and the public API pass no key. They are refused on `approved` with `GAP_LIST_UNCONFIRMED`.
  For push and the public API this is already the practical outcome (level and key rules). It is now also a hard rule.
- **D1 (decided here, fail-closed):** an owner "Finish anyway" without a key is refused, not accepted as before.
  Reason: the card says the refusal must hold on every path. The web always sends the key, and a stale tab gets a
  clear "reload" message. The alternative (accept without a key) would leave every keyless client unprotected.

**Web (`apps/web/src/pages/Desk.tsx`, `ResolveButtons`).** `approve()` adds
`...(item.subkind === 'requirement_gap' && item.data?.gapListKey ? { gapListKey: item.data.gapListKey } : {})`.
"Go with Ada's recommendation" uses the same `approve`. In `onError`, when the error is an `ApiError` with code
`gap_list_changed` or `gap_list_unconfirmed`, invalidate `['desk']` (and `['card']`) so the new list shows at once. The
existing toast and `ErrorBox` show the message. "Keep it open" is unchanged.

**CEO path (`apps/server/src/ceo/actions14.ts`, `packages/shared/src/ceo/ipc.ts`).**
- `FinishWithGapParamsSchema` (strict) gets `listKey: z.string().trim().min(8).max(80).optional()`.
- **Engine hook (`ceo/types.ts`, `ceo/engine.ts`).** Add `Prepared.pinParams?: Record<string, unknown>`: "values
  `prepare` adds to the call's params before it is recorded (the recommendation and the audit store them, an accept
  re-runs with them)". In `runAction`, right after `const prepared = await def.prepare(env, params)` (`engine.ts:569`):
  `if (prepared.pinParams) Object.assign(params, prepared.pinParams);`. `call.params` is the same object, so the
  audit event (`ceo_actions.params`) and the recommendation item (`data.params`) carry it. The idempotency key was
  computed earlier and does not change.
- `prepare`, `decision === 'finish'`, before `gapFinishRefusal`:
  ```ts
  const listKey = gapListKey(missing);
  if (p.listKey && p.listKey !== listKey) return { ...base, refuse: GAP_LIST_CHANGED };
  if (!p.listKey && env.acceptedFrom) return { ...base, refuse: GAP_LIST_UNCONFIRMED }; // a recommendation recorded before this check
  ...
  return { ...routed, ...(p.listKey ? {} : { pinParams: { listKey } }), data: { item, gaps, listKey } };
  ```
- `execute` passes `(pr.data?.listKey as string | undefined) ?? null` as `expectedListKey` (only for `finish`).
  The `conflict` thrown inside `withAppendTx` rolls back. The engine turns the `HttpError` into an audited refusal
  (`engine.ts:810-819`, `auditRefusals: true`), and accept tells the owner "Could not do what you accepted: ..."
  (`accept.ts:51-57`).
- **Ada sees the key.** `ceo/gateway.ts` `show` for `desk-item`: when `subkind === 'requirement_gap'`, add
  ` gap_list=<gapListKey>` to the first line. `packages/shared/src/prompt/ceo.ts:26`: add
  `--list-key <gap_list from aom ceo show desk-item>` to the `finish-with-gap` line, with "the call is refused when the
  list changed since you read it". When she omits it, the server pins the list at her call (still safe for execute
  and accept). With it, the check also covers the gap between her reading and her call.

**Tests (point 1).**
- `apps/server/test/ceo-finish-with-gap.test.ts`, new `describe('finish-with-gap: the gap list changed')`:
  - CEO decide mode. Make execute see another list (rewrite the item through `requirementGapEvents` with a changed
    `missing` between prepare and execute: call `finishWithGap.prepare` / `execute` directly with a hand-built `env`,
    or append the `DeskItemUpdated` from a `withinTx`-style hook). Three cases: **added**, **removed**, **text
    changed**. Each is refused with `GAP_LIST_CHANGED`. The card stays `awaiting_approval`, the item stays open, and
    there are 0 `card_gap_finishes` rows, 0 `RequirementGapAccepted` events and 0 new backlog items.
  - CEO with `--list-key` of an older list → refused in prepare (audited refusal row).
  - Recommend mode, then the list is rewritten, then `acceptRecommendation` → refused, owner notified, nothing recorded.
  - Recommend mode, list unchanged, accept → finishes (stored params carry `listKey`; assert `ceo_actions.params.listKey`).
  - Unchanged list, decide mode → finishes as before (the existing AC3/AC4 test stays green).
- `apps/server/test/requirement-gate.test.ts` (owner path): `resolve()` reads `data.gapListKey` from `GET /api/desk`
  and sends it. Add: a rewrite (finalize again with a changed checklist) after the GET, then "Finish anyway" with the
  old key → 409 `gap_list_changed`, card still waiting, no follow-ups, no `card_gap_finishes`. "Finish anyway" without
  a key → 409 `gap_list_unconfirmed`. "Keep it open" without a key still works. `POST /decide` `approved` with the
  key → finishes.
- Update the existing owner tests that approve without a key: `apps/server/test/desk-ceo-annotated.test.ts:137`, and
  `apps/web/src/test/desk-requirement-gap.test.tsx:107,164` (the expected body now has `gapListKey` from the fixture's
  `data`). Add a web test: on a 409 `gap_list_changed` the Desk refetches and shows the message.
- `apps/server/test/`: a pure test of `gapListKey` (same list → same key; added, removed, reordered and reworded → different).

### 4.2 Point 2: the owner accepting Ada's recommendation is the owner's decision

- `GapDecider` (`finalize.ts:842`) becomes:
  ```ts
  | { kind: 'owner'; gaps?: readonly GapDecision[]; recommendedBy?: string }
  | { kind: 'ceo'; agentId: string; agentName: string; gaps: readonly GapDecision[] }
  ```
  In `resolveRequirementGapIn`: `const gaps = decider.gaps ?? []` replaces `decider.kind === 'ceo' ? decider.gaps[i] :
  undefined`. `who` is the agent name for `ceo` and the owner's name otherwise. `decidedBy` stays `{kind:'ceo', agentId}`
  only for `ceo`. The thread note uses `gapFinishNote` whenever `gaps.length > 0`. For an owner with
  `recommendedBy`, the first line reads `<owner> finished <ref> with a gap, on <agent>'s recommendation.` (add an
  optional fourth parameter to `gapFinishNote`).
- `actions14.ts` `execute`: when `env.acceptedFrom`, pass `{ kind: 'owner', gaps, recommendedBy: env.agentName }` and
  close the item with `by: { kind: 'user', userId: env.owner.id }`. Otherwise keep today's `ceo` decider and
  `ceoBy(env)`. `keep_open` follows the same rule (the thread line then names the owner).
- The result: `RequirementGapAccepted.decidedBy = {kind:'owner'}`, so `card_gap_finishes.decided_by = 'owner'` with
  Ada's reason class, reason and run kept, and the daily report reads "Decided by you."
- **Test:** Hands-on, so Ada's call is a recommendation; then `acceptRecommendation`. The card finalizes,
  `RequirementGapAccepted.payload.decidedBy.kind === 'owner'`, the `card_gap_finishes` row has `decided_by='owner'`,
  `reason_class` set and `decided_by_agent_id` null, the `DeskItemResolved.by.kind === 'user'`, and the thread note
  names the owner and "on Ada's recommendation". A direct decide still records `ceo` (existing test).

### 4.3 Point 3: the check run must finish after the list was last set

- `finalize.ts`: export `gapListedAt(db, item): Promise<Date>`. It returns the later of `item.created_at` and the latest
  `DeskItemUpdated` on the item's stream:
  ```sql
  SELECT max(created_at) AS at FROM events WHERE stream_id = $1 AND type = 'DeskItemUpdated'
  ```
  with `$1 = streamId.desk(item.id)`. Only the requirement-gap rewrite emits `DeskItemUpdated` for this subkind, so
  Ada's annotation or an escalation does not move it (unlike `updated_at`).
- `actions14.ts:82`: `raisedAt: await gapListedAt(env.ctx.pool, item)`. Compute it once, before the loop. Rename the
  check-run refusal wording in `checkRunRefusal` only if needed: "finished before this gap was raised" stays correct.
- **Test:** a security item, then a run that finished after `created_at` but before a rewrite of the list (the rewrite
  keeps the item in the list, for example another item added). The finish is refused "finished before this gap was
  raised". A run after the rewrite → accepted. Plus a pure test that `checkRunRefusal` compares with the date it is
  given (exists).

### 4.4 Point 4: the server's gap section replaces Ada's

`apps/server/src/ceo/report.ts:74`:

```ts
export function placeGapSection(report: string, section: string): string {
  const at = report.search(/^## Finished with a gap\b/m);
  if (at < 0) return insertBeforeDecided(report, section);
  const after = report.slice(at + 3);           // past "## "
  const next = after.search(/^## /m);
  const end = next < 0 ? report.length : at + 3 + next;
  const head = report.slice(0, at).trimEnd();
  const tail = report.slice(end);
  return `${head}${head ? '\n\n' : ''}${section}${tail ? `\n\n${tail.trimStart()}` : ''}`;
}
```

It replaces the section in place. Ada's own words under the heading are dropped, because the server list is the record.
Update the doc comment. `placeOperatorSection` is unchanged (out of scope; the same question there can be a backlog
suggestion).

**Test (pure):** a report with `## Finished with a gap` followed by Ada's text and then `## Decided for you` gives the
server section in the same place, Ada's text gone, and `## Decided for you` kept. The same works with the heading as the
last section. A report without it gives the section before `## Decided for you`, as today.

### 4.5 Point 5: the missing report and accept tests

One commit, in `apps/server/test/ceo-finish-with-gap.test.ts` (or a new `ceo-report-gaps.test.ts`):

- **Non-fallback placement:** `postCeoReport(ctx, pool, org, { report: '# Daily report\n\n## Needs you\n- x\n\n## Decided for you\n- y', fallback: false, ... })`
  with one gap finish in the window. The posted body has `## What I did`, then `## Finished with a gap` with the line,
  then `## Decided for you`. Add a variant whose report already has Ada's own `## Finished with a gap`: exactly one
  heading, holding the server line (this ties to point 4).
- **Owner accepting a recommendation:** the end-to-end accept case of 4.2, asserted through the report:
  "Decided by you." on the line.
- **Two cards in one report:** finish two cards with gaps (one by Ada decided, one by the owner on the Desk with a key).
  `gapFinishesOfPeriod` returns both, oldest first, and the report shows both lines with "Decided by Ada." and
  "Decided by you.".

If a test here duplicates one already written for 4.2 or 4.4, keep the stronger one and say so in the commit.

### 4.6 Point 6: prompt text for `not_run` and the checklist flags

- `apps/runner/src/review/instructions.ts:40`: "`status` is `met`, `not_met`, `unclear` or `not_run` (`not_run`:
  nothing could check it, no test, run or manual check exercised it)". `criterionStatus` already maps it.
- Checklist JSON format, two optional flags, in:
  - `packages/shared/src/roles/builtin.ts:83` (reviewer) and `:197` (BA): extend the JSON example with
    `"security":true` and `"neverRan":true`, plus one sentence: "Add `"security": true` to a security criterion and
    `"neverRan": true` when no test, run or manual check exercised the item; both only make finalize stricter."
  - `apps/runner/src/aom/aom-cli.ts:698` (the invalid-JSON hint): the same two optional keys.
- Bump the role versions: reviewer 16 → 17 and BA 20 → 21. Update the pins in `packages/shared/test/lean-v6.test.ts:336`,
  `review-risk.test.ts:79`, `m7.test.ts:141` (extend the history comment) and `wp3-architect.test.ts:113`. Regenerate
  the snapshot with `UPDATE_BUILTIN_SNAPSHOT=1 npx vitest run test/builtin-version-snapshot.test.ts` (in
  `packages/shared`).
- **Tests:** a shared test that the reviewer and BA prompts name `security` and `neverRan` and the reviewer
  instructions name `not_run`. A runner test that `instructions.ts` output contains `not_run`. The snapshot test
  passes after regeneration.

## 5. Acceptance criteria, design and tests

| AC | Design | Test |
| --- | --- | --- |
| Each of points 1-6 has a commit with its test, or a comment | 4.1-4.6, six commits. The card comment records that none was on development (point 6 partly) | One test group per point, as listed |
| List changed (added, removed, text changed) → refused "gap list changed", not finalized, no gap-finish entry | 4.1: the key compared in `resolveRequirementGapIn` under the item lock, throw before any write | 4.1: three CEO cases, accept-later, owner 409, all asserting no `card_gap_finishes`, no `RequirementGapAccepted`, card still waiting |
| Unchanged list → works as before | Same key → same code path | Existing `ceo-finish-with-gap.test.ts` and `requirement-gate.test.ts` (with the key sent), plus the unchanged-accept case |
| Every entry point | The single check in `resolveRequirementGapIn`. Owner Desk and `/decide` send the key. Keyless paths are refused (D1) | CEO decide, CEO accept, owner `/resolve`, owner `/decide`, keyless refusal |
| Backlog 0dce546a released with the card | Finalize | BA |
| Typecheck, lint, unit suites of apps/server and packages/shared (plus apps/web and apps/runner, which this design touches) | | `pnpm -w typecheck`, lint, the suites named above |

## 6. Risks and notes for the builder

1. **Behaviour change on the owner path (D1):** a client that sends no key cannot "Finish anyway" any more. The web,
   the only owner client for this item, sends it. Push and the public API were already refused for this item in
   practice. A Desk tab opened before the deploy gets `gap_list_unconfirmed` once, and the refetch fixes it.
2. **Old recommendations:** an Ada recommendation recorded before this change has no `listKey` in its stored params.
   Accepting it is refused with `GAP_LIST_UNCONFIRMED` (fail-closed). This feature merged on 24 December, so very few
   exist.
3. **Engine hook `pinParams`:** generic, but used only by `finish-with-gap`. It mutates the parsed params before audit
   and recommendation. Keep it right after `prepare`, before any `recordable` use of `call.params`.
4. **Locks:** the check reads the item row the caller locked. Do not re-read `desk_items` without `FOR UPDATE` inside
   `resolveRequirementGapIn`.
5. **Version bumps (point 6)** can conflict with other open cards that bump the reviewer or BA role (CARD 78 siblings).
   Rebase the numbers at merge time and regenerate the snapshot.
6. **Overlap:** GWP-627 also edits `commands/desk.ts` and `ceo/report.ts`. The changes here are local (the
   requirement-gap branch, `placeGapSection`).
7. **E2E:** `e2e/tests/requirement-gap.spec.ts` clicks the Desk buttons, which now send the key. No spec change is
   needed. The tester can check the refusal text on the Desk (rewrite the list while the item is open, then press
   Finish anyway).
8. **Suites for the testers:** server tests need the test database. Run them where it is available, and name in the
   handoff any that could not run.
9. **Out of scope:** point 7 (GWP-593 wires `checkRuns` and the 64-character run ids), and the same "keep Ada's
   heading" question for `## What I did`.
