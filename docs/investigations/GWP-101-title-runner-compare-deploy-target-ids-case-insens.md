# Runner: compare deploy target ids case-insensitively

## Question

`deployPinCommitTargets` lists the deploy targets whose pinned deploys also bind the commit. A new commit for one of
those targets must be held as `deploy.commit_redeploy`, which needs the passkey. The list is written in lowercase, but
`pinsCommitFor` compares the target id from the gate payload exactly as it arrives. The payload schema
(`target.id: z.uuid().nullable()`) accepts uppercase. So a listed target sent in uppercase counts as unlisted, and a
pinned deploy at a new commit runs **without** asking.

How do we make every store and compare of a target id case-insensitive, without breaking existing pins and approvals?

## Findings

| Place | File | Today |
|---|---|---|
| `pinsCommitFor` | `apps/runner/src/policy/schema.ts:325` | `list.includes(targetId)`: no normalising on either side. **This is the bypass.** |
| `gateDeploy` | `apps/runner/src/policy/gate.ts:211` | `bind = pinsCommitFor(policy, p.target.id)` with the raw payload id. If `bind` is false and the base pin matches, the result is `run`. |
| `deployPinCommitTarget` | `apps/runner/src/policy/grants.ts:167` | Lowercases the new id. Does not normalise existing entries, so removing a hand-edited uppercase entry does nothing, and adding the same id again can leave a second entry that differs only in case. |
| `deployPinHeld` | `grants.ts:184` | `pinsCommitFor(p, targetId)`. With an uppercase id it adds only the base pin, never the bound one. |
| `heldDeployTargetId` | `grants.ts:194` | Returns the raw `parsed.data.target.id`. |
| `approve` | `apps/runner/src/policy/cli.ts:201-245` | Uses `heldDeployTargetId` and `pinsCommitFor` for the `--pin` text and for `deployPinHeld`. |
| `deploySettings` / `resolveDeployTarget` | `cli.ts:456-500` | A UUID is lowercased with `.toLowerCase()`, and `seen.some(t => t.id === id)` is a raw compare. |
| `deploySettingsShow` | `cli.ts:507` | Goes through `deployTargetRows`. |
| `DeployTargetsSeen.record` / `list` | `apps/runner/src/policy/deploy-targets-seen.ts` | `record` lowercases. `list` returns the stored ids as they are (an older or hand-edited file may hold uppercase). |
| `deployTargetRows` | `deploy-targets-seen.ts:88` | `pinsCommitFor(p, t.id)` and `rows.some(r => r.id === id)`: raw. |
| window `applyChange` `deploy.pinCommit` | `apps/runner/src/window/api.ts:758-780` | Lowercases `c.target`, then checks with raw `includes(id)`: once for "already listed" and once in the audit read-back. Seen check `t.id === id` is also raw. |
| window approve | `api.ts:589-593` | `heldDeployTargetId` → `deployPinHeld`. |
| window `buildState` | `api.ts:329-330` | `deployTargetRows`. |
| `deployPinHashes` | `apps/runner/src/policy/deploy-pin.ts:26` | Puts the raw `p.target.id` into both the base and the bound hash. |

The only gate caller of `pinsCommitFor` is `gateDeploy`. Nothing else in `src/` compares deploy target ids for a
policy decision. `delivery/deploy-keys.ts` `deploySsh` and the signing artefact lookup in `runner.ts` also use
`target.id`, but they only look up keys or files: a miss there fails the deploy, it never skips an approval. They are out
of scope.

### How the bypass actually happens

1. The server sends a deploy for listed target `T` with the id in uppercase. `bind` is false, so the hold is `deploy.exec`.
2. The owner approves with `--pin`. `deployPinHeld` also sees "unlisted", so it stores only the **base** hash.
3. The next deploy arrives with the same uppercase id and a new commit. `bind` is false and the base pin matches, so the
   result is `run`. No passkey was asked for.

## Decision: the pin hash keeps the target id as received

This is the open question from planning.

**Option A (chosen): normalise only where a target id is compared or stored as policy. `deployPinHashes` stays as it is.**

- Every hash that already exists stays the same, byte for byte. **Every pin and approval recorded before this change
  still matches** what it matched before. No migration is needed. This meets the "do not invalidate existing pins"
  constraint.
- The security fix does not depend on the hash. Whether the commit must match is decided by `bind`. Once `bind` is
  normalised, a listed target in any case needs the **bound** hash. The bound hash includes the commit, so a new commit
  misses and is held.
- A case variant of one id hashes differently. That is a stricter result, not a looser one: a deploy whose id case
  changed is treated as a different command and held as `deploy.exec` (local yes). It is never let through.
- One visible effect: a pin made before the fix for an uppercase-id deploy to a listed target holds only the base hash
  (step 2 above). After the fix, the next deploy of that command is held as `deploy.commit_redeploy`, even at the same
  commit. One passkey or local approval with `--pin` then adds the bound hash. This is the intended correction, not a
  regression.

**Option B (rejected): lowercase `target.id` inside `deployPinHashes`.** Hashes of lowercase ids would stay the same, but
every pin recorded for an uppercase id would stop matching and need a new local approval. That breaks the constraint.
It would also change a hash input that the "shows the command as received" display and the approvals text rely on.
It gives no security benefit over A.

**Display stays as received.** `describeDeploy` and the hold summary still show the payload id unchanged (the existing
test "shows the command as received" pins this).

## Decision: what fail-closed means for an id that is absent or unusable

- `null` / `undefined` means **the target has no id**. The payload schema allows this, and GWP-89 documents and tests it:
  only `"*"` binds such a target (`policy-gate.test.ts` "a target without an id is bound only by "*"", and
  `policy-schema.test.ts` `pinsCommitFor(listed, null) === false`). These tests must pass unchanged, so this stays.
- **A value that is present but cannot be normalised** (not a string, empty, or whitespace only) cannot reach
  `gateDeploy` today, because zod rejects it first. If it ever does reach `pinsCommitFor`, it returns **true** (bind to the
  commit, so the passkey or local yes is needed). It is never treated as unlisted-and-allowed.
- `deployPinCommitTarget` and `applyChange` refuse such a value with an error or a 400, as they do today for a non-UUID.

## Design

### New module `apps/runner/src/policy/target-id.ts` (no imports)

```ts
/** The canonical form of a deploy target id: trimmed and lowercase. Null when it is not a usable string. */
export function normalizeTargetId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return s ? s : null;
}

/** Does this deploy-target list hold `id` (in any case)? `id` must already be normalised. */
export function listsTarget(list: readonly string[], id: string): boolean {
  return list.some((t) => normalizeTargetId(t) === id);
}
```

All target id normalising goes through this module. Every `.toLowerCase()` on a target id in the files below is
replaced by `normalizeTargetId`. `PIN_COMMIT_ALL` (`'*'`) passes through the helper unchanged.

### `schema.ts`: `pinsCommitFor`

```ts
export function pinsCommitFor(p: Policy, targetId: string | null | undefined): boolean {
  const list = p.deployPinCommitTargets;
  if (list.includes(PIN_COMMIT_ALL)) return true;
  if (targetId === null || targetId === undefined) return false; // a target without an id: only "*" binds it
  const id = normalizeTargetId(targetId);
  if (id === null) return true; // present but unusable: fail closed (the passkey / local yes is needed)
  return listsTarget(list, id);
}
```

Leave the zod schema as it is (`PinCommitTarget` keeps `z.uuid()`). Do not lowercase it in a transform: that would
change the file schema and the round-trip tests. Update the doc comment on `deployPinCommitTargets` to say "compared
case-insensitively, written lowercase".

### `gate.ts`: `gateDeploy`

No code change is needed once `pinsCommitFor` is fixed, because `bind` comes from it. Add a short comment that the
target id is compared case-insensitively. Do **not** rewrite `p` and do not touch `deployPinHashes`, `kind`,
`commandHash` or `detail`.

### `grants.ts`

- `deployPinCommitTarget(p, targetId, on)`:
  ```ts
  const id = normalizeTargetId(targetId);
  if (id === null || !UUID_RE.test(id)) throw new Error('a deploy target id is a UUID');
  const cur = p.deployPinCommitTargets;
  if (!on && cur.includes(PIN_COMMIT_ALL)) throw new Error(PIN_COMMIT_ALL_IS_ON);
  // existing entries normalised too (a hand-edited uppercase entry): no case duplicates, and removal works
  const kept = [...new Set(cur.map((t) => normalizeTargetId(t) ?? t))];
  const next = on ? [...new Set([...kept, id])] : kept.filter((t) => t !== id);
  ```
  The order is kept: the existing test expects `[T2, T1]` after adding T1.
- `deployPinHeld`: no change needed (it goes through `pinsCommitFor`). The tests cover it.
- `heldDeployTargetId`: return `parsed.success && parsed.data.target.id !== null ? normalizeTargetId(parsed.data.target.id) : null`.
  An unusable id gives null (no id). `approve` then goes through `pinsCommitFor`, which already handles null.

### `cli.ts`

- `resolveDeployTarget`: `if (grants.UUID_RE.test(t)) return normalizeTargetId(t) as string;`
- `deploySettings`: replace the "not seen yet" check with `seen.some((t) => normalizeTargetId(t.id) === id)`.
- `approve`: no change (it uses the normalised `heldDeployTargetId`, and the `--target` hint now prints lowercase).
- `deploySettingsShow`: no change (it goes through `deployTargetRows`).

### `deploy-targets-seen.ts`

- `record`: `id: normalizeTargetId(id)` (instead of `id.toLowerCase()`). Return early when it is null.
- `list`: after `safeParse`, push `{ ...r.data, id: normalizeTargetId(r.data.id) ?? r.data.id }`. Older or hand-edited
  files then list lowercase, and `record`'s de-duplication works.
- `deployTargetRows`: seen rows use the normalised id. For the list entries:
  ```ts
  for (const raw of p.deployPinCommitTargets) {
    const id = normalizeTargetId(raw);
    if (id === null || id === PIN_COMMIT_ALL || rows.some((r) => r.id === id)) continue;
    rows.push({ id, name: null, env: null, kind: null, projectKey: null, pinCommit: true, seen: false });
  }
  ```

### `window/api.ts`: `applyChange` `deploy.pinCommit`

```ts
const id = normalizeTargetId(c.target);
if (id === null) return refuse(400, 'Not a deploy target id.');
const cur = deps.policy.get();
if (c.on && !listsTarget(cur.deployPinCommitTargets, id) &&
    !seenDeployTargets(deps).some((t) => normalizeTargetId(t.id) === id))
  return refuse(403, 'This deploy target has not been seen on this computer.');
...
return policyChange(`deployPinCommitTargets:${id}`,
  (p) => grants.deployPinCommitTarget(p, id, c.on),
  (p) => listsTarget(p.deployPinCommitTargets, id));
```

`buildState` and the approve path need no direct change: they use `deployTargetRows` and `heldDeployTargetId`.

### Unchanged on purpose

- The `deploy.commit_redeploy` action name, the policy schema, the gate payload schema, `deployPinHashes`, and every
  UUID validator (uppercase is still accepted, and normalising happens after validation).
- `setup.ts`, which writes only `'*'`.
- No server, web or Guildwise-Cloud change. The USER-GUIDE does not state that target ids are case-sensitive, so it
  needs no docs change.

## Risks

- **Circular import**: `target-id.ts` must import nothing from `schema.ts` or `grants.ts`.
- **Audit keys**: these were already lowercase (`deployPinCommitTargets:${id}`). The window-server audit test is unaffected.
- **Rewrite on toggle**: any per-target toggle rewrites hand-edited uppercase entries to lowercase. That is intended (it
  makes them canonical), and the semantics stay the same.
- **Old base-only pins**: see Option A. One extra approval for uppercase-id deploys to listed targets. Say this in the
  handoff and the release notes if there are any.

## Acceptance criteria → design → tests

| Criterion | Where | Test (vitest, `apps/runner/test`) |
|---|---|---|
| Listed target, UPPERCASE id, new commit → `deploy.commit_redeploy` | `pinsCommitFor` used by `gateDeploy` | `policy-gate.test.ts`, new cases in "per deploy target": pins `[h.base, h.bound]` built from the **uppercase** payload (the realistic case), plus a variant with only `h.base` (the pre-fix pin). Both at a new commit → `hold` / `deploy.commit_redeploy`, never `run`. |
| Mixed case at the gate held the same way | same | Same test with the first half uppercase. |
| `pinsCommitFor` upper/mixed asked, uppercase stored, unusable id | `schema.ts` | `policy-schema.test.ts`: asked upper/mixed/lower → true. Stored `[T1.toUpperCase()]`, asked lower → true. Unlisted in any case → false. `null` → false (unchanged). `''`, `'  '`, `42 as unknown as string` → true. |
| CLI mixed case stored lowercase, no duplicate, removal in another case | `deployPinCommitTarget`, `resolveDeployTarget` | `policy-approvals.test.ts` "deploy pin-commit": `on --target <mixed>` → `[lower]`. Again with UPPER → still `[lower]`. `off --target <UPPER>` → `[]`. A stored uppercase entry (via `store.update`), then `on` with lowercase → one entry. `off` removes it. `deploySettingsShow` rows show lowercase. |
| Approve for an uppercase hold resolves against the listed target | `heldDeployTargetId`, `deployPinHeld` | `policy-approvals.test.ts`: as "approve --pin honours the deploy target", but `deployPayload(LISTED.toUpperCase())` → `deployPins` gets base + bound and the text matches `/AT THIS COMMIT/`. A unit test that `heldDeployTargetId` returns lowercase. |
| `applyChange` stores lowercase. Rows show an uppercase-seen target as pinned | `api.ts`, `deployTargetRows`, `DeployTargetsSeen.list` | `deploy-targets-seen.test.ts`: `deployTargetRows(policy[T1], [{...seen, id: T1.toUpperCase()}])` → one row, id lowercase, `pinCommit: true`. List `[T1.toUpperCase()]` with T1 seen → one row. `window-server.test.ts` (it records seen targets with a real `DeployTargetsSeen` in the test dir): record T1 in UPPER, then `/api/state` shows it lowercase. `deploy.pinCommit` with a mixed-case target → 200, policy `[lower]`, and the row shows `pinCommit: true`. Off in UPPER → `[]`. |
| Unlisted target in any case behaves as before | `pinsCommitFor` | `policy-gate.test.ts`: unlisted target in UPPER with a base pin and a new commit → `run`. |
| Existing GWP-89 suites pass unchanged, typecheck and lint clean | — | `policy-gate`, `policy-schema`, `policy-approvals`, `deploy-targets-seen`, `window-server`, `setup`. `pnpm --filter ./apps/runner typecheck`, `pnpm lint`. |

Tests that make temp dirs under `~/.aom-test` (`deploy-targets-seen`, `window-server`, `policy-approvals`) may fail with
EROFS in the handoff-check sandbox. This is accepted as environmental (decision of 2026-12-06): report it, do not work
around it.
