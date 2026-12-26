# GWP-259 (2.0 C3): passkey for passkey-level items on the phone and computer

Status: design, ready to build once C1 (GWP-261, "Two levels for Desk items") has merged.

## 1. The question

Approving a merge or a release from the Desk should ask for a WebAuthn passkey bound to the exact version shown, on a
phone (Face ID, Touch ID, fingerprint) and on a computer (platform authenticator or security key). The passkey replaces
any password or code step-up for these items. If the version changes between the prompt and the answer, the approval is
refused as stale and nothing is merged or released. Refusals are 4xx and are written to the audit trail.

## 2. Scope (decided)

- **Moves to passkey in this card:** the card merge approval (`large_merge`), the card approval step (`approval_step`,
  the lean-team owner approval of the reviewed commit) and the release approval (`ship_release`). Each one only when
  C1 classifies the item as passkey-level.
- **Does not move:** every other kind, including kinds C1 marks passkey-level (Desk `devops` approvals, platform grant
  requests, secrets, and so on). They keep today's password or code step-up unchanged. This was confirmed on the card
  with the manager (answer to the design scope question: "merges and releases only"). The card thread should note that
  those kinds are not moved yet. No follow-up backlog item.
- **Runner held actions are not touched (GWP-31).** `workstation_hold` items keep their own runner-verified passkey path
  (`relayPasskeyApproval`, `usePasskeyHeldApproval`, `PASSKEY_APPROVABLE_KINDS`). Nothing in this design reads or widens
  that list, and no runner code changes.
- **C1 dependency:** the card is now blocked on GWP-261 (`aom block --on dependency GWP-261`). C1 owns the level list.
  This card does not invent it (see section 6.1 for the contract it expects).

## 3. Findings (current code, base 1ce375658)

| Area | What exists today |
| --- | --- |
| Step-up | `auth/step-up.ts`: `requireStepUp` throws 403 `step_up_required {method}`; `answerStepUp` accepts a TOTP code or password. `routes/desk.ts` `requireStepUpToApprove` asks for it only for `STEP_UP_APPROVALS = {devops, grant_request}`. **Merges and releases have no step-up today**: `/api/desk/:id/resolve` approves `large_merge` and `ship_release` with the session alone, and `/api/cards/:id/approval/approve` approves `approval_step` with the session alone. |
| Merge approval | `commands/finalize.ts` `mergeApprovalEvents` creates the `large_merge` Desk item. `resolveLargeMergeIn` (desk resolve transaction) calls `queueExecute`, which sends `expectedSha = card.head_sha` only when the card has build evidence. The runner (`git/completion.ts:198`) refuses to land a branch whose head is not `expectedSha`. |
| Approval step | `commands/approval.ts` `decide()` already refuses a stale approval: `ap.sha` against `card.head_sha` (it re-asks with `ApprovalRequested`), and the optional `viewedSha`. It returns 409 `approval_stale`. |
| Release approval | `release/approve.ts` `resolveShipReleaseIn` already refuses with 409 `proposal_changed` when `release.factsHeadSha !== facts.headSha`, and records `ReleaseApproved {version, headSha, components, notes}`. |
| Passkeys | `commands/passkeys.ts`: registration per workstation (`registrationOptions`, `addPasskey`; `@simplewebauthn/server`; UV required; attestation none; RP = `passkeyRp(ctx)`, the one public origin). The projection `workstation_passkeys` keeps `user_id, workstation_id, credential_id, public_key (SPKI DER base64), alg, sign_count, removed_at`. **The server never verifies an assertion today**: it only relays it to the runner, which checks it (`apps/runner/src/policy/passkey.ts` `checkPasskeyAssertion`). |
| Hash-bound pattern | `packages/shared/src/security/approval-challenge.ts`: a fixed preimage (prefix, workstation, item, kind, request hash, nonce, expiry), `challenge = base64url(sha256(preimage))`, with fixed test vectors shared by runner, server and web. |
| One-tap links | `push/desk-actions.ts`: single-use tokens, spent with an atomic `UPDATE ... WHERE used_at IS NULL`, every outcome audited as `DeskNotificationActionTaken {outcome, reason}` on the desk stream (org scope). This is the audit pattern to copy. |
| Web | `pages/Desk.tsx` `ResolveButtons` ("Approve merge" for `large_merge`), `components/ShipReleaseItem.tsx` (sends `release` with `factsHeadSha`), `components/ApprovalDeskItem.tsx` and `components/ApprovalPanel.tsx` (approval step, Desk and card page). `api/queries/passkey-approval.ts` has `webauthnMessage` and the held-item flow; `StepUpHost` is the global password/code dialog. Passkeys are added on `/workstations/:id/approvals`. |

## 4. Design inputs (boards and spec)

`docs/design/v2` is not in the repository yet (GWP-232). The sources are in the project vault: GW2-01-SPEC, GW2-02-SCREENS
(w-06, w-07, w-09, p-04) and `files/gw2-prototype.html` (`MODALS.passkey`, `deskDetail`).

GW2-01-SPEC section 4 is the vocabulary table (Desk, Routine / Needs your passkey, Computer, ...). It has no sentences for
the states. The drawn words are:

- Desk buttons (prototype `deskDetail`): merge **"Approve with passkey"**, release **"Release with passkey"**
  (secrets/access "Allow with passkey" is not in this card). Next to them "Not now" and "Ask a question" (C1/D3 scope,
  not this card).
- Under the buttons (w-09): **"You approve exactly version c41d07b"** (7-character commit).
- Passkey sheet (w-07, p-04, prototype `MODALS.passkey`): a lock icon and the host (`app.guildwise.com`); a round button
  (aria-label **"Use passkey"**); the title **"Fingerprint to approve"** on a phone, **"Windows Hello to approve"** on
  Windows, **"Touch ID to approve"** on a Mac; the text **"{item title}, version {short hash}. Your passkey signs this
  exact version."** (no version: **"{item title}. Your passkey signs this exact request."**); a **"Cancel"** button.
- Success (prototype `deskDo`): toast **"Approved. {name} carries on."** The prototype adds Undo; Undo is C2's routine
  feature and a merge or release cannot be undone from here, so no Undo on these items.
- D5: "If the version changed, the approval is refused and the item is shown again."

Not drawn: the empty state (no passkey), the failed or cancelled state and the stale state. The card asks for them. Following the
ledger answer for GWP-238 (undrawn states use words built only from the drawn vocabulary, kept in one constants file so
the owner can change them with a one-file edit), the proposed words are:

| State | Words (proposed, one constants file `apps/web/src/lib/passkey-words.ts`) |
| --- | --- |
| Empty (no passkey) | Title "Needs your passkey". Text "You have no approval passkey yet. Add one to approve this." Link "Add a passkey". Buttons other than approve stay. |
| Waiting | The drawn sheet. While the browser prompt is open the round button shows a spinner and the text stays. |
| Cancelled | "The passkey prompt was cancelled or timed out." (today's `webauthnMessage` text) + "Try again" + "Cancel". Item stays pending. |
| Failed | "Your passkey could not approve this. Nothing was approved." + one plain reason from the server message + "Try again" + "Cancel". When the device has none of the listed passkeys: add the "Add a passkey" link. |
| Stale | "This changed after you opened it, so nothing was approved. Look at version {new short hash} and approve again." + "Look again" (closes the sheet and reloads the item). |
| Success | "Approved. {asking agent} carries on." or "Approved." when no agent asked (merge items are asked by the system). |

Face ID: the drawn rule says "Fingerprint" on every phone. The card's done-when names Face ID. Proposal: iPhone and iPad
show **"Face ID to approve"**, other phones **"Fingerprint to approve"**, Windows **"Windows Hello to approve"**, macOS
**"Touch ID to approve"**, anything else (Linux, ChromeOS) **"Passkey to approve"**. The browser cannot tell Face ID from
Touch ID on an iPad, or a security key from a platform authenticator, so this label describes the device. It does not
claim which authenticator will answer. All of it goes in the constants file.

## 5. Options compared

| Question | Options | Choice |
| --- | --- | --- |
| Where to keep the challenge | (a) signed stateless token, like registration; (b) a row per challenge | **(b)**. Single use and replay refusal need state. A row also records which hash was offered, for the audit and for telling "stale" from "wrong version". Same model as `desk_action_tokens`. |
| How to verify the assertion | (a) `@simplewebauthn/server` `verifyAuthenticationResponse` (needs the COSE key; only SPKI is stored); (b) verify with `node:crypto` against the stored SPKI, the way the runner does | **(b)**. No schema change for existing passkeys. The checks are the runner's (rpIdHash, UP, UV, sign count, signature over `authData ‖ sha256(clientDataJSON)`). Do not import runner code; write a small server module with its own tests. |
| Where to enforce | (a) the route only; (b) inside the Desk resolve transaction (`closeLockedItemIn`) and `decide()`, under the item/card lock | **(b)** for the version check and the "proof required" rule. The route verifies the signature and spends the challenge. The transaction compares the bound hash with the current one under the lock, so a head move cannot slip in between. Every resolve path (Desk, card page, one-tap link, CEO confirm) is covered by the same check. |
| Which passkeys count | (a) only passkeys made for Desk approvals (new registration); (b) the user's existing workstation passkeys | **(b)**, as requirement 4 says: every non-removed `workstation_passkeys` row with `user_id = me` on an active workstation the user owns. No second registration. Passkeys made later by A7 (GWP-249) through the same server path are picked up automatically. |
| Binding | (a) bind to a client-sent hash; (b) server computes the version hash from server state | **(b)**. The client never supplies the hash; it only gets it back for display. |

## 6. Design

### 6.1 Contract expected from C1 (GWP-261)

C3 needs one server function and one DTO field from C1. If C1 names them differently, use C1's names and do not add a second
classifier:

- `deskItemLevel(item: { kind, subkind, data, ... }): 'routine' | 'passkey'` (server, pure, from kind/subkind/what it
  touches, never from the client).
- `DeskItemDto.level` (and C1's level chip with "Needs your passkey" and its sentence; C1 draws these, C3 does not).

C3's own rule: **passkey proof is required** when `resolution === 'approved'` and `deskItemLevel(item) === 'passkey'` and
`item.subkind ∈ PASSKEY_BOUND_SUBKINDS = {large_merge, approval_step, ship_release}`. Otherwise the existing behaviour
runs unchanged (including `STEP_UP_APPROVALS`).

### 6.2 Data model

New migration (next free number after `3047_*`), operational table (like `desk_action_tokens`, not event-sourced):

```sql
CREATE TABLE IF NOT EXISTS desk_passkey_challenges (
  id            uuid PRIMARY KEY,
  org_id        uuid NOT NULL,
  user_id       uuid NOT NULL,
  desk_item_id  uuid NOT NULL,
  subkind       text NOT NULL,
  version_hash  text NOT NULL,          -- sha256 hex of the version preimage
  version_label text,                   -- short commit shown, null when there is no version
  version_input jsonb NOT NULL,         -- the server facts bound (head sha, card, proposal) + the release body chosen
  nonce         text NOT NULL,
  challenge     text NOT NULL UNIQUE,   -- base64url(sha256(desk approval preimage))
  created_at    timestamptz NOT NULL,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  used_reason   text                    -- 'submitted' | 'superseded'
);
CREATE INDEX IF NOT EXISTS desk_passkey_challenges_item ON desk_passkey_challenges (desk_item_id, user_id) WHERE used_at IS NULL;
CREATE INDEX IF NOT EXISTS desk_passkey_challenges_expiry ON desk_passkey_challenges (expires_at);
```

New events (packages/shared `events/desk.ts` or `events/governance.ts`, both registered with `defineEvent`):

- `DeskPasskeyApprovalChecked` (desk stream, org scope, the audit record):
  `{ orgId, deskItemId, userId, outcome: 'approved' | 'refused', reason?: string(max 60), versionHash?: Sha256Hex,
  versionLabel?: string, challengeId?: uuid, passkeyId?: uuid, workstationId?: uuid }`.
  Reasons: `malformed`, `no_challenge`, `wrong_user`, `wrong_item`, `replayed`, `expired`, `unknown_passkey`,
  `not_your_passkey`, `bad_origin`, `bad_rp`, `no_user_presence`, `no_user_verification`, `sign_count`,
  `bad_signature`, `wrong_version`, `stale`, `refused:<server code>` (the effect refused for its own reason, e.g.
  `release_docs_prep_required`).
- `WorkstationPasskeyUsed` (workstation stream, user scope): `{ workstationId, passkeyId, signCount }`, projected as
  `UPDATE workstation_passkeys SET sign_count = GREATEST(sign_count, $signCount)`. Append only when `signCount > 0`
  (synced passkeys always report 0).
- Optional fields on existing events, so the approval itself stores the hash it was signed against:
  `DeskItemResolved.passkey?: { versionHash, versionLabel, passkeyId, challengeId }` and the same on `ApprovalDecided`.
  `ReleaseApproved` already stores `headSha`; `FinalizeRequested` gets optional `expectedSha`.

### 6.3 Shared (packages/shared)

- `security/desk-approval-challenge.ts` (pure, no crypto import, mirrors `approval-challenge.ts`):
  `DESK_APPROVAL_CHALLENGE_PREFIX = 'guildwise.desk-approval.v1'`;
  `deskApprovalPreimage({ userId, itemId, kind, versionHash, nonce, expiresAt })` → lines
  `prefix / user= / item= / kind= / version= / nonce= / expires=` with the same field regexes (uuid, subkind
  `[a-z_]{1,60}`, sha256 hex, base64url nonce, ISO Z); throws on a bad field. Fixed vectors `DESK_APPROVAL_CHALLENGE_VECTORS`
  checked by the server and web tests.
  Constants: `DESK_PASSKEY_CHALLENGE_TTL_MS = 180_000`, `DESK_PASSKEY_PROMPT_TIMEOUT_MS = 120_000`,
  `PASSKEY_BOUND_SUBKINDS`.
- `api/desk-passkey.ts`:
  - `DeskPasskeyChallengeRequestSchema = z.object({ release: ShipReleaseApprovalSchema.optional() })`
  - `DeskPasskeyChallengeResponseSchema = { challengeId, challenge (B64Url), rpId, allowCredentials: string[],
    timeoutMs, expiresAt, versionHash, versionLabel: string | null }`
  - `DeskPasskeyAssertionSchema = { challengeId: uuid, credentialId, authenticatorData, clientDataJSON, signature,
    userHandle? }` (same B64Url length limits as `ApprovalPasskeyPayloadSchema`)
  - `MyApprovalPasskeysResponseSchema = { passkeys: [{ id, name, workstationId, workstationName, createdAt }] }`
  - `DeskPasskeyApprovalSchema = { versionLabel: string | null }`, added as `DeskItemDto.passkeyApproval?:
    DeskPasskeyApproval | null` (non-null exactly when approving needs the passkey, per 6.1), and the same on
    `CardApproval` for the card page.
- `ResolveDeskItemRequestSchema` and `ApprovalApproveRequestSchema`: add `passkey: DeskPasskeyAssertionSchema.optional()`.

### 6.4 Server (apps/server)

**`auth/webauthn-assertion.ts` (new, pure + node:crypto):**
`checkAssertion({ spki, alg, rpId, origin, challenge, storedSignCount, a })` returns `{ ok: true, signCount }` or
`{ ok: false, reason }`. Checks:
clientDataJSON parses; `type === 'webauthn.get'`; `challenge` equal; `origin === passkeyRp(ctx).origin` and no
`crossOrigin: true`; `authData[0..32] == sha256(rpId)`; flags UP (0x01) and UV (0x04); sign count (refuse when
`stored > 0 && new <= stored`, accept 0/0); the signature over `authData ‖ sha256(clientDataJSON bytes)`: ES256 (-7) and
RS256 (-257) with `verify('sha256', ...)`, EdDSA (-8) with `verify(null, ...)`, ES256 signatures are DER as the
authenticator gives them.

**`commands/desk-passkey.ts` (new):**

- `passkeyVersionOf(db, item, release?)`: the binder registry, `{ hash, label, input }` or `null` for a kind outside
  `PASSKEY_BOUND_SUBKINDS`. The hash is `sha256(canonical JSON with sorted keys)` of:
  - `large_merge`: `{ v: 1, kind, itemId, cardId, headSha: card.head_sha, branch: card.branch_name, base:
    card.base_branch, action: card.finalize_action }`; label `head_sha.slice(0, 7)`; with no `head_sha` (legacy card) the
    label is null and the sheet says "this exact request".
  - `approval_step`: `{ v: 1, kind, itemId, cardId, stageId, sha: ap.sha ?? card.head_sha }`; label short sha.
  - `ship_release`: `{ v: 1, kind, itemId, proposalId, repoId, headSha: facts.headSha, version, components (sorted by
    name), notes (only when editable) }` from the stored facts plus the release body the owner chose; label short
    `facts.headSha`. Without a release body or facts: 400 `release_required` / 409 `facts_missing` (today's words).
- `requiresPasskey(db, item, resolution)`: the rule in 6.1.
- `issueDeskPasskeyChallenge(ctx, user, itemId, body)`: item exists, is open, user may act (same `lockItem` /
  `mayDecide` rules as resolve), `requiresPasskey` true (else 400 `not_passkey_level`). The user's passkeys:
  `SELECT p.* FROM workstation_passkeys p JOIN workstations w ON w.id = p.workstation_id WHERE p.user_id = $1 AND
  w.user_id = $1 AND w.status = 'active' AND p.removed_at IS NULL`; none → 409 `no_passkey`. Earlier open challenges
  of this user and item are closed (`used_reason = 'superseded'`). Insert the row (nonce 18 random bytes base64url,
  `expiresAt = now + 3 min`, challenge from the shared preimage). Return the response with `allowCredentials` = the
  user's credential ids.
- `verifyDeskPasskeyAssertion(ctx, user, itemId, a)`: returns a `PasskeyProof { challengeId, versionHash, versionLabel,
  versionInput, passkeyId, workstationId, signCount }` or audits and throws:
  1. no row for `a.challengeId` → 400 `passkey_invalid` (`no_challenge`);
  2. row of another user → 403 `passkey_wrong_user` (`wrong_user`), **not spent**;
  3. row for another item → 409 `passkey_wrong_item` (`wrong_item`);
  4. spend it: `UPDATE ... SET used_at = now, used_reason = 'submitted' WHERE id = $1 AND used_at IS NULL AND expires_at > now`;
     no row → 410 `passkey_challenge_expired` (`expired`) when past `expires_at`, else 409 `passkey_challenge_used`
     (`replayed`). From here on the challenge is spent whatever happens (stale included);
  5. credential: unknown or removed → 403 `passkey_unknown` (`unknown_passkey`); another user's → 403
     `passkey_not_yours` (`not_your_passkey`); `userHandle`, when sent, must equal `passkeyUserHandle(user.id,
     workstationId)`;
  6. `checkAssertion` failure → 400 `passkey_invalid` with the reason.
  Each refusal appends `DeskPasskeyApprovalChecked {outcome: 'refused', reason}` in its own small append (outside any
  failing transaction), as `push/desk-actions.ts` `audit` does.
- `assertBoundVersion(tx, item, proof, release?)`: called under the lock. Missing proof → 403 `passkey_required`
  `{ versionLabel, hasPasskey }`. Recompute `passkeyVersionOf`; for `ship_release` first compare the submitted
  `release` body with `proof.versionInput` (different → 409 `passkey_wrong_version`). Then hash ≠ `proof.versionHash` → 409
  `approval_stale` `{ versionLabel: current }` with the message "This changed after you opened it, so nothing was
  approved. Look at version {label} and approve again." (the server's message; the web shows its own constant).

**Where it is wired:**

- `routes/desk.ts` `POST /api/desk/:id/passkey/challenge` (new) and `GET /api/me/approval-passkeys` (new, any signed-in
  user; lists only their own passkeys). Rate: superseding keeps at most one open challenge per user and item.
- `routes/desk.ts` `/api/desk/:id/resolve`: replace `requireStepUpToApprove` with `requireApprovalProof`. For a
  passkey item, a missing `body.passkey` gives 403 `passkey_required` (**no** `requireStepUp`, so no password or code
  dialog). A present one is verified and passed on. Every other item runs the existing `STEP_UP_APPROVALS` logic unchanged.
  Wrap the resolve: on an `HttpError` thrown after a proof was verified, append the refused audit (`stale`,
  `wrong_version` or `refused:<code>`), then rethrow.
- `commands/desk.ts` `resolveDeskItem(ctx, user, id, body, { proof })` → `CloseOptions.proof`; in `closeLockedItemIn`,
  before the per-kind branches: `if (requiresPasskey) await assertBoundVersion(...)`. On success, in the same
  transaction: `DeskPasskeyApprovalChecked {outcome: 'approved', versionHash, ...}`, `WorkstationPasskeyUsed` (when
  `signCount > 0`), and `passkey` on `DeskItemResolved`. Because the check is in the transaction, the one-tap link
  (`applyDeskAction`) and the CEO confirm route cannot approve a passkey item: they carry no proof and are refused with
  `passkey_required`. The one-tap path is already audited as `DeskNotificationActionTaken refused`. In the one-tap
  route, skip the `requireStepUpToApprove` pre-check for passkey items so the refusal goes through `applyDeskAction` and is audited.
- `resolveLargeMergeIn(..., { expectedSha })` → `queueExecute(tx, card, action, { expectedSha })`: with a passkey proof,
  always send `expectedSha = proof.versionInput.headSha` when known. The runner then refuses to land any other commit, so
  a push after the approval cannot be merged under it (closes the gap between approval and landing).
- `ship_release`: `resolveShipReleaseIn` is unchanged; the bound version check runs before it, and its own
  `proposal_changed` check stays as a second guard.
- `commands/approval.ts`: `approveStep(ctx, user, id, req, { proof })`; the route verifies `req.passkey` first (item =
  `ap.deskItemId`). In `decide()`, for `kind === 'approved'` and a passkey item: keep the existing `ap.sha` / `viewedSha` stale
  logic first (it re-asks with `ApprovalRequested`, which commits); then `assertBoundVersion`. Record `passkey` on
  `ApprovalDecided` and the approved audit in the same append.
- Housekeeping: delete challenges older than a day in the same pass as `sweepDeskActionTokens`.
- `queries/desk.ts` (`getDeskDto`/`listDesk`) and `cardApprovalDto`: fill `passkeyApproval: { versionLabel }` when
  `requiresPasskey(item, 'approved')`. The label is read live (card head, stored facts head), so the item shows the new
  version after a change.

### 6.5 Web (apps/web)

- `lib/passkey-words.ts`: every string of section 4 (drawn and proposed), and `passkeyMethodLabel()` (UA-based: iPhone
  or iPad → Face ID, other phone → Fingerprint, Windows → Windows Hello, Mac → Touch ID, else Passkey).
- `api/queries/desk-passkey.ts`: `useMyApprovalPasskeys()`, `useDeskPasskeyChallenge()`, and the hook
  `useDeskPasskeyApproval({ itemId, submit })`, where `submit(assertion)` is the item's own mutation (resolve with
  `passkey`, or approval approve with `passkey`). Its state is `idle | loading | ready | prompting | failed | cancelled |
  stale | done`.
- `components/desk/PasskeySheet.tsx`: the drawn sheet (Dialog; bottom sheet on a phone via `useIsMobile`): lock icon +
  `window.location.host`, the round "Use passkey" button, "{method} to approve", the version sentence, Cancel; failed,
  cancelled and stale bodies per section 4. `components/desk/PasskeyEmptyState.tsx`: shown in place of the approve button when
  `passkeyApproval` is set and `useMyApprovalPasskeys` returns none. The link goes to `/workstations/{id}/approvals`
  when the user has one workstation, else `/workstations`. There is no password or code fallback anywhere.
- Callers: `pages/Desk.tsx` `ResolveButtons` (`large_merge`: label "Approve with passkey" when `passkeyApproval` is
  set; else today's "Approve merge"), `ShipReleaseItem.tsx` ("Release with passkey"; the challenge request carries the
  chosen `release` body, and the resolve repeats the same body), `ApprovalDeskItem.tsx` and `ApprovalPanel.tsx`
  ("Approve with passkey"; keep sending `sha` too). Under the buttons: "You approve exactly version {label}".
  On stale: `invalidateQueries` for the Desk list, the item and the card. On `passkey_required` from an outdated DTO: refetch and
  open the sheet.
- `StepUpHost` and `StepUpDialog` stay as they are; passkey items never reach them.

**Phone traps (to get right):**
- iOS Safari only starts WebAuthn from a user gesture. Fetch the challenge when the sheet opens (the "Approve with
  passkey" tap). Call `startAuthentication` directly in the round-button tap handler with the options already in memory,
  with **no network await before it**. On "Try again" reuse the unexpired challenge (it is spent only on submit). When it
  has expired, fetch a new one and ask for one more tap.
- Closing the sheet during the prompt: `WebAuthnAbortService.cancelCeremony()` from `@simplewebauthn/browser`.
- `allowCredentials` lists all the user's credentials. A phone that holds none of them (for example only a Windows Hello key
  exists) gets the browser's own cross-device offer, or fails. The failed state then shows "Add a passkey" too.
- `userVerification: 'required'`, no conditional mediation, `timeout: 120_000`.

## 7. Acceptance criteria → design

| AC | Covered by |
| --- | --- |
| Phone: merge approved with Face ID or fingerprint, merge proceeds, no password or code | 6.4 resolve route uses the proof instead of the step-up; `resolveLargeMergeIn` queues execute with `expectedSha`; 6.5 sheet and phone traps. |
| Phone: release approved, proceeds | `ship_release` binder (head + chosen body), then `resolveShipReleaseIn` as today. |
| Computer: both work with a platform or security key | Same flow; `allowCredentials` with no transport filter; label per OS. |
| Changed commit or version → stale, nothing merged or released, stale state, re-approve shows the new version and a new challenge | `assertBoundVersion` under the lock (409 `approval_stale`); challenge already spent; `expectedSha` stops landing a later push; DTO label read live; a new challenge supersedes the old one. |
| No passkey → empty state with a link; no password or code route | `passkeyApproval` + `useMyApprovalPasskeys` → `PasskeyEmptyState`; server gives 403 `passkey_required` for any approve without a proof and never calls `requireStepUp` for these items. |
| Cancelled or failed prompt → failed state, item pending, retry | Nothing is sent to resolve until there is an assertion; the hook's `cancelled`/`failed` states with Try again. |
| Another user's passkey, another item or hash, reused or expired challenge → 4xx + audit | `verifyDeskPasskeyAssertion` steps 2-5, `assertBoundVersion` (`wrong_version`), each one a `DeskPasskeyApprovalChecked refused` with item, user and reason. |
| Items below passkey level unchanged | `requiresPasskey` false → the existing `STEP_UP_APPROVALS` path. Passkey-level kinds outside `PASSKEY_BOUND_SUBKINDS` are also unchanged (scope decision). |
| Runner held-action passkeys and local approvals unchanged | No change to `commands/passkeys.ts` relay, `PASSKEY_APPROVABLE_KINDS`, runner code or `WorkstationHoldDeskItem` / `WorkstationApprovals`. |
| Screen text matches the spec | All strings in `lib/passkey-words.ts`. Drawn words are used as drawn; the undrawn ones are listed in section 4 for the owner. |

## 8. Tests

Unit (server, per file): `webauthn-assertion.test.ts`. Generate ES256 and Ed25519 key pairs in the test and build
`authenticatorData` and `clientDataJSON` by hand: accept a good one; refuse a wrong origin, rpId, type, challenge, a
missing UV or UP, a lower sign count, a bad signature. `desk-passkey.test.ts` (with the test DB): issue (no passkey → 409, not passkey-level
→ 400, supersede), the vectors of `deskApprovalPreimage`, verify (another user's credential, another user's challenge
not spent, another item, replay, expiry with the clock, unknown and removed credential), an audit row for each refusal.
`desk-passkey-merge.test.ts`: `large_merge` approved with a proof → `FinalizeRequested` with `expectedSha`, runner
command queued; head moved between challenge and submit → 409 `approval_stale`, no command, item open, audit `stale`;
no proof → 403 `passkey_required`, no step-up asked; one-tap approve refused and audited. `desk-passkey-release.test.ts`:
approved; facts head moved → stale; body changed → `wrong_version`. `approval-step` passkey case. Regression: the
`STEP_UP_APPROVALS` tests unchanged (`devops` still asks for the code).

**Existing server tests that approve these kinds** (`finalize.test.ts`, `release-ship.test.ts`, `release-publish.test.ts`,
`release-pointer-gate.test.ts`, `release-docs-prep.test.ts`, `approval-step.test.ts`, `merge-policy.test.ts`,
`requirement-gate.test.ts`, `design-gate.test.ts`, and others found with `grep large_merge|ship_release|approval_step`)
will need a proof once C1 marks them passkey-level. Add one test helper, `test/helpers/passkey-proof.ts`:
`passkeyProofFor(pool, itemId, release?)` builds a `PasskeyProof` from `passkeyVersionOf` (the WebAuthn part is
covered by its own tests), plus `signedAssertion(...)` for the route-level tests. Change only the approve calls; the
behaviour assertions stay.

Shared: vectors for `deskApprovalPreimage`. Web (component tests): sheet states (empty, waiting, cancelled, failed,
stale, success) with the words of `passkey-words.ts`; the approve button reads "Approve with passkey" / "Release with
passkey" only when `passkeyApproval` is set; no password dialog for these items; the existing `workstation-hold-desk`,
`workstation-approvals` and `hold-passkey-approve` tests stay green.

E2E (tester; cannot run in this sandbox, no Chromium, per the ledger): a virtual authenticator through CDP
(`WebAuthn.enable`, `WebAuthn.addVirtualAuthenticator {protocol: 'ctap2', transport: 'internal', hasUserVerification:
true, isUserVerified: true}`). Register a passkey on the seed workstation's approvals page, then approve a merge and a
release on desktop and on an iPhone/Pixel profile. Push a new commit after opening the sheet → stale → re-approve.
Existing specs that approve these kinds without a passkey are recorded with `aom e2e-change` (see the handoff).

## 9. Risks

- **C1 shape.** If C1 lands with another function or field name, adapt to it; never add a second level list.
- **Synced and cloned passkeys.** A sign count of 0 is accepted when the stored count is 0 (iCloud and Google passkeys). A cloned key with a
  counter is refused.
- **The workstation passkey now also approves server items.** It is the same user's verified key with UV required; the
  runner still keeps its own trust list for held items. The passkey is not trusted any more widely on the runner side.
- **Merge after approval.** The approval covers one commit, and `expectedSha` makes the runner refuse any other.
- **Test churn.** Many server tests approve merges and releases; the helper keeps the change to one line per call.
- **Undrawn words.** Proposed from the drawn vocabulary, kept in one file; listed in the card thread for the owner.

## 10. Rare cases (card thread, no backlog items)

- A user whose only passkey belongs to a removed workstation sees the empty state.
- A release item whose facts are still being read cannot get a challenge (409 `facts_missing`, today's words).
- A legacy merge card without `head_sha` binds to the request, not a commit ("this exact request").
- Passkey-level kinds outside merges and releases keep password or code (scope decision).
