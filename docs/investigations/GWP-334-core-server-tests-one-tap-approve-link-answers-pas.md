# GWP-334: one-tap approve link answers 403 `passkey_level` in step-up-routes.test.ts

Read on `development` at 26b946bfe.

## 1. Question

`apps/server/test/step-up-routes.test.ts`, test "the one-tap approve link asks for the step-up before it spends the
token", fails in "Server tests (Postgres 18)". The one-tap apply (`POST /api/m/desk/:token/apply`) answers
403 `passkey_level` where the test expects 200 `approved`. Is the test wrong, or the code? Did C3 (GWP-259) mean to
change this?

## 2. Decision

**The test is wrong. The code is right.** The refusal is intended, but it comes from C4 (GWP-258), not from C3. The fix
is a test update only, with no product code change. This decision was posted on the card before any change.

## 3. Findings

### 3.1 What the test does and where it fails

The test inserts a bare `approval` / `platform_grant_request` item, issues an `approve` token with
`issueDeskActionToken`, makes the owner's session stale and calls the apply route twice:

1. Before the step-up. The route (`routes/desk.ts`, the `/api/m/desk/:token/apply` handler) previews the token. The
   state is `ready` and the action is `approve`, so it calls `requireStepUpToApprove`. `requiresPasskey` is false
   (`platform_grant_request` is not in `PASSKEY_BOUND_SUBKINDS`) and the subkind is in `STEP_UP_APPROVALS`, so it throws
   403 `step_up_required`. The token is **not** spent. **This half still passes.**
2. After `POST /api/auth/step-up`, the route guard passes and `applyDeskAction` runs. It spends the token, loads the
   item and calls `directRefusal(item, 'approve')`, which returns `passkey_level`:
   - `isRoutine(item)` is false. C1's `deskLevelOf` gives `platform_grant_request` the reason `grant` (passkey level),
     and it forces any routine result for a `STEP_UP_APPROVALS` subkind to `step_up` (passkey level).
   - `needsStepUpToApprove` is also true. This is C2's defence in depth: "anything that needs a fresh sign-in to approve
     is never answered from a notification".

   So the response is 403 `passkey_level`, the item stays open and the token is spent. **This is where the test fails**
   (it expects 200 `approved`).

### 3.2 Where the refusal comes from (history)

| Commit | Card | What it did |
| --- | --- | --- |
| f2a76a56f (21 Nov) | 1.10.0 hardening | Added this test. At that time the confirm-page apply had no level check. |
| 42445bd3e (16 Dec 17:59) | **C3 GWP-259** | Passkey approval of `large_merge`, `approval_step` and `ship_release`. **Did not touch** `applyDeskAction` or the step-up kinds. |
| 689a13aa3 (16 Dec 19:24) | C2 GWP-260 | Added `isRoutine`, `needsStepUpToApprove` and `directRefusal`. Used only by the **direct** (service-worker) path and `pushActionsFor`, not by the confirm-page apply. |
| 905447e02 (17 Dec 00:15) | **C4 GWP-258** | Added the `directRefusal(...) === 'passkey_level'` re-check to `applyDeskAction` (the confirm page). |

### 3.3 Intent: C3

C3's scope was decided in ledger 5d152360 (CEO decision): only merges and releases move to passkey. "Every other kind
keeps its current password/code step-up unchanged, including items C1 marks passkey-level." The C3 design
(`docs/investigations/GWP-259-…md`) leaves the `STEP_UP_APPROVALS` path unchanged. So C3 neither requires nor forbids
a passkey for a grant request on the link. **C3 is not the cause**, and there is no "passkey" way to approve a grant
request (it is not passkey-bound).

### 3.4 Intent: C4 (the actual cause), established from its design

`docs/investigations/GWP-258-2-0-c4-devices-and-wrist-policy.md`:

- Section 0, row 2: "`applyDeskAction` (the confirm page) has **no level check at all**". The design treats this as a
  gap to close.
- Section 5: "The server re-checks when an answer arrives (AC 7), never trusting the client:
  **`applyDeskAction` (confirm page)** … `if (directRefusal(item, t.action) === 'passkey_level') return refuse(...)`
  … The token is spent first, as today, so a refused tap cannot be replayed after the policy changes back."
- Section 7 maps the card's ACs: "routine → decide buttons; nothing → open only; **non-routine/passkey items never**"
  and "Button answer goes through the Desk path; **server rejects a disallowed one**".
- The C4 screen words say: "Never from the wrist: code merges, releases …, **new access for an agent**, secrets …". A
  grant request is new access.

C4 also tests exactly this case and the test is green: `apps/server/test/push-devices-wrist.test.ts`, "the confirm
page refuses a passkey-level item from an old token, audited and spent", uses a `devops` approval (the other
`STEP_UP_APPROVALS` kind) on a fresh session. It expects 403 `passkey_level`, the item open, the token spent and a
`refused/passkey_level` audit.

In production a grant request never gets a token: `pushActionsFor` gives a non-routine item **Review** and **Not now**
only. Only a forged token, as in the test, or a token issued before the item's level changed can reach this check.

Conclusion: the rule "a step-up / passkey-level approval is never decided from a one-tap link; it is decided on the
Desk with the step-up" was decided and built by C4. The 21 Nov test encodes the older rule (link plus password
step-up approves). The test is out of date. Changing the code would weaken a security rule that C4 intended, which the
card's constraints forbid.

### 3.5 About the spent token (planning note 3)

A refused apply burns the link. This is C4's stated choice ("a refused tap cannot be replayed after the policy changes
back"), and push-devices-wrist.test.ts asserts it. Keep it. The step-up guard still runs **before** the spend, so the
first half of the test title ("asks for the step-up before it spends the token") stays true and should be asserted
explicitly.

## 4. Options

| Option | Effect | Verdict |
| --- | --- | --- |
| A. Update step-up-routes.test.ts to the C4 rule, both directions | Test matches the intended, already-tested rule. No behaviour change. | **Chosen** |
| B. Exempt step-up kinds from the `passkey_level` re-check in `applyDeskAction` (or drop `needsStepUpToApprove` there) | Re-opens "new access from a notification link", contradicts C4's AC and breaks push-devices-wrist.test.ts | Rejected: weakens a security rule |
| C. Also refuse `passkey_level` in the route **before** asking for the step-up, so nobody types a password only to be refused | Better UX in an edge case that production never produces (no tokens for passkey items). Changes the order C4 shipped and the test title's premise. | Not in this card. Not worth a follow-up (rare case, no real path). |

## 5. Design (the build)

**One file changes:** `apps/server/test/step-up-routes.test.ts`. No product code changes, no other test changes, and no
test is deleted. Keep the existing `it(...)` in place, but rename it and extend it. Use the file's existing helpers
(`deskItem`, `stale`, `ok`, `q`, `resolve`, `PASSWORD`, `issueDeskActionToken`).

Suggested title: `'the one-tap approve link asks for the step-up before it spends the token, then refuses a step-up
approval: that is decided on the Desk'`.

Sketch (adapt the names; this is not final code):

```ts
it('the one-tap approve link asks for the step-up before it spends the token, then refuses a step-up approval: that is decided on the Desk', async () => {
  const { issueDeskActionToken } = await import('../src/push/desk-actions.ts');
  const id = await deskItem('platform_grant_request');
  const token = await issueDeskActionToken(w.t.app.ctx, { orgId: w.owner.id, userId: w.owner.id, deskItemId: id, action: 'approve' });
  const used = async () => (await q('SELECT used_at FROM desk_action_tokens WHERE desk_item_id=$1', [id]))[0]?.used_at;
  const status = async () => (await q('SELECT status FROM desk_items WHERE id=$1', [id]))[0]?.status;
  await stale(w.owner.id);
  const apply = () => w.t.req('POST', `/api/m/desk/${token}/apply`, { cookie: w.owner.cookie });

  // 1. stale: the step-up is asked first and the link is not spent
  const before = await apply();
  expect(before.status, JSON.stringify(before.body)).toBe(403);
  expect(before.body.error.code).toBe('step_up_required');
  expect(await used()).toBeNull();

  // 2. fresh: a step-up approval is never taken from a notification link (C4, GWP-258): refused, spent, audited, item untouched
  await ok(w.t.req('POST', '/api/auth/step-up', { cookie: w.owner.cookie, body: { password: PASSWORD } }));
  const after = await apply();
  expect(after.status, JSON.stringify(after.body)).toBe(403);
  expect(after.body.error.code).toBe('passkey_level');
  expect(await status()).toBe('open');
  expect(await used()).not.toBeNull();
  const audit = await q(`SELECT payload FROM events WHERE type='DeskNotificationActionTaken' AND payload->>'deskItemId'=$1`, [id]);
  expect(audit.at(-1)?.payload).toMatchObject({ outcome: 'refused', reason: 'passkey_level' });
  expect((await apply()).body.error.code).toBe('link_used'); // a refused tap cannot be replayed

  // 3. the same approval, same person, same fresh step-up, on the Desk: approved
  const desk = await resolve(id, 'approved');
  expect(desk.status, JSON.stringify(desk.body)).toBe(200);
  expect(await status()).not.toBe('open');
});

it('a one-tap approve link of a routine approval applies without a step-up', async () => {
  const { issueDeskActionToken } = await import('../src/push/desk-actions.ts');
  const id = await deskItem('taste_rule'); // routine ('plan'), not a step-up kind
  const token = await issueDeskActionToken(w.t.app.ctx, { orgId: w.owner.id, userId: w.owner.id, deskItemId: id, action: 'approve' });
  await stale(w.owner.id);
  const r = await w.t.req('POST', `/api/m/desk/${token}/apply`, { cookie: w.owner.cookie });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.body.outcome).toBe('approved');
});
```

Notes for the builder:

- The `events` audit query is the same one push-devices-wrist.test.ts uses. If the step-up-routes world stores the audit
  differently, keep the other assertions and match that file's pattern. Do not drop the audit assertion silently.
- Step 3: `resolveGrantIn` returns early when no `platform_diag_grants` row exists, and before C4 the same bare item
  was resolved to `approved` through the link, so the Desk resolve should return 200. If it fails for a fixture reason
  that has nothing to do with step-up or level, say so in the handoff and ask. Do not weaken the assertion to
  `not.toBe('step_up_required')`.
- In the second test, if the bare `taste_rule` row does not resolve because it has no project, use another routine
  approval subkind that is not in `STEP_UP_APPROVALS` (C1's `DESK_SUBKIND_LEVEL` rows `plan` / `retry`).
- The order of tests in the `describe` matters little, because each creates its own item, but `stale()` and step-up
  change the owner's sessions. Keep `stale()` at the start of each test, as the existing tests do.
- Commit message: something like "Step-up route test: the one-tap link refuses a step-up approval, which is decided on
  the Desk".

## 6. Acceptance criteria → design

| AC | Where |
| --- | --- |
| Card records whether code or test was wrong, with the reference to C3 | Card comment posted before the change; sections 2–3 here (C3 = GWP-259 not the cause, ledger 5d152360; cause C4 GWP-258 / 905447e02) |
| step-up-routes.test.ts passes | Section 5: test matches the current code paths traced in 3.1 |
| Test asserts the rule both ways; no case deleted | Refused on the link (step-up first and unspent, then `passkey_level`, spent, audited, replay 409); approved on the Desk after the step-up; routine link approves without a step-up. The original test is extended, not removed. |
| Other step-up and passkey tests stay green | No product code changes. Run step-up-routes, push-devices-wrist, desk-notification-actions, desk-direct-answers, desk-passkey*, step-up* |
| Fix in its own commit on the PR #36 branch | One commit, test file only |

## 7. Risks

- None to behaviour (test only).
- Test fixture risk in step 3 and in the routine case. The notes above say what to do instead of loosening.
- Running the tests needs Postgres 18 (`DATABASE_URL`). Run only the files listed in section 6, one at a time.
