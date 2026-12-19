# CEO policy reset refused with 409 `delegation_unconfirmed` after the working branch was taken back

## Question

The owner takes the working-branch matter back from the CEO (Authority tab, "Take back", Save) and then resets the CEO
policy to the defaults. The reset is refused with HTTP 409 `delegation_unconfirmed`, so the policy cannot be reset at
all in that state. What causes it, what should a reset do with the working branch, and how is it fixed without
weakening the owner-only and confirmation checks?

## Findings

### Root cause

- `apps/server/src/ceo/commands.ts`, `resetCeoPolicy` (line 167) is a thin call:
  `updateCeoPolicy(ctx, user, orgId, clonePolicy(DEFAULT_CEO_POLICY), { note: 'reset to defaults' })`. It never passes
  `confirmDelegation`.
- `updateCeoPolicy` (line 118) computes `added = next.delegated.filter((k) => !ceo.policy.delegated.includes(k))` and
  throws `conflict('delegation_unconfirmed', ...)` when `added` is non-empty and `opts.confirmDelegation` is not set
  (lines 136-141).
- `DEFAULT_CEO_POLICY.delegated` is `['working_branch']` (`packages/shared/src/ceo/policy.ts` line 335, with the comment
  "Working-branch questions are routine; the CEO decides them").
- "Take back" in `apps/web/src/components/ceo/AuthorityTab.tsx` (line 193) is `withDelegation(d, k, false)` on the draft,
  saved with a plain `PUT /api/ceo/policy`. So after the take-back the stored `policy.delegated` lacks `working_branch`,
  the reset's `added` is `['working_branch']`, and the reset is refused. The same happens for any reserved key that
  becomes part of the defaults later.
- In the normal case (working branch still delegated, or the org migrated by `ceo-working-branch-2026-10`) `added` is
  empty and the reset works today. Nothing stored blocks the reset; no data migration is needed.

### The reset route and the UI

- `POST /api/ceo/policy/reset` (`apps/server/src/routes/ceo.ts` line 109) has no body schema. It is owner-only through
  `requireOrg(ctx, req, { min: 'owner' })` (an Admin gets 403 `org_role_required`), and `updateCeoPolicy` repeats the
  owner check (`requireOwner`, 403) inside the append transaction. A disabled CEO gives 409 `no_ceo`.
- `apps/web/src/api/queries/ceo.ts` line 100: `useResetCeoPolicy` posts `{}`.
- `AuthorityTab.tsx` line 328: the owner's one confirmation is the `ConfirmDialog` "Reset the policy to the defaults?"
  ("Every mode, limit and delegation goes back to the defaults."), whose confirm calls `reset.mutate`. The error shows in
  `<ErrorBox error={save.error ?? reset.error} />` (line 303).
- `e2e/tests/ceo-document-policy.spec.ts` posts the reset with no body at all (`api.post('/api/ceo/policy/reset')`), so
  the route must keep accepting an absent body.
- The v2 screen design (`docs/design/v2/GW2-06-ADA-POLICY-SCREENS.md`, ada-16) says the reset confirmation lists what goes
  back.

### "Delegation state"

There is no separate delegation flag: the delegation state is `policy.delegated`, stored in the `CeoPolicyChanged`
event and projected into `ceo_settings.policy` / `policy_version` (`apps/server/src/projections/ceo.ts` line 174). The
confirmation itself leaves no trace today, neither on PUT nor on reset.

## Decisions

### 1. What the reset does with the working branch (recorded for the card)

**The reset restores the default policy exactly, including `delegated: ['working_branch']`. A reset after a take-back
therefore hands the working-branch matter back to the CEO, and the reset dialog says so before the owner confirms.**

Why:
- The default policy explicitly delegates the working branch (an explicit list entry with a stated reason), which is
  the exception requirement 4 allows ("unless the reset policy explicitly says so").
- Acceptance criterion 3 asks that the stored policy equals the default after a reset. Keeping the owner's take-backs
  (resetting to `default.delegated ∩ current.delegated`) would make the reset policy differ from the default and make
  "Reset to defaults" mean two different things depending on history.
- The dialog already promises "every ... delegation goes back to the defaults". The fix makes that concrete: when the
  reset would add delegations, the same dialog names them and their risk, so the one confirmation is an informed
  delegation confirmation (the principle of `OWNER_RESERVED_KEYS`: "A delegation names the risk and is confirmed").
- The owner can take the working branch back again right after the reset (one click and Save), as before.

Rejected option: keep take-backs through the reset. It avoids the dialog change but breaks AC 3, adds a second meaning
of "defaults", and needs a rule for every future default delegation.

### 2. What is stored as "confirmed"

- The new `CeoPolicyChanged` version holds the default policy, so `policy.delegated` contains `working_branch`. A
  following PUT that keeps it has `added = []` and cannot hit `delegation_unconfirmed` because of the reset.
- In addition, the event records which delegations were confirmed: a new optional payload field
  `confirmedDelegation: OwnerReservedKey[]`, written by `updateCeoPolicy` whenever `added` is non-empty (that point is
  only reached with the confirmation). This applies to both PUT and reset; it is audit data only and changes no
  refusal. Older events replay unchanged (the field is optional). No projection or table change.

### 3. How the confirmation reaches the server

- The reset endpoint is itself the owner's explicit, dedicated confirmation (the UI only calls it from the confirm
  dialog). The reset therefore confirms the delegations it restores **by default**, so an older web client (`{}`) and
  the E2E call with no body get the fixed behaviour.
- New optional body `{ confirmDelegation?: boolean }`. The current web client sends `confirmDelegation: true` as part of
  the same single dialog confirmation. An explicit `confirmDelegation: false` keeps today's behaviour exactly: 409
  `delegation_unconfirmed` when the reset would add a delegation (this is the "unconfirmed reset" refusal the tests pin).
- Owner-only stays as it is (route `min: 'owner'` and `requireOwner` in the transaction). `PUT /api/ceo/policy` is
  untouched: without `confirmDelegation: true` a new delegation is still refused.

## Design

### Shared: `packages/shared`

- `src/api/ceo.ts`: add and export (through the same index that exports `UpdateCeoPolicyRequestSchema`)

  ```ts
  /** The reset confirms the delegations the defaults restore; `false` refuses them as a plain update would. */
  export const ResetCeoPolicyRequestSchema = z.object({ confirmDelegation: z.boolean().optional() });
  export type ResetCeoPolicyRequest = z.infer<typeof ResetCeoPolicyRequestSchema>;
  ```

- `src/events/ceo.ts`, `CeoPolicyChanged` payload: add
  `confirmedDelegation: z.array(OwnerReservedKey).optional()` with a one-line comment (the delegations the owner
  confirmed with this version). `defineEvent` uses a non-strict `z.object`, so the field must be in the schema or it is
  stripped.

### Server: `apps/server`

- `src/ceo/commands.ts`

  ```ts
  // in updateCeoPolicy, in the CeoPolicyChanged payload:
  ...(added.length ? { confirmedDelegation: added } : {}),

  /** The owner's reset: the defaults as a new version. The reset's own confirmation confirms the delegations it restores. */
  export async function resetCeoPolicy(
    ctx: Ctx,
    user: AuthSession['user'],
    orgId: string,
    opts: { confirmDelegation?: boolean } = {},
  ): Promise<CeoPolicy> {
    return updateCeoPolicy(ctx, user, orgId, clonePolicy(DEFAULT_CEO_POLICY), {
      note: 'reset to defaults',
      confirmDelegation: opts.confirmDelegation !== false,
    });
  }
  ```

  The reset stays inside `updateCeoPolicy`'s single `withAppendTx`: the owner check, the CEO check, the validation and
  the one `CeoPolicyChanged` append are one transaction, so a failure leaves policy and delegation unchanged.
  `no_ceo` (409), `invalid_policy` (400) and the 403s are unchanged.

- `src/routes/ceo.ts`

  ```ts
  app.post('/api/ceo/policy/reset', { schema: { body: ResetCeoPolicyRequestSchema.optional() } }, async (req) => {
    const a = await owner(req);
    return {
      policy: await resetCeoPolicy(ctx, a.session.user, a.orgId,
        req.body?.confirmDelegation === false ? { confirmDelegation: false } : {}),
      defaults: DEFAULT_CEO_POLICY,
      canEdit: true,
    };
  });
  ```

  Same optional-body pattern as `POST /api/ceo/pause`. Check that a POST with no body and no content type still
  answers 200 (the E2E spec does that).

### Web: `apps/web`

- `src/api/queries/ceo.ts`: `useResetCeoPolicy` posts `{ confirmDelegation: true }`.
- `src/components/ceo/AuthorityTab.tsx`, the reset `ConfirmDialog`:
  - compute `restored = q.data.defaults.delegated.filter((k) => !q.data.policy.delegated.includes(k))` (from the saved
    policy, not the draft);
  - when `restored` is non-empty, render children (testid `ceo-reset-delegations`) such as: "This also delegates to the
    CEO:" with one line per key (`OWNER_RESERVED_LABEL[k]`) and the risk sentence "The CEO will decide this without
    asking you. You can take it back at any time, but not what was already done.";
  - keep one confirm button "Reset"; no second dialog.
  - On reset success also clear a stale save error (`save.reset()`), so the ErrorBox (`save.error ?? reset.error`) is
    empty after a successful reset.
  - The shown policy refreshes through the existing invalidation and the `version` effect; nothing else to change.

### Docs

If `docs/USER-GUIDE.md` describes the Authority tab reset, add one sentence: the reset restores the default delegations
(the working branch included) and the dialog names them. Otherwise no docs change.

### Data model and migration

No table change, no data migration. One optional event field.

## Acceptance criteria mapping

| Criterion | Design | Test |
| --- | --- | --- |
| Reset after take-back succeeds (2xx, no 409) | `resetCeoPolicy` confirms by default | server 1 |
| Normal reset still succeeds | same path, `added` empty | server 2 |
| Stored policy = default, delegation recorded confirmed, next edit fine | new version = defaults; `confirmedDelegation` in event | server 1, 4 |
| Working branch after take-back: handed back because the default explicitly delegates it; stated in the dialog | Decision 1 | server 1, web 6 |
| Unconfirmed or non-owner reset refused as today | `confirmDelegation: false` keeps 409; owner checks untouched | server 3 |
| Web: one confirmation, reset policy shown, no error box | dialog lists restored delegations, sends `confirmDelegation: true` | web 6, 7 |
| Tests and suites pass | below | builder runs server ceo-* files, shared, web |

## Tests

Server: new file `apps/server/test/ceo-policy-reset.test.ts`, set up like `ceo-core.test.ts` (`createWorld`,
`connectRunner({ capabilities: ['ceo:1'] })`, `appoint`).

1. Take-back then reset: PUT the policy without `working_branch`; `POST /api/ceo/policy/reset` with no body gives 200;
   the returned and stored policy equal `DEFAULT_CEO_POLICY` apart from `version`; `delegated` contains
   `working_branch`; `policy_version` went up by one; the last `CeoPolicyChanged` event has
   `confirmedDelegation: ['working_branch']` and `note: 'reset to defaults'`. Repeat once with body
   `{ confirmDelegation: true }`.
2. Normal reset (working branch still delegated): 200, policy equals defaults, no `confirmedDelegation` in the event.
3. Refusals: after a take-back, body `{ confirmDelegation: false }` gives 409 `delegation_unconfirmed` and the policy and
   version are unchanged; an Admin gets 403 (same code as today, `org_role_required`) and nothing changes; with the CEO
   disabled (`UPDATE ceo_settings SET enabled=false`) the reset gives 409 `no_ceo`.
4. After test 1, a PUT of the returned policy with one changed mode and no `confirmDelegation` gives 200.
5. Atomicity: `vi.spyOn(w.t.app.ctx.store, 'append').mockRejectedValueOnce(new Error('boom'))` (precedent:
   `workstation-unpair-devops.test.ts` line 84), reset after a take-back fails with 5xx, policy, version and
   `delegated` unchanged.
6. Regression on PUT: a PUT that adds a delegation without `confirmDelegation` is still 409 `delegation_unconfirmed`.

Web: `apps/web/src/test/ceo-authority.test.tsx`.

7. Policy route serving a policy without `working_branch` plus a `POST /api/ceo/policy/reset` stub returning the
   defaults (version 2): click "Reset to defaults", the dialog lists "Choosing which branch a repository works on",
   click "Reset" once; the POST body is `{ confirmDelegation: true }`; exactly one reset POST; no error alert; the
   working-branch row shows "Delegated to the CEO" and the version shows 2.
8. The existing reset test stays; with the default policy the dialog shows no `ceo-reset-delegations` list.

E2E: no spec change is needed (the existing spec posts without a body and keeps getting 200). A browser spec for the
take-back then reset flow is optional for the tester.

## Risks

- Changing the reset to confirm by default is a deliberate widening of what one call does; it is limited to the owner,
  to the fixed default policy (the client cannot choose what is delegated), and to the dedicated reset endpoint.
- If the defaults gain more delegated keys later, the dialog lists them automatically, because it reads
  `defaults.delegated` from the server.
- The optional body schema must not reject the no-body POST used by the E2E spec and older clients.
