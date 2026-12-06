# Release signing follow-ups: reopen on expiry, keep a custom artefact path

Two follow-ups to release signing (R30), both in `apps/server/src/release` and the web signing dialog. No schema change, no
runner change, no shared type change.

## 1. Question

1. With `autoSign` on, the signature Desk item of a (release, target) is held back while a live `release.sign` exists.
   When that sign request expires unanswered, nothing reconciles again, so the release waits with no Desk item. How do we
   make sure the item opens, without a sweeper, without duplicates and without writes on a plain read?
2. `PUT /api/deploy-targets/:id/signing` without an `artefact` field resets a custom artefact path to
   `release/manifest.json`, and the web form never sends one. How do we keep it?

## 2. Findings

### 2.1 The reconcile already treats an expired sign as not live

`wantedItem` (`apps/server/src/release/signing-desk.ts:31`) checks the newest `release.sign` for the artefact and holds
the item back only when it is `pending`/`sent` **and** `expires_at` is in the future (by `ctx.clock`). An expired one
already counts as not live. The test "turning autoSign on keeps an open item … and an expired sign opens one"
(`apps/server/test/release-signing-desk.test.ts:247`) proves it when someone calls `reconcileTargetItems` by hand. The bug
is only that **nothing calls the reconcile** when the expiry happens.

`reconcileSignatureItem` takes the append lock itself, looks for an open item with the subject key
`release_signature:<target>:<release>`, opens one only when none is open and closes the other releases' items of the same
target. Calling it twice changes nothing, so it is safe to call from more places.

### 2.2 Where expiry is noticed today

| Place | What it does | Reconciles? |
|---|---|---|
| `applyReleaseSignResult` → `failed()` (`signing.ts:598`) | the runner answered "not signed" | yes, in `withAppendTx` |
| `closeIfExpired` (`signing.ts:277`), called from `requestWorkstationSignature` (`:513`) for a `release.sign` | `failCommandFinal(ctx.pool, …, EXPIRED)` then a new sign is queued | **no** |
| `closeIfExpired` from `prepareReleaseArtefact` (`:317`) for a `release.prepare` | finalises an expired prepare | not needed: `wantedItem` does not look at prepares |
| `targetState` / `releaseSigningStatus` (`signing.ts:194`, `:246`) | reads the expired sign and shows `sign_failed` with "expired: …" | **no**, and does not finalise either |
| sweeps in `delivery/reachability.ts`, `ci-runs.ts`, `connect.ts` | other command types only | n/a |

There is no generic sweep that finalises expired `release.sign` commands. If the runner is offline it never answers, so
the release sheet read is the only place that reliably sees the expiry. That is why both triggers are needed.

### 2.3 Can a person dismiss the item?

Yes, a Desk alert can be resolved by its reader. A reconcile on *every* read would reopen an item the Owner had closed on
purpose, every time the sheet is opened. The read trigger must therefore fire once per expiry, not on every read (see 3.1).

### 2.4 Artefact path

`setTargetSigning` (`signing.ts:92`) builds the new settings with
`artefact: req.signing.artefact ?? 'release/manifest.json'`. `before = targetSigning(t)` is read a few lines later and
already holds the stored artefact. `DeployTargetSigningSchema` (`packages/shared/src/security/index.ts:253`) defaults
`artefact`, so `before.artefact` is always a string when `before` exists. `SetDeployTargetSigningRequestSchema` already
has `artefact` optional with the path regex. The route (`routes/release-signing.ts:34`) keeps `requireUser` and
`requireStepUp` and passes the body on, so no route change is needed.

Web: `TargetSigningDialog` gets `current: DeployTargetSigning` from `PlacesPanel` (`setup.ts:135` returns
`targetSigning(t)`, so `current.artefact` is there). The dialog does not show it. `useSetTargetSigning` types the body
without `artefact`, so the form never sends one. Once the server keeps the stored value, the form needs no artefact
field at all.

## 3. Options

### 3.1 Read path: when to reconcile

- **A. Always reconcile on read** in `withAppendTx`. Simple, but it takes the global append lock on every sheet read,
  and it reopens items the Owner dismissed (2.3). Rejected.
- **B. Read, check "wanted and no open item", then reconcile.** This needs a second, read-only copy of `wantedItem` (five
  queries) on every read, plus a Desk lookup. It still reopens dismissed items. Rejected.
- **C. Act on the expired command itself (recommended).** `targetState` already loads the newest `release.sign` row. When
  that row is `pending`/`sent` but past `expires_at` and the target has `autoSign`, finalise it as failed (`EXPIRED`) and
  reconcile in **one** `withAppendTx`. The next read sees `status='failed'`, which is not `expired()`, so the trigger fires
  once per expiry and a plain read stays write-free and lock-free. The read adds no queries in the normal case. The
  displayed state does not change: `failure()` gives `EXPIRED` for both the expired row and the failed row with
  `last_error = EXPIRED`.

### 3.2 `requestWorkstationSignature` after an expiry

- **A. Finalise + reconcile, then queue the new sign (recommended).** Same helper as the read path, so every place that
  closes an expired `release.sign` reconciles (requirement 1). The item opens, and then the Owner's new sign request is
  queued. The item stays open until the signature arrives (`appendSigned` resolves it as acknowledged). This matches what
  already happens today after a *failed* autoSign sign followed by a manual "sign on the workstation". It is also true:
  the release is still unsigned and the Mac still has to approve.
- **B. Finalise + queue + reconcile in one transaction.** No item is opened (the new sign is live), and an item opened
  earlier would be dismissed. It changes behaviour beyond the card and needs `deliverPending` moved to `afterCommit`. A
  thrown "workstation gone" also rolls back the expiry, so the read path has to catch it later. Not worth it for size S.

## 4. Recommendation and design

### 4.1 Server: one helper that closes an expired sign and reconciles

In `apps/server/src/release/signing.ts`, next to `closeIfExpired`:

```ts
/**
 * An expired, unanswered `release.sign` is closed as failed and the Desk item is checked again in the same step: with
 * autoSign the item was held back only while that request was live, so the Owner is asked now.
 */
async function closeExpiredSign(ctx: Ctx, c: Row | undefined, releaseId: string, targetId: string): Promise<boolean> {
  const now = ctx.clock.now();
  if (!c || !expired(c, now)) return false;
  await withAppendTx(ctx.pool, async (tx) => {
    // two readers can race here: only the first one finalises, the reconcile is idempotent anyway
    await exec(
      tx,
      `UPDATE runner_commands SET status='failed', last_error=$2, done_at=$3
        WHERE id=$1 AND status IN ('pending','sent')`,
      [c.id, EXPIRED, now],
    );
    await reconcileSignatureItem(ctx, tx, releaseId, targetId);
  });
  return true;
}
```

(Calling `failCommandFinal(tx, …)` is also fine; the conditional `UPDATE` only avoids rewriting `done_at` when two
readers race. The builder chooses which.)

Call sites:

1. **`requestWorkstationSignature`** (`signing.ts:513`): replace `await closeIfExpired(ctx, pending)` with
   `await closeExpiredSign(ctx, pending, req.releaseId, t.id)`. Keep `closeIfExpired` for the prepare path in
   `prepareReleaseArtefact`, which does not touch the Desk item.
2. **Read path, `releaseSigningStatus`** (`signing.ts:246`): `targetState` needs to hand back the sign row it loaded.
   Suggested shape: an internal `targetFacts(db, t, release, now): Promise<{ target: ReleaseSigningTarget; sign?: Row }>`
   that holds today's body and sets `sign` only where it loads it (line 238). `targetState` and `stateOf` keep their
   signatures and return `.target`. Then in `releaseSigningStatus`:

   ```ts
   const now = ctx.clock.now();
   for (const t of await envTargetRows(ctx.pool, projectId, env)) {
     const f = await targetFacts(ctx.pool, t, release, now);
     // an autoSign request that expired unanswered (nothing else noticed): the Owner is asked now, once
     if (release && f.sign && targetSigning(t)?.autoSign === true)
       await closeExpiredSign(ctx, f.sign, release.id, t.id);
     targets.push(f.target);
   }
   ```

   The state shown does not change (still `sign_failed`, "expired: the workstation did not answer in time"), so the
   status does not need to be computed again. Without `autoSign` an expired sign does not change the Desk item, so the
   read stays write-free there.

   `releaseSigningStatus` is open to any user who can see the project. The write is a system correction of facts (actor
   `SYSTEM_ACTOR` in `createItem`), not an action of the reader, so that is fine.

Nothing changes in `signing-desk.ts`. `wantedItem` already counts the expired or failed sign as not live, and the subject
key with `closeOthersOfTarget` already prevents duplicates. Do not export `wantedItem`.

### 4.2 Server: keep the stored artefact

In `setTargetSigning`, move `const before = targetSigning(t);` above the `if (req.signing)` block and use:

```ts
artefact: req.signing.artefact ?? before?.artefact ?? 'release/manifest.json',
```

- Field missing → stored value (or the default when the target had no signing yet, or signing was removed before).
- Field sent → replaces it; the shared schema regex has already validated it.
- The key-change check below (`before?.publicKey !== signing?.publicKey`) is unchanged.

`DeployTargetSigningSet` stores the whole `signing` object, so the projector writes the kept artefact back. No migration.

### 4.3 Web: show the path, send nothing new

`apps/web/src/components/environments/TargetSigningDialog.tsx`: when `current` exists (and the dialog is not in the
"remove" view), show the configured path read-only, for example under the key id:

```tsx
{current && (
  <p className="text-sm text-muted" data-testid="signing-artefact">
    Signed file <span className="font-mono">{current.artefact}</span>
  </p>
)}
```

Optionally add the per-place path from `targetArtefactPath(current.artefact, name)` (shared) as a hint. The test should
assert the configured value. Read-only is the recommended choice (record it in the PR): the form never sends `artefact`,
so `submit` and `useSetTargetSigning` stay as they are, and the server keeps the stored path. `looksLikeSecretKey` and
the rest of the dialog are untouched. `PlacesPanel` already passes `current`.

## 5. Acceptance criteria → design

| Criterion | Where | Test |
|---|---|---|
| Expired autoSign sign → exactly one open item (expiry path) | `closeExpiredSign` from `requestWorkstationSignature` | `release-signing-desk.test.ts`: autoSign target, package (sign queued at once, 0 items), advance `d.w.t.clock` past 24 h (or set `expires_at` in the past and use the ctx clock consistently), `POST …/sign` → `openItems(rel)` is 1, `items(rel)` is 1, and the old sign is `failed` |
| Read path opens the missing item; second read adds none | `releaseSigningStatus` + `closeExpiredSign` | same file: autoSign, package, let the sign expire, `GET /api/projects/:id/release-signing?env=local&commit=…` → 1 open item; GET again → still 1 item in total; the sign row is `failed` with the expired reason |
| Live sign holds the item back | unchanged `wantedItem` | autoSign, package, GET status before expiry → 0 items, sign still `pending`/`sent` |
| Saving the key without artefact keeps `dist/release.json` | `setTargetSigning` fallback | `PUT …/signing` with `{required, publicKey, artefact:'dist/release.json'}`, then with `{required, publicKey}` only → `deploy_targets.signing->>'artefact'` is `dist/release.json` (and the response `signing.artefact`) |
| Explicit artefact replaces; default stays | same | PUT with `artefact:'out/m.json'` → stored; a target with no signing set fresh without artefact → `release/manifest.json` |
| Dialog shows the path; saving does not change it | `TargetSigningDialog` | `target-signing-form.test.tsx`: `state({ signing: {…, artefact:'dist/release.json'} })`, open the dialog → `signing-artefact` contains `dist/release.json`; Save → the PUT body's `signing` has no `artefact` key |
| Existing tests pass | — | `release-signing.test.ts`, `release-signing-desk.test.ts`, web `release-signing.test.tsx`, `target-signing-form.test.tsx` |

The Desk helpers (`setSigning`, `packaged`, `items`, `openItems`, `cmds`) live in `release-signing-desk.test.ts`, so the
three Desk cases belong there. The card names `release-signing.test.ts`; either file meets it. Put the artefact cases
in `release-signing.test.ts` under "the key a target trusts".

Test clock notes: `wantedItem`, `expired()` and `targetState` all use `ctx.clock`. Advance `d.w.t.clock` (as the existing
expiry test does at `release-signing.test.ts:489`) rather than SQL `now()`. If you move `expires_at` with SQL as the Desk
test at line 257 does, use a value before the ctx clock. The suites need the test Postgres (they are the repo's normal
vitest suites); run them per file with a hang limit.

## 6. Risks

- **Race between two sheet reads**: both may see the expired row; the append lock serialises them, the conditional
  `UPDATE` finalises once, and the reconcile finds the open item and does nothing the second time.
- **Late runner answer after expiry**: unchanged from today. `applyReleaseSignResult` still verifies and stores a valid
  signature, and `appendSigned` resolves the item as acknowledged.
- **Item opens just before a manual "sign on workstation"** (3.2 A): intended; it resolves when the signature arrives.
- **Read-path latency**: no extra query when nothing expired. One short append transaction once per expired autoSign
  sign.
- **Not covered (out of scope)**: an expired sign on a release nobody opens and nobody re-signs stays without an item
  until the sheet is opened. The card accepts that ("no new background sweeper").

## 7. Files to change

- `apps/server/src/release/signing.ts`: `closeExpiredSign`, `targetFacts` (split from `targetState`), the
  `releaseSigningStatus` loop, `requestWorkstationSignature` call site, `setTargetSigning` fallback.
- `apps/web/src/components/environments/TargetSigningDialog.tsx`: the read-only path line.
- Tests: `apps/server/test/release-signing-desk.test.ts`, `apps/server/test/release-signing.test.ts`,
  `apps/web/src/test/target-signing-form.test.tsx`.

Not touched: `signing-desk.ts`, the route, `packages/shared`, `apps/runner`, E2E specs, migrations.
