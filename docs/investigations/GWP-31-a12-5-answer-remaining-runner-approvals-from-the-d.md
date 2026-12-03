# A12.5 Answer remaining runner approvals from the Desk with a passkey bound to the workstation and the exact request

Revision 2 (2026-12-02). This version is checked against the landed grouped approvals (A12.2), trust profile (A12.1)
and Desk hold items (A24) on `development` at 7d330478. The changes from revision 1 are listed under "What changed in
this revision" at the end. Everything else is the original design.

## Question

When a held runner action still needs a yes (Strict, or beyond the Standard profile), how can the owner answer it from
the Desk with a passkey (Face ID, Touch ID, Windows Hello) instead of a terminal or the approvals page on that computer?

The approval must be bound to that workstation and that exact request: the request hash, or the group hash for a
grouped item. The runner must verify it locally against passkeys the owner enrolled locally in the sealed policy. A
wrong workstation, a changed request, a replay, an expired challenge or a key that is not enrolled must all be refused,
and the hold must stay.

## Findings (code on `development`, 7d330478)

### A passkey approval path already exists (R18-S2, R22). Extend it; do not add a second one.

| Piece | Where | What it does today |
| --- | --- | --- |
| Challenge | `apps/runner/src/policy/passkey.ts` `passkeyChallenge` / `newPasskeyChallenge` | `base64url(sha256(commandHash ‖ nonce ‖ expiresAt))`, 5 min TTL, made by the **runner** and stored in the sealed held record (`HeldRecord.passkey`) |
| Verification | `passkey.ts` `checkPasskeyAssertion({assertion, item, trusted, signCounts, now})` | kind allowed, challenge present, unused, not expired, recomputes over `commandHash`, trusted credential, `webauthn.get`, challenge, pinned origin, no cross-origin, rpIdHash, UP+UV flags, sign count, signature (node:crypto) |
| Kinds | `passkey-kinds.ts` `PASSKEY_KINDS`, `passkeyMayApprove(kind)` | hard-coded: `deploy.commit_redeploy`, `recipe.write`, `test.recipe_egress` |
| Trusted keys | `schema.ts` `TrustedPasskeySchema` in `policy.json` `passkeys[]` (sealed) | written only by `passkey trust` (CLI) or the local approvals page (`window/api.ts` `passkey.trust`) from a server **offer** (`passkey-store.ts`) |
| Decision | `approvals.ts` `onPasskeyAssertion` (~442) | `held.put({...r, state:'approved', decidedBy:'passkey', passkey.usedNonce:true})` with **no lock and no version check**; a group id is refused with "a group is approved on this computer" |
| Publish | `approvals.ts` `publish` (~571) | groups of two or more are published first as one item each (`kind 'group'`, `id gid`, `commandHash = groupHash`, `group {members, actions, ranWithout, shiftIds}`, no `passkey`); single items renew the challenge when it is missing, used or has <60 s left (with `held.put`) |
| Server | `apps/server/src/commands/passkeys.ts` `workstationApprovals` (~305), `relayPasskeyApproval` (~372) | lists held items and relays the assertion as the runner command `approval.passkey`, after checking the kind, expiry, credential id and client challenge; approves nothing |
| Web (shared hook) | `apps/web/src/api/queries/passkey-approval.ts` `usePasskeyHeldApproval(workstationId, rpId)`, `passkeySupport`, `webauthnMessage` | the one WebAuthn flow: `startAuthentication` with the runner's challenge, relay. Used by the approvals page and the Desk (A24) |
| Desk | `apps/web/src/components/WorkstationHoldDeskItem.tsx` (A24), rendered from `Desk.tsx` (~702) | already shows **Approve with passkey** when `hold.passkeyKind` and the live item is `passkeyApprovable`; Deny relays; no confirmation and no request code |
| Hold DTO | `apps/server/src/commands/workstation-holds.ts` `holdDtosByDeskItem` (~364) | `passkeyKind: PASSKEY_APPROVABLE_KINDS.includes(kind)`: it decides whether the Desk item fetches the live approvals at all |

### What the landed grouped approvals give (A12.2)

- `GROUP_ID = /^g[0-9a-f]{9}$/`, `newGroupId()` (`held.ts`).
- `HeldStore.group(id, pairing?)`: the held members, oldest first.
- `groupHash(pairing, id, members)` (`held.ts` ~444): every member's id, kind, version and action hashes, in id order.
- `groupsOf(records, pairing)` (`held-groups.ts`): only groups of **two or more** are groups; a lone member is published
  and decided as a single item.
- `HeldStore.decideGroup(id, state, by: 'local' | 'passkey', shown: {hash?, members: [{id, version?}]})` (~677): a locked
  compare-and-set over every member that throws `HeldVersionMismatch`. It sets `state`, `decidedAt`, `decidedBy` and
  `groupHash` only. **It does not mark `passkey.usedNonce` and takes no extra patch.**
- `Approvals.decideGroup(gid, state, by, shown, audit?)` (~340): the wrapper with setup-pending refusal and
  `groupAuditEntries`. **The audit writer is a per-call argument, passed by the CLI and the page. `ApprovalsDeps` has
  no audit writer.** Its log line always says "on the workstation".
- `HeldRecord.actions[]` (`HeldActionSchema`): `tool.install` fields `tool, name, version, url, checksum, steps` for a
  checksum download (`toolAction`), or `tool, name, version, commands` with no checksum (`recipeToolAction`).
  `deps.install` fields `repo, dir, command, lockfile` (`none`, or `<file> sha256:<hex>` / `<file> not a plain file`
  separated by spaces), `scripts` (`script-free` | `allowed`) (`toolchain/ensure.ts` ~212–272). `path.write` has `{path}`.
- The runner's `tick` already logs "approved with a passkey" for `decidedBy === 'passkey'`.

### Gaps against this card

1. **No workstation identity in the challenge.** The binding to the workstation is implicit: the runner's random nonce
   is stored on its own record. Nothing in the signed data names the workstation, and the server cannot check that it is
   relaying to the workstation the challenge was made for.
2. **The request hash is `commandHash`, not what was shown.** `commandHash` covers the command. A held item can change in
   place (`HeldStore.update`, `annotate`, a newer shift of the same request through `requestKey`, a refreshed summary)
   while `commandHash` stays the same, and the challenge is not renewed. The value that covers everything shown and run
   is the S2 `version` (`heldVersion`: kind, summary, detail, replay, writes, action hashes, ranWithout). For a group it
   is `groupHash`.
3. **The decision is not a compare-and-set.** `onPasskeyAssertion` writes with `put` after reading, without the item lock
   or `expectedVersion`. An in-place change between the check and the write would be approved unseen.
4. **Trusted passkeys are not bound to a workstation.** `TrustedPasskey` pins rpId and origin only. One runner can host
   several pairings (`pairings.ts`, `host.ts`) and they share one policy dir.
5. **Groups cannot be passkey-approved** (publish sends no challenge, the assertion is refused), and `decideGroup` does
   not spend a nonce.
6. **The Desk button exists but shows nothing to compare** (no confirmation, no request code, no detail). Its
   `passkeyKind` gate is by kind name, so a group or an `env.ensure` never even looks for a live challenge.
7. **`StepUpDialog` / `auth/step-up.ts` are not usable here.** They are password or TOTP, verified by the server. The
   constraint is that the server alone can never open anything locally, so a server-verified step-up cannot be the
   authority. The existing WebAuthn assertion, verified by the runner against a locally trusted key, is the right
   primitive. Card requirement 5 says "otherwise build its own minimal passkey step-up"; the R22 code is that minimal
   step-up, and we reuse it.
8. **`ApprovalDeskItem.tsx` is the wrong component.** It is the card approval step (approve or send back a diff or
   design) and never shows runner holds. The runner-hold Desk item is `WorkstationHoldDeskItem.tsx`.

## Options

### Where the challenge is made

- **A. The runner makes it (as today) with a v2 preimage that names the workstation, the item, the kind and the request
  hash. The server and the browser recompute it as a check (recommended).** The runner stays the only source of the
  nonce and the only verifier. The server can refuse to offer or relay a challenge that is not bound to the workstation
  of the route, and the browser can refuse to sign one that does not match the item it shows. No server state is added.
- **B. The server makes the challenge** (as the registration does) and the runner checks a server signature. That gives
  the server a role in approval, which the constraints forbid, and it needs a server-to-runner key. Rejected.

### Challenge encoding

- **Line-based text preimage with a fixed prefix (recommended).** It is trivial to compute the same way in node and in
  the browser (`TextEncoder` + `crypto.subtle`), and every field is validated so it cannot contain a newline.
- `canonicalJson` would need the runner's `deploy-pin.ts` in the web bundle or a second implementation. Rejected.

### Where the Desk button lives

- **A. The existing `WorkstationHoldDeskItem` (A24), extended (recommended).** It already reads the live item from `GET
  /api/workstations/:id/approvals` and uses the shared hook. Add a confirmation with the request code and the binding
  check. The button also stays on the workstation approvals page.
- B. A new component on the `workstationLocalStep` notice (revision 1): superseded, because A24 replaced that notice with
  the hold item.
- C. `ApprovalDeskItem.tsx`: wrong component (gap 8).

### Which kinds a passkey may approve (owner decision, recorded)

The owner answered on 2026-12-02 (ledger a631a760): *also allow an environment setup (env.ensure, alone or as a group)
when every listed step is one the Standard profile would allow anyway: checksum-verified tool installs and dependency
installs with a pinned lockfile. Paths outside the code folder, tools without a checksum and DevOps runs outside the box
stay local.* The earlier answer "keep the three kinds only" (ledger 97e1ccbc) was given to the question whose
recommendation sat on the wrong option. The correction supersedes it.

So **K2 ships**: the three kinds, plus `env.ensure` within the rule below, plus a group whose members are all eligible.
DevOps tasks outside the box (K3) stay local.

## Recommendation

Challenge **A** (runner-made, v2 preimage: workstation, item, kind, request hash, nonce, expiry), Desk button **A**
(extend `WorkstationHoldDeskItem`), and kinds **K2** as decided.

The other parts:

- the request hash is the S2 `version` (the `groupHash` for a group);
- the passkey decision becomes a locked compare-and-set that also marks the nonce used, for single items and groups;
- trusted passkeys are bound to the workstation id they were offered for;
- the server and the browser recompute the binding before they offer, sign or relay.

Terminal and approvals-page approvals do not change.

## Design

### 1. Shared: the binding (`packages/shared/src/security/approval-challenge.ts`, new; export from `security/index.ts`)

The module is pure (no crypto import), so the runner, the server and the web each hash it with their own SHA-256.

```ts
export const APPROVAL_CHALLENGE_V = 2;
export interface ApprovalChallengeBinding {
  workstationId: string;   // the server's workstation id of this pairing (runner config.workstationId)
  itemId: string;          // held item id, or the group id (g + 9 hex) for a group
  kind: string;            // held kind, or 'group'
  requestHash: string;     // sha256 hex: the item's S2 version, or the groupHash
  nonce: string;           // base64url, from the runner
  expiresAt: string;       // ISO time
}
const FIELD = {
  workstationId: /^[A-Za-z0-9-]{1,100}$/, itemId: /^[a-z0-9]{6,32}$/, kind: /^[a-z0-9._-]{1,60}$/,
  requestHash: /^[0-9a-f]{64}$/, nonce: /^[A-Za-z0-9_-]{8,64}$/,
  expiresAt: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/,
};
/** Throws on any field outside its pattern (so no field can carry a newline). */
export function approvalChallengePreimage(b: ApprovalChallengeBinding): string {
  for (const [k, re] of Object.entries(FIELD))
    if (!re.test((b as Record<string, string>)[k] ?? '')) throw new Error(`bad approval binding field ${k}`);
  return [
    'guildwise.held-approval.v2',
    `workstation=${b.workstationId}`, `item=${b.itemId}`, `kind=${b.kind}`,
    `request=${b.requestHash}`, `nonce=${b.nonce}`, `expires=${b.expiresAt}`,
  ].join('\n');
}
```

Challenge = `base64url(sha256(utf8(preimage)))`.

`packages/shared/src/protocol/security.ts`:

- `HeldItemSchema` gains `requestHash: Sha256Hex.optional()` (always sent by a new runner) and `detail:
  z.string().max(8000).optional()`. The runner sends `detail` only for passkey-eligible single items, so the Desk can
  show what is approved. Detail is never a secret, as `HeldRecord.detail` already guarantees. A group shows
  `group.actions`.
- `HeldItemSchema.passkey` gains `v: z.literal(2).optional()`. Update the doc comment to the v2 preimage.
- `ApprovalPasskeyPayloadSchema` gains `requestHash: Sha256Hex.optional()`: the hash the browser showed. The runner
  compares it to give the precise reason "changed after it was shown". The cryptographic binding is the challenge; this
  field is only for the message.
- `PASSKEY_APPROVABLE_KINDS` (`security/index.ts`) gains `'env.ensure'` and `'group'`. The comment says that for these
  two the runner decides per item: it publishes a challenge only when every step is eligible. The runner's own rule stays
  the authority. `PasskeyApprovableKindSchema` follows automatically.

### 2. Runner

#### 2a. `policy/passkey.ts`

```ts
export function passkeyChallenge(b: ApprovalChallengeBinding): string {
  return createHash('sha256').update(approvalChallengePreimage(b), 'utf8').digest('base64url');
}
export function newPasskeyChallenge(b: Omit<ApprovalChallengeBinding, 'nonce' | 'expiresAt'>, now: number) {
  const nonce = randomBytes(18).toString('base64url');
  const expiresAt = new Date(now + PASSKEY_CHALLENGE_MS).toISOString();
  return { v: 2 as const, nonce, expiresAt, workstationId: b.workstationId, requestHash: b.requestHash,
           challenge: passkeyChallenge({ ...b, nonce, expiresAt }) };
}

export interface PasskeyCheckInput {
  assertion: ApprovalPasskeyPayload;
  request: {
    itemId: string; kind: string;        // 'group' for a group
    eligible: boolean;                   // passkeyMayApproveRecord / ...Group (section 2b)
    requestHash: string;                 // CURRENT version / groupHash, recomputed now
    workstationId: string;               // THIS pairing's config.workstationId
    passkey?: HeldPasskey | undefined;   // the stored challenge (one record, or the members' common one)
  };
  trusted: readonly TrustedPasskey[]; signCounts: Readonly<Record<string, number>>; now: number;
}
```

The checks run in this order. The first one that fails gives the reason, and nothing is written.

1. `!eligible` → `a passkey cannot approve <kind>: approve it on the workstation`
2. no challenge, or `v !== 2` → `no passkey challenge was published for this item`
3. `usedNonce` → `this challenge was already used`
4. `expiresAt < now` → `the challenge expired`; also refuse `expiresAt > now + PASSKEY_CHALLENGE_MS + 60 s` (a record
   the runner did not make)
5. `pk.workstationId !== request.workstationId` → `the approval was made for another workstation`
6. `pk.requestHash !== request.requestHash`, or `assertion.requestHash` set and `≠ request.requestHash` → `the request
   changed after it was shown: look again`
7. `pk.challenge !== passkeyChallenge({workstationId, itemId, kind, requestHash, nonce, expiresAt})` (all CURRENT
   values) → `the challenge does not belong to this request`
8. credential not in `trusted`, or `trusted.workstationId` set and `≠ request.workstationId` → `the passkey is not
   trusted for this workstation`
9. Then as today: client JSON, `webauthn.get`, `client.challenge === pk.challenge` (else `the assertion was not made
   for this request on this workstation`), origin, cross-origin, rpIdHash, UP, UV, sign count, signature.

Return `{ ok: true, credentialId, signCount, requestHash }`.

#### 2b. `policy/passkey-kinds.ts`

Keep `PASSKEY_KINDS`, `passkeyMayApprove(kind)` and the comment. Add the owner's rule to the comment, with the date and
the decision. Add record-level eligibility:

```ts
/** A single held record a passkey may approve: never one that asks for write folders. */
export function passkeyMayApproveRecord(r: HeldRecord): boolean {
  if (r.replay.writes?.length) return false;            // write folders need a LOCAL yes (p3 card 8)
  if (PASSKEY_KINDS.includes(r.kind)) return true;
  return envEnsureWithinStandard(r);
}
/**
 * Owner decision 2026-12-02: an environment setup whose every listed step is one the Standard profile allows anyway:
 * a checksum-verified tool download, or a dependency install with a pinned lockfile and no install scripts.
 * Paths, tools without a checksum, DevOps runs and internet stay local.
 */
const PINNED_LOCKFILE = /^(\S+ sha256:[0-9a-f]{64})( \S+ sha256:[0-9a-f]{64})*$/;
function envEnsureWithinStandard(r: HeldRecord): boolean {
  if (r.kind !== 'env.ensure' || !r.actions?.length) return false;   // a plan-less hold is never Desk-approvable
  return r.actions.every((a) =>
    (a.kind === 'tool.install' && !!a.fields.checksum && !a.fields.commands) ||
    (a.kind === 'deps.install' && PINNED_LOCKFILE.test(a.fields.lockfile ?? '') && a.fields.scripts === 'script-free'));
}
export const passkeyMayApproveGroup = (members: HeldRecord[]): boolean =>
  members.length >= 2 && members.every(passkeyMayApproveRecord);
```

Notes:

- The field names match `toolAction` / `recipeToolAction` / `depsAction` (`toolchain/ensure.ts`). `lockfile` must be all
  `sha256:` entries, so `none` and `<file> not a plain file` both fail.
- `scripts === 'script-free'` is stricter than the owner's words. Install scripts stay a separate local switch, so
  Standard does not run them without asking either. Say so in the docs.
- Any `path.write` makes the item local. This is stricter than "paths outside the code folder": a `path.write` action
  carries only `{path}`, so the runner cannot tell inside from outside without the ceiling. Under Standard, paths inside
  the code folder are not held anyway.
- Group members: a `test.recipe_egress` member is eligible. A `shift.start` (DevOps outside the box) member is not, so
  such a group stays local.

#### 2c. `policy/held.ts`

`HeldRecord.passkey` becomes:

```ts
passkey: z.object({
  v: z.literal(2).optional(),          // absent: a v1 challenge from 1.10.x, reissued at the next publish
  nonce: z.string(), challenge: z.string(), expiresAt: z.iso.datetime(),
  usedNonce: z.boolean().default(false),
  workstationId: z.string().max(100).optional(),
  requestHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  scope: z.enum(['item', 'group']).optional(),
  group: z.string().optional(),        // the group id when scope is 'group'
}).optional(),
```

`passkey` stays outside `heldVersion` and `groupHash` (as today), so a new challenge never changes the version.

`HeldStore.decideGroup`: when `by === 'passkey'`, every written member that has a `passkey` gets `passkey: {
...r.passkey, usedNonce: true }` in the same locked write. This needs no new argument: the store already knows `by`.
Add a unit test that a group decided by passkey cannot be decided again with the same challenge.

#### 2d. `policy/approvals.ts`

- `ApprovalsDeps` gains `workstationId: string` and an optional `audit?: (e: ApprovalAuditEntry & { device?: string })
  => void`. In `runner.ts`, where `Approvals` is built (~782, `passkeys: new PasskeyStore(pdir)`), pass
  `opts.config.workstationId` and a writer that calls `window/audit.ts audit(pdir, log, { ...e, device: e.device ??
  'passkey' }, now)`. The CLI and the page keep passing their own writer to `decideGroup`.
- Add a helper `requestHashOf(r) = r.version ?? heldVersion(r)`.
- `Approvals.decideGroup`: the log line says "with a passkey" when `by === 'passkey'`. When no `audit` argument is given,
  it falls back to `deps.audit`.
- **`publish()`**:
  - Single eligible record (`passkeyMayApproveRecord(r)`), and the policy has trusted passkeys: renew the challenge when
    it is missing, has `v !== 2`, is used, has less than 60 s left, has `workstationId ≠ deps.workstationId`, or has
    `requestHash ≠ requestHashOf(r)`. Write it with `held.update(id, (x) => ({ ...x, passkey }))` (under the lock), not
    `put`. Use `newPasskeyChallenge({ workstationId, itemId: r.id, kind: r.kind, requestHash: requestHashOf(r) }, now)`.
  - The published item adds `requestHash: requestHashOf(r)`, `detail: capDetail(r.detail, 8000)` (eligible items only)
    and `passkey.v: 2`. Replace `passkeyMayApprove(rec.kind)` with `passkeyMayApproveRecord(rec)` in the publish
    condition.
  - Non-eligible items get `requestHash` only.
  - Group item (from `groupsOf`; `kind 'group'`, `id g.id`, `commandHash = g.hash`): add `requestHash: g.hash`. When
    `passkeyMayApproveGroup(g.members)` and there are trusted passkeys, make sure **every member** carries the same
    challenge object `{ v: 2, scope: 'group', group: g.id, requestHash: g.hash, workstationId, ... }`, made with
    `newPasskeyChallenge({ workstationId, itemId: g.id, kind: 'group', requestHash: g.hash }, now)`. Reissue it to all
    members (each with `held.update`) when any member lacks it, differs, or fails the renew rules above. Publish
    `passkey` on the group item.
- **`onPasskeyAssertion(a)`**:

  ```ts
  if (GROUP_ID.test(a.itemId)) return this.onGroupAssertion(a);
  const r = held.get(a.itemId);  // pairing, state, setupPending: as today
  const check = checkPasskeyAssertion({ assertion: a, request: {
      itemId: r.id, kind: r.kind, eligible: passkeyMayApproveRecord(r),
      requestHash: requestHashOf(r), workstationId: deps.workstationId, passkey: r.passkey },
    trusted: policy.passkeys, signCounts, now });
  if (!check.ok) { log.warn(...); deps.audit?.({ action: 'passkey.refused', target: `${r.kind} ${r.id}`, after: { reason } }); return { ok: false, reason }; }
  passkeys.noteSignCount(check.credentialId, check.signCount);
  try {
    held.decide(r.id, 'approved', 'passkey', { passkey: { ...r.passkey!, usedNonce: true } }, check.requestHash);
  } catch (e) {
    if (e instanceof HeldVersionMismatch) return { ok: false, reason: 'the request changed after it was shown: look again' };
    return { ok: false, reason: 'no such held item' };   // already decided or removed: never a second use
  }
  deps.audit?.({ action: 'held.approve', device: 'passkey', target: `${r.kind} ${r.id}`,
          after: { credential: check.credentialId.slice(0, 12), requestHash: check.requestHash, workstationId } });
  await this.tick(); return { ok: true };
  ```

  `decide` with `expectedVersion` is the compare-and-set (gap 3). It sets `usedNonce` and `state` in one locked write,
  so the challenge is used at most once.
- **`onGroupAssertion(a)`** (replaces the "a group is approved on this computer" refusal):
  - `members = held.group(gid, deps.pairing)`. Refuse `no such held item` if there are fewer than 2.
  - Setup pending: refuse, as for a single item.
  - Every member must carry an identical `passkey` with `scope 'group'` and `group === gid`. Otherwise refuse with `no
    passkey challenge was published for this item`.
  - `hash = groupHash(deps.pairing, gid, members)`.
  - Run `checkPasskeyAssertion` with `itemId gid`, `kind 'group'`, `eligible: passkeyMayApproveGroup(members)`,
    `requestHash: hash` and the common challenge.
  - Then `this.decideGroup(gid, 'approved', 'passkey', { hash, members: members.map((m) => ({ id: m.id, version:
    requestHashOf(m) })) })`. `HeldVersionMismatch` means the group changed: refuse with `the request changed after it
    was shown: look again`, and the item stays held. The usedNonce marking happens in `HeldStore.decideGroup` (§2c), and
    the audit lines come from `groupAuditEntries` through `deps.audit`.
- `onPasskeyOffer`: store `workstationId: deps.workstationId` in the offer record.

#### 2e. Trusted passkeys bound to the workstation (`schema.ts`, `grants.ts`, `passkey-store.ts`, `policy/cli.ts`, `window/api.ts`)

- `TrustedPasskeySchema` gains `workstationId: z.string().min(1).max(100).optional()`. The field is additive and the
  seal is unchanged (it is written through the policy store like any other grant). `OfferRecordSchema` gains the same
  optional field.
- `grants.passkeyTrust` copies `o.workstationId`. Trusting stays local only, through the CLI `passkey trust` or the
  approvals page `passkey.trust`. The server still only offers.
- An entry without `workstationId` (trusted under 1.10.x) stays valid for any pairing of its pinned origin, as today.
  `passkey list` and the approvals page show it as "any workstation on `<origin>`, trust again to bind it". For bound
  entries, showing the workstation id (shortened) is enough. No migration.
- Enrolment from the installer (A12.4) can list pending offers and trust them with the same grant. Nothing more is needed
  here.

#### 2f. What does not change

- `gate.ts` and the trust profile are not touched.
- `cli.ts approve|deny`, the page's `held.approve|deny` and group decide, and `runApproved` stay as they are. R2 job
  memory and write folders still open only on `decidedBy === 'local'`.
- For `env.ensure`, the run-time `approvedActions` check applies to a passkey decision exactly as to a local one (it
  reads `r.actions`, not `decidedBy`).
- `onRemoteDeny` (A24) is unchanged.

### 3. Server

- `commands/passkeys.ts`: add `approvalBindingOk(workstationId, item)`. It returns true when `item.passkey?.v === 2`,
  `item.requestHash` is set, and `sha256b64url(approvalChallengePreimage({ workstationId, itemId: item.id, kind:
  item.kind, requestHash: item.requestHash, nonce: item.passkey.nonce, expiresAt: item.passkey.expiresAt })) ===
  item.passkey.challenge`. A throw from the preimage counts as false.
  - `workstationApprovals`: `allowed = isPasskeyKind(i.kind) && !!i.passkey && approvalBindingOk(workstationId, i)`.
    Otherwise the passkey is dropped (`passkeyApprovable: false`). An older runner (v1) therefore gets no button: its
    owner approves locally or updates the runner.
  - `relayPasskeyApproval`: after the current checks, `if (!approvalBindingOk(...)) throw conflict('passkey_binding',
    'This approval request is not bound to this workstation and request. Approve it on the workstation.')`. If
    `body.requestHash` is set and differs from `item.requestHash`, throw `conflict('held_item_changed', 'This request
    changed after you opened it. Look again.')`. Forward `requestHash` in the `approval.passkey` payload.
  - `PasskeyApprovalRequestSchema` (`packages/shared/src/api/passkeys.ts`) is `ApprovalPasskeyPayloadSchema` without
    `itemId`, so it gets the optional `requestHash` automatically.
- `commands/workstation-holds.ts holdDtosByDeskItem`: `passkeyKind` uses the widened `PASSKEY_APPROVABLE_KINDS`, so a
  group and an `env.ensure` hold also fetch the live list. Its meaning is "a passkey may be able to approve this kind;
  the live item says whether it can now". The real gate stays the live `passkeyApprovable`. Update the field comment in
  `packages/shared/src/api/workstation-holds.ts`.
- No new route, table or migration.

### 4. Web

- **`apps/web/src/lib/approval-challenge.ts`** (new): `async approvalChallengeMatches(workstationId, item):
  Promise<boolean>`. It builds the shared preimage, hashes it with `crypto.subtle.digest('SHA-256', new
  TextEncoder().encode(p))`, encodes the result as base64url and compares it to `item.passkey.challenge`. It returns
  false on any throw.
- **`apps/web/src/api/queries/passkey-approval.ts` `usePasskeyHeldApproval`** (exists, A24): before
  `startAuthentication`, await `approvalChallengeMatches(workstationId, item)`. On a mismatch, set the error "This
  request is not bound to this workstation. Approve it on the workstation." and never prompt. The relay body adds
  `requestHash: item.requestHash`. The approvals page and the Desk both get this through the hook.
- **`apps/web/src/components/WorkstationHoldDeskItem.tsx`** (exists, A24): **Approve with passkey** opens a
  `ConfirmDialog` instead of prompting at once. The dialog shows:
  - the workstation name and the summary;
  - the live `detail` (`<pre>`, scrolls, max height) for a single item, or `GroupSteps` from the live
    `group.actions` / `group.ranWithout` for a group;
  - "Request code `<first 12 hex of requestHash>`" and "valid until `<time>`".

  Confirm runs `approve(live2)`. After the relay, show the relay status from the live `relays` (move `RelayStatus` from
  `WorkstationApprovals.tsx` to a shared component). The live query keeps today's rule (only when `passkeyKind` and the
  hold is open and online). It polls only while the dialog is open or a relay is `sent`; otherwise it fetches once with
  `staleTime` 30 s. A Desk with many holds then does not poll every few seconds.
- `WorkstationApprovals.tsx`: shows `Request code <hash12>` beside each approvable item, and uses the moved
  `RelayStatus`. No other change.
- **`ApprovalDeskItem.tsx`: no change** (gap 8). **`StepUpDialog`: no change** (gap 7). No "Confirm it's you" on top:
  the assertion itself is user-verified (UV), and the runner checks that.
- The runner's approvals page (`window/static/window.js`) shows `Request code <hash12>` beside each held item and group.
  The owner can then compare the Desk with the machine. It is a display-only addition (the page API already has the
  version and the group hash).

### 5. Data and message flow

```
runner hold → publish: challenge = H(v2 | ws | item | kind | version|groupHash | nonce | exp) stored sealed on record(s)
  → approvals.held {requestHash, detail, passkey{v:2,...}} → server keeps in conn (no DB)
Desk hold item (WorkstationHoldDeskItem) → GET approvals (server drops unbound challenges)
  → dialog shows request code → browser recomputes challenge → WebAuthn get (UV) → POST .../passkey {assertion, requestHash}
  → server rechecks binding → runner command approval.passkey
  → runner: checkPasskeyAssertion (current ws, current hash, trusted+bound key, signature) → decide / decideGroup CAS (+usedNonce)
  → tick → execute → item leaves list, hold closes; relay status 'accepted' (or 'refused: <reason>', hold stays)
```

### 6. Docs

- `docs/RUNNER.md`:
  - ~996: change "A redeploy at a new commit and a recipe change can also be approved with a passkey from the web page
    `/workstations/:id/approvals`" to say that the Desk and the workstation Approvals page can approve with a passkey,
    and which items: the three kinds, an environment setup within the owner's rule, and a group made only of those. Give
    the v2 binding (workstation id, item, kind, request hash = version or group hash, nonce, 5 min) and the runner's
    checks in order with their refusal texts. List what a passkey can never approve. Say that trusted passkeys are bound
    to the workstation they were offered for (older entries cover any workstation of their origin; trust again to bind
    them), and that terminal and page approvals are unchanged. Mention the request code on both screens.
  - ~1015: "A passkey never approves a group" becomes "a passkey approves a group only when every step is eligible".
  - ~1034 command table: `passkey list` shows the bound workstation.
  - The existing note that write folders and R2 memory open only on a local yes stays.
- `docs/USER-GUIDE.md`:
  - §3.4 (~396): change "Two kinds, a redeploy at a new commit and a recipe change, can also be approved with a passkey"
    to the new list.
  - §4.15 "Approving on the workstation" (~1329): describe the Desk button, the dialog with its request code, the
    refusals the owner may see ("made for another workstation", "changed after it was shown", "already used",
    "expired", "not trusted for this workstation"), and that the passkey must be trusted on the machine first.
- The same claims in `docs/assistant/product-facts.md`, `apps/web/src/help/articles/workstations-and-installer.md`,
  `apps/web/src/help/page-help-content.ts` and the assistant pack under `apps/server/src/assistant/pack` (regenerate it
  as the repository does). Grep for "passkey".

## Acceptance criteria → design → tests

| AC | Design | Tests |
| --- | --- | --- |
| A held action approved from the Desk with an enrolled passkey; the runner runs it | §4 Desk item, §3 relay, §2d `onPasskeyAssertion` / `onGroupAssertion` → `decide` / `decideGroup` → `tick` → `execute` | runner `policy-passkey.test.ts`: a valid v2 assertion approves and executes a `recipe.write`, an eligible `env.ensure`, and a group of two eligible members. Web `workstation-hold-desk-item` test: confirm dialog with request code, relays with `requestHash`. Server relay test |
| Signed for another workstation → refused, hold stays | §2a steps 5, 7 and 9; §3 `approvalBindingOk` | runner: a record whose challenge was made for ws A, checked by `Approvals` with ws B → `made for another workstation`, item still `held`; an assertion over ws B's challenge relayed to ws A → refused. Server: an item whose challenge recomputes only for another workstation id → no button and relay 409 `passkey_binding` |
| Request changed after display → refused | request hash = S2 version / groupHash (§2a step 6, §2d CAS) | runner: `held.update` / `annotate` after the challenge → refused `changed after it was shown`; a race between check and decide (mismatch thrown) → refused; a group member added or changed → refused. Server: `body.requestHash` ≠ item → 409 `held_item_changed`. Web: challenge does not recompute → no WebAuthn call |
| Replayed or expired → refused | `usedNonce` set in the same locked write as `state` (single and group); expiry and the far-future guard | runner: the same assertion twice (second → `no such held item` / `already used`), single and group; expired; `expiresAt` too far ahead; a v1 challenge |
| A key not enrolled locally cannot approve, even if the server says so | trusted list only from the sealed `policy.json`; `workstationId` binding (§2e) | runner: the server's `credentialIds` includes an offered-but-untrusted key → refused; a key trusted for another workstation id → refused; a legacy entry without id → accepted (documented) |
| Eligibility (owner decision) | §2b | runner: `env.ensure` with a checksum tool and a script-free pinned deps install → eligible; with a tool without checksum, `scripts: allowed`, `lockfile: none` or `not a plain file`, a `path.write`, no actions, or `replay.writes` → not eligible (no challenge published, assertion refused); a group with a `shift.start` member → not eligible |
| Terminal and local page approvals unchanged | §2f | existing `policy-approvals`, `held-groups`, `window-server`, `quiet-approvals*` suites green with no change; one new test: an item with a v2 challenge is approved through `decide` (CLI path) and the page's `held.approve` |
| E2E on UAT | — | tester, `e2e/**`: a virtual authenticator (CDP `WebAuthn.addVirtualAuthenticator`, `isUserVerified: true`); register a passkey, trust it on the runner (`passkey trust` or the approvals page), hold a `recipe.write`, approve from the Desk hold item, assert the item leaves and the runner log line. Wrong workstation: a second paired runner and a forged relay (API) → refused. Changed request: annotate or replace the held item after the dialog opens → refused |

Unit suites the builder runs, per file:

- runner: `policy-passkey`, `policy-approvals`, `held-groups`, `window-server`, `policy-schema`, `policy-integrity`;
- server: `passkeys`, `workstation-holds`;
- shared: `security-contracts`, plus a new `approval-challenge` test with fixed vectors. The runner, server and web tests
  use the same vectors, so all three hash the same bytes;
- web: `workstation-approvals`, `local-command`, and the Desk hold item test.

The E2E suite is for the testers.

## Assumptions about the landed dependencies (checked against 7d330478)

1. Group API (A12.2): **holds.** `HeldStore.group(id, pairing?)`, `groupHash(pairing, id, members)`,
   `HeldStore.decideGroup(id, state, by, shown)` (compare-and-set, `HeldVersionMismatch`), `GROUP_ID` g + 9 hex, a group
   published as one `HeldItem` (`kind 'group'`, `commandHash = groupHash`). Groups exist only at two or more members.
2. Action fields (A12.2): **holds.** `tool.install` has `checksum` (download) or `commands` (recipe). `deps.install` has
   `lockfile` and `scripts`. The value format is now spelled out in §2b.
3. `decideGroup` spends the nonce and `Approvals` has an audit writer: **did not hold.** `decideGroup` sets no
   `usedNonce` and takes no patch. Audit is a per-call argument of `Approvals.decideGroup`. The fix is in §2c (mark
   `usedNonce` when `by === 'passkey'`) and §2d (optional `deps.audit`, wired in `runner.ts`).
4. Trust profile (A12.1): **holds.** `gate.ts` is not touched. The owner's rule is defined from action fields and stays
   within what Standard runs without asking (`env-plan.ts`: checksum downloads run; dependency installs are the only
   held class the rule admits, and only script-free with a pinned lockfile).

## Risks

- **The server serves the web page.** A malicious server can describe an item one way while the runner holds another
  of the same eligible kind. The browser and server binding checks catch a buggy or misrouted server, not a hostile
  one. The real limits are the eligibility rule (§2b), the request code shown on the runner's own page and log, and that
  nothing the server sends can add a trusted key. This is why widening stays an owner decision. Say it plainly in the
  docs.
- **Upgrade:**
  - v1 challenges in flight are refused once (the item is reissued at the next publish, within the poll).
  - A new server with an old runner shows no Desk button (no `v: 2`), so the owner approves locally.
  - An old server with a new runner relays without the binding check; the runner still checks everything.
- **Group challenge on several records:** a crash while it is being written leaves members with different challenges.
  Verification refuses and `publish` reissues. Nothing widens.
- **Detail size:** at most 8000 characters per eligible item, at most 200 items. The server keeps it in memory only.
- **Desk polling load:** handled by the poll option (§4).
- **Several pairings on one machine:** legacy trusted passkeys stay usable across pairings of the same origin until
  re-trusted. This is documented, not migrated.

## Size and order

About 600–800 changed lines across runner policy, shared, server, web and docs. The risk tier is already large. A12.2
and A24 have landed, so the single-item part and the group part can be built in one pass.

## What changed in this revision

- **Assumption 3:** `decideGroup` does not spend the nonce, and `Approvals` has no injected audit writer. §2c now marks
  `usedNonce` inside `HeldStore.decideGroup` when `by === 'passkey'`. §2d adds an optional `deps.audit`, wired in
  `runner.ts` (~782, not ~731), and a passkey log line in `Approvals.decideGroup`.
- **Owner decision recorded (ledger a631a760):** K2 ships. There is no `PASSKEY_ENV_ENSURE` flag. `'env.ensure'` and
  `'group'` join the shared `PASSKEY_APPROVABLE_KINDS`. The lockfile test is exact: every entry must be `sha256:`.
- **Desk (landed A24 code):** the Desk hold item `WorkstationHoldDeskItem.tsx` and the shared hook
  `usePasskeyHeldApproval` already exist. The new `HeldPasskeyApprove` component, the extracted hook and the
  `heldItemId` notice data are dropped. Instead, the hook gains the binding check and `requestHash`, the hold item gains
  the confirmation with the request code, and the hold DTO's `passkeyKind` follows the widened list.
