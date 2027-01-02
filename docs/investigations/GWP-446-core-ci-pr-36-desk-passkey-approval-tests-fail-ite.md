# Desk passkey approval tests fail on PR #36: the cause and the fix

## Question

On the development→main PR #36 (head `caa335e61`, 2026-12-21), the 'Server tests (Postgres 18)' check fails 12 cases in
`apps/server/test/desk-passkey.test.ts`:

- the Desk item that needs a passkey shows `level` undefined;
- approve, stale, replay and expired get HTTP 400 `request validation failed: id: Invalid UUID`;
- 'refuses an approval without a passkey' gets 400 instead of 403.

The reported lead was that the Desk item id is no longer a UUID, maybe because of the GWP-387 Desk change. Which
merge broke this, was the change intended, and what is the right fix?

## Findings

### 1. All 12 failures have one cause: finalize no longer creates the Desk item in the test

Every case starts with `mergeItem()` (test lines 32–46). It drives a large card through build, two reviews and the test
pass with the fake runner. The shifts start at the helper's default head `abc1234`
(`test/helpers/shifts.ts`, `startShift(..., headSha = 'abc1234')`). Then the helper moves the card by hand:

```ts
await q('UPDATE cards SET head_sha=$2 WHERE id=$1', [card.id, SHA1]);   // reviewed_sha and tested_sha stay 'abc1234'
const out = await ok(w.t.req('POST', `/api/cards/${card.id}/finalize`, ...));
expect(out.state).toBe('awaiting_approval');
return { card, itemId: out.deskItemId };
```

`requestFinalize` (`apps/server/src/commands/finalize.ts:649`) now runs
`landingCheck(card, await classicBound(tx, card))` (`apps/server/src/commands/verdict-binding.ts:142`).
`verdictLapse` sees `reviewed_sha = 'abc1234'` and `head_sha = SHA1`, so the review lapsed. Finalize sends the card back
to Build and returns:

```ts
{ state: 'awaiting_approval', deskItemId: null, gate: 'verdict_lapsed' }
```

`state` is still `awaiting_approval`, so the helper's only assertion passes. `itemId` is `null`, and every symptom follows:

| Case(s) | Symptom | Why |
|---|---|---|
| 'shows the item as needing a passkey…' | `level` undefined (the matcher got `undefined`) | `d.items.find(i => i.id === null)` finds nothing; no Desk item was created. `levelOf()` is fine (`queries/desk.ts:648`). |
| approves, stale, replay, expired, device, device reject, reject, bad signature, another item's / person's challenge | 400 `id: Invalid UUID` | The request goes to `POST /api/desk/null/resolve` (or `/null/passkey/challenge`). `DeskItemParamsSchema` (`packages/shared/src/api/desk.ts`, `z.uuid()`) correctly refuses `"null"`. |
| 'refuses an approval without a passkey' | 400 instead of 403 | Same: the id check fails before the passkey gate is reached. The passkey gate itself is unchanged. |
| 'refuses a challenge when the person has no passkey' | 400, not 403/404 | Same: `/api/desk/null/passkey/challenge`. |

So the Desk item id is not malformed. The test sends `null` because no item exists. Every path that creates a Desk item
still uses `randomUUID()`.

### 2. The merge that caused it

**`b90f6e777`** (2026-12-20 14:23): *"Merge Verdicts bound to the tested commit (classic workflows v5 and earlier): head
tracking and verdict gate, or migration to lean"* (design: `docs/investigations/GWP-360-verdicts-bound-to-the-tested-commit-classic-workfl.md`).
Its first parent `1f83af064` is the last development commit before it.

Before this merge, classic workflow cards never recorded `head_sha`, `reviewed_sha` or `tested_sha` (GWP-360 design §
"Classic cards therefore never get a head_sha"). The test's hand-set `head_sha` had no verdict commit to compare with,
so `verdictLapse` returned null. The merge changed three things:

- `applyShiftStarted` → `leanHeadEvents(..., classic)` now records the head for classic cards, so the review and the
  test pass are bound to `abc1234`;
- `requestFinalize` replaced `verdictLapse` with `landingCheck`, which fails closed for classic cards;
- `resolveLargeMergeIn` re-checks the verdicts when no passkey `expectedSha` is given.

The merge updated other suites that hit this (`finalize.test.ts`, `code-v6-more.test.ts`, `tester-loop.test.ts`,
`verdict-binding-classic.test.ts`). It did not update `desk-passkey.test.ts`.

### 3. GWP-387 is not the cause

`ac5cca35a` (*"Desk: an item Ada annotated disappears from the owner's Desk"*, GWP-387) changes `IS_CEO_DECISION_SQL` /
`isCeoDecisionRow`, the `ceoRecommendation.choice` field, and `onOwnerDecided` in `commands/desk.ts` and
`commands/approval.ts`. It does not change how Desk item ids are made, the `level` spread, finalize, or the route
schemas. Its behaviour must stay as it is, and this fix does not touch it.

### 4. The behaviour change was intended; the test is out of date

Binding the review and test verdicts to a commit is the point of GWP-318/GWP-360. A card whose branch moved past the
reviewed commit must not reach the merge approval. The test moves the branch "after review" with a raw `UPDATE` and does
not move the verdicts with it. That fixture is no longer realistic: in production, a head move is seen at
`shift.started` and the review is either carried (`reviewed_sha` re-pinned to the new head) or lapsed.

## Options

| Option | Effect | Verdict |
|---|---|---|
| A. Make the fixture realistic: pin `reviewed_sha` and `tested_sha` to SHA1 together with `head_sha` in `mergeItem()` | The review and test are for the commit being approved. Finalize creates the passkey Desk item, and all passkey assertions run unchanged. | **Recommended.** This is the same pattern as `code-v6.test.ts:511` and `verdict-binding-classic.test.ts:123`. |
| B. Have the fake runner start the shifts at SHA1 (`startShift(r, start, SHA1)`) | Same result, closer to the real flow | Needs a `headSha` option on `pipeline().run()` (a shared helper used by many suites). That is more churn for the same effect, so it is acceptable but not preferred. |
| C. Change product code (skip the landing check, or accept non-UUID ids) | Weakens verdict binding, or the 400 on malformed ids | **Rejected.** It breaks the card's constraints and GWP-360. |
| D. Change `DeskItemParamsSchema` / passkey schemas | Nothing to fix: ids are still UUIDs | **Rejected.** |

## Recommendation / design

**Test-fixture change only. No product, shared or web code changes.**

`apps/server/test/desk-passkey.test.ts`, in `mergeItem()`:

```ts
// the reviews and the test pass are for the commit the owner approves (verdicts are bound to a commit)
await q('UPDATE cards SET head_sha=$2, reviewed_sha=$2, tested_sha=$2 WHERE id=$1', [card.id, SHA1]);
const out = await ok<any>(
  w.t.req('POST', `/api/cards/${card.id}/finalize`, { cookie: w.owner.cookie, body: {} }),
);
expect(out.state).toBe('awaiting_approval');
expect(out.gate).toBeUndefined();                // the merge approval, not a lapsed or unbound verdict
expect(out.deskItemId).toEqual(expect.any(String));
```

The two added assertions strengthen the helper. If the fixture drifts again, the failure points at the cause and not at
"Invalid UUID". No existing assertion is removed or loosened.

Leave the other `head_sha` updates alone: line 91 in 'stale' and line 115 in 'replay'. They model "the commit moved
after the prompt". The passkey path passes the signed `expectedSha` into `resolveLargeMergeIn`, which then skips
`landingCheck` by design (GWP-360 §`resolveLargeMergeIn`), so:

- 'stale': the old proof → `assertBoundVersion` → 409 `approval_stale`. The new challenge at SHA2 → 200, and
  `finalize.execute` carries `expectedSha = SHA2`, as asserted.
- 'replay': 409 stale, then 409 `passkey_challenge_used`.
- 'expired': 410.

### Walk-through of each case after the fix

1. shows passkey: the item exists, `levelOf` → `passkey`, `passkeyApproval.versionLabel = SHA1[0..7]`. ✓
2. approves: the proof is for SHA1, `expectedSha = SHA1`, one `finalize.execute`, `finalize_state = running`, one audit row, `sign_count > 0`. ✓
3. no proof: `requiresPasskey` → `assertBoundVersion` without a proof → 403 `passkey_required`, audit `refused/passkey_required`. ✓
4. stale: as above. ✓ 5. replay ✓ 6. expired ✓
7. wrong item / wrong user: both items exist with UUIDs → 409 `passkey_wrong_item`, 403 `wrong_user`. ✓
8. challenge without a passkey: 403/404. ✓ 9. bad signature: 400 `passkey_invalid`. ✓
10–12. device (passkey), device reject (phone), reject without a passkey: 200. ✓

### Acceptance criteria mapping

| Criterion | How it is met |
|---|---|
| All tests in desk-passkey.test.ts pass | The fixture pins the verdicts to SHA1, so finalize creates the item (walk-through above). |
| A Desk item that needs a passkey shows a defined level | The item now exists. `levelOf()` was never broken (`queries/desk.ts:648`). |
| No passkey → 403; malformed id → 400 | Both unchanged in code. The 403 shows again because the id is valid. `DeskItemParamsSchema` stays `z.uuid()`. |
| Card names the merge and explains each case | Merge `b90f6e777` (classic verdict binding, GWP-360), not GWP-387 `ac5cca35a`. See the table in §1. |
| No assertion weakened; test change justified | One fixture line follows the intended verdict-binding change, and two assertions are added. |
| No other server test newly fails | Only this file changes. |

## Risks and notes

- **Server tests need Postgres 18** (`DATABASE_URL` must point at `aom_test`). If the sandbox has none, the builder cannot
  run the suite locally, and the PR #36 CI run is the proof. Do not start a database yourself.
- **Out of scope (GWP-447/GWP-448):** bug-loop, architect, handoff-checks-units, rebase-conflict, full-suite and the
  desktop CSP. Some of them may also come from `b90f6e777` (for example, a fixture moving `head_sha` without verdicts);
  GWP-447 should check that first.
- **Observation, not changed here:** a passkey approval passes its signed `expectedSha`, so `resolveLargeMergeIn` skips
  `landingCheck`. If the head moved while the item waited, with no shift to carry or lapse the review, the signed commit
  could land with `reviewed_sha` at the old commit. In practice a waiting card runs no shifts, so the head does not move
  without a raw DB edit. A defensive `verdictLapse` check even when `expectedSha` is set would close the gap, but it
  would also change the 'stale' test's second half (it would then also need `reviewed_sha/tested_sha = SHA2`). Leave it
  for a separate decision.
