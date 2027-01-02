# GWP-629: core CI, four red tests after GWP-598 and GWP-600

## 1. The question

Core CI run 51611555307 on `ea549ab1b` (origin `development`) fails four tests:

1. `apps/runner/test/quiet-approvals.test.ts` › "S2 classification" (GWP-598 added `devops.repair`).
2. `apps/server/test/p3-ceo-devops-again.test.ts` › both "B1" cases (expect `recommended`, get `refused`).
3. `apps/server/test/platform-devops-guard-ceo.test.ts` › "off the platform project the same text goes its usual way" (same).
4. (Part 3, no red test yet) the refusal text for a production deploy gives the reason "Deleting projects, data or anything
   that cannot be brought back".

For each part: does `development` already have the fix, and if not, what is the fix.

## 2. Is any part already fixed on development?

No. This card branch is based on `ea549ab1b`, the very commit CI failed on, and it is origin's `development` at the start of
this shift. Checked:

- Part 1: `pnpm --dir apps/runner exec vitest run test/quiet-approvals.test.ts -t "S2 classification"` fails on the base
  with `devops.repair: expected false to be true` (`quiet-approvals.test.ts:1006`). `JOB_KEY_FIELDS.devops`
  (`apps/runner/src/policy/held.ts:234`) has no `repair`, `BOOKKEEPING.devops` neither.
- Part 2: the server tests need Postgres (not reachable from the design shell), so they were not run here. The code path
  (section 4) shows the outcome is `refused`, which matches the CI log. The tests still expect `recommended`.
- Part 3: `OWNER_ONLY_OF_RESERVED.devops_destructive` is still `'deletion'` (`packages/shared/src/ceo/owner-only.ts:49`).

The builder still runs each named test first (card test plan, step 1) in case `development` moves before the build.

## 3. Part 1: `devops.repair` in the job key (apps/runner)

### Findings

- `DevopsShiftSchema.repair` (`packages/shared/src/devops/index.ts:309`) is `RepairRequestSchema`, a discriminated union
  on `action` with strict, typed `params` per action (`packages/shared/src/devops/repair.ts:99`).
- `jobProjection` (`apps/runner/src/policy/held.ts:322`) is an allowlist: a `devops` field not in `JOB_KEY_FIELDS.devops` is
  left out of the R2 key, and on a match the APPROVED body runs (`rebind`). So today a yes for one repair matches a
  shift start with any other repair (or none), and the approved repair runs instead. That is the security reason for the
  test, not only a classification gap.
- `canonicalJson` sorts object keys, so putting the whole `repair` object in the key ties it to the exact action and every
  parameter, independent of key order.
- A body without `repair` skips the field (`if (d[k] === undefined) continue`), so every existing key (and every
  remembered yes on a workstation) stays byte-identical. No key version bump is needed.

### Design

`apps/runner/src/policy/held.ts`, `JOB_KEY_FIELDS.devops`: append

```ts
    // GWP-597/598: the named repair (action and its parameters) is the job: a yes for one repair never covers another
    'repair',
```

Not in `BOOKKEEPING.devops`. Nothing else changes in `jobProjection`, `rebind` or `r2Key`. No doc lists the key fields
(checked `docs/RUNNER.md`), so no doc change.

### Tests (`apps/runner/test/quiet-approvals.test.ts`, same `describe` as the platformGuard test at line 917)

New test, modelled on "devops.platformGuard: an approval given with the guard is reused only with the same guard":

```ts
it('devops.repair: a yes covers only the same repair action with the same parameters (GWP-598)', () => {
  const base = realShaped();
  const withRepair = (repair: unknown) => ({ ...base, devops: { ...base.devops, repair } });
  const restore = withRepair({ action: 'branch-restore', params: { to: 'abc1234' } });
  const variants = {
    'another action': withRepair({ action: 'worktree-reattach', params: {} }),
    'other parameters': withRepair({ action: 'branch-restore', params: { to: 'def5678' } }),
    'no parameter': withRepair({ action: 'branch-restore', params: {} }),
    'no repair': base,
  };
  for (const m of [restore, ...Object.values(variants)]) expect(ShiftStartSchema.safeParse(m).success).toBe(true);
  // identical repair: one key, reused, also when the server re-sends it as a new request
  expect(r2Key(withRepair({ action: 'branch-restore', params: { to: 'abc1234' } }))).toBe(r2Key(restore));
  const store = recorded(restore);
  expect(store.match(restore)?.requestId).toBe(restore.devops.requestId);
  expect(store.match(serverShapedRedispatch(restore, 'newRequest'))?.requestId).toBe(restore.devops.requestId);
  for (const [name, other] of Object.entries(variants)) {
    expect(r2Key(other), name).not.toBe(r2Key(restore));
    expect(store.match(other), name).toBeUndefined();
    expect(recorded(other).match(restore), name).toBeUndefined();
  }
});
```

Add a second action/params pair too (e.g. `restart-check` `{check: 'unit'}` vs `{check: 'lint'}`, or `remove-stale-lock`
`{lock: 'index'}` vs `{lock: 'head'}`) so "other parameters" is not proven on one action only. Also add
`'devops.repair': d({ repair: { action: 'list', params: {} } })` to the family table of
"each field family that decides what the job may do changes the key" (line ~959).

Check the new test fails before the one-line fix (`store.match(other)` matches) and passes after. Then run
`quiet-approvals`, `quiet-approvals-phase-b`, `quiet-approvals-runner` and `policy-approvals` tests.

Commit 1: "Quiet approvals: a named repair is part of the DevOps job key".

## 4. Part 2: a woken CEO is refused, not recommended (apps/server tests)

### The decision source (GWP-600)

`docs/investigations/GWP-600-ada-runs-the-floor-1-6-woken-ada-works-in-the-runn.md`:

- §4.6 "Recommendations": "For a wake, an owner-only call is refused whether it would execute or recommend" (owner
  decision D5, §9: default "refused and recorded for a wake (Ada uses `notify`)").
- §4.7: the floor applies when `originKind(origin) === 'wake'` and `!origin.acceptedFrom`; owner turns, order turns and
  accepts are unchanged.
- §5.1 rule 5 and `OWNER_ONLY_OF_RESERVED`: `devops_destructive` is owner-only for a wake "whatever `delegated` says"
  (owner decision D1, default A: the floor wins for wakes).
- §5.2: the floor runs in `runAction` after `prepare`, before limits and `evaluatePolicy`. It has no project condition:
  it is the same on and off the platform project. The platform guard (GWP-596) is a separate check inside the `devops`
  action's `prepare` and runs first.

### What the code does

- `devops.prepare` (`apps/server/src/ceo/actions.ts:1022-1064`): the platform guard refuses first on the platform project
  (`prepared.refuse`, message names the guard). Off it, the guard is null, and the text matches `DESTRUCTIVE` (`deploy`,
  `production`) or the repeated job is reserved (`againOf`), so `reservedKey: 'devops_destructive'`.
- `runAction` (`apps/server/src/ceo/engine.ts:574-594`, the floor): all three tests run as a wake (`turn(true)` with
  `wakeNow`; the platform test's `beforeAll` uses `wakeNow`), no `acceptedFrom`, so `ownerOnlyOf` returns `'deletion'`,
  a `CeoActionTaken` with mode `refused` / cause `owner_only` is appended, nothing is executed and no request is filed.
  Result: `{status: 'refused', message: "Refused: always the owner's: <label>. Tell the owner ..."}`.

### Decision

The refusal is intended (GWP-600 §4.6, §4.7, §5.1 rule 5, D1, D5), on and off the platform project. The tests were written
for p3 card 4 (B1, before GWP-600), when a reserved call from a wake became an owner recommendation. Update the tests; do
not change the code.

What B1 protects (a reworded repeat of a reserved job never runs as Ada's own decision) is still true and gets stricter:
the call is refused instead of recommended.

### Test changes (no assertion removed or loosened)

`apps/server/test/p3-ceo-devops-again.test.ts`:

- B1 case 1 (line ~166): rename to "... from an untrusted wake, is refused as the owner's, not executed". `toBe('recommended')`
  → `toBe('refused')`. `toContain('owner-reserved')` → `toContain("always the owner's")` (the floor's wording; keep a
  message assertion, do not delete it). Keep the `devops_requests` count check.
- B1 case 2 (line ~176): rename the same way, same two changes. Add the missing count check: read
  `count(*) FROM devops_requests` before the call and expect it unchanged after (the card asks that no request is filed;
  today this case does not check it).
- Both cases: also assert the audit row, e.g. `SELECT mode, cause FROM ceo_actions WHERE action='devops' AND mode='refused'
  ORDER BY created_at DESC LIMIT 1` gives `{mode: 'refused', cause: 'owner_only'}` (check the column names of the
  `ceo_actions` projection; `apps/server/test/ceo-owner-only.test.ts` has a `refusedRows` helper to copy).
- Update the file's header comment "(recommended)" → "(refused for a wake: the GWP-600 owner-only floor)".

`apps/server/test/platform-devops-guard-ceo.test.ts`, "off the platform project the same text goes its usual way":

- Rename to "... goes its usual way (the owner's, refused by the owner-only floor, no guard)". `toBe('recommended')` →
  `toBe('refused')`. Keep `not.toContain('platform guard')` and add `toContain("always the owner's")` so the test proves the
  refusal comes from the floor, not the guard.
- Add the no-request check: `count(*) FROM devops_requests` before and after, unchanged (or none for this card:
  `WHERE card_id=$1`, `cardId`).

Run both files against Postgres 18 and check the count assertions actually run.

Commit 2: "CEO DevOps tests: a woken CEO is refused owner-only DevOps work (owner-only floor)".

## 5. Part 3: the real reason for a production DevOps refusal

### Findings

- `OWNER_ONLY_LABEL.deletion` = "Deleting projects, data or anything that cannot be brought back", and
  `OWNER_ONLY_OF_RESERVED.devops_destructive = 'deletion'` (`packages/shared/src/ceo/owner-only.ts:23,49`). So every
  reserved CEO DevOps request is refused as "Deleting ...", including "deploy this fix to production".
- `devops_destructive` is set by the free-text `DESTRUCTIVE` regex (`actions.ts:860`), which covers both deletion words
  (`delete|drop|destroy|wipe|purge|truncate|rm -rf|...`) and production words (`production|prod|deploy|release|rollback`),
  and by destructive DevOps approval items (`reservedKeyOf`, `policy.ts:404`). The key's own owner-facing label is
  "DevOps actions that destroy or change production" (`OWNER_RESERVED_LABEL`, `policy.ts:160`).
- `Prepared.production` and `OwnerOnlyFacts.production` are read only by the floor (`engine.ts:62`); nothing else reads
  them.
- `OwnerOnly` is used only for the label (`ownerOnlyReason`), the brief (`ownerOnlyBriefText`) and the audit
  (`result.ownerOnly`). No zod enum, DB constraint or web code is built from `OWNER_ONLY` (grepped).
  The web "Deleting projects or data" text (`involvement-words.ts`) is a separate list and is not touched.

### Options

| Option | Effect | Verdict |
| --- | --- | --- |
| A. Remap `devops_destructive` → a new category for every reserved DevOps request | "drop the old test volumes" would be refused as "changes production"; the existing shared assertions `devops_destructive → 'deletion'` change | Rejected: wrong reason for non-production deletion; changes existing expectations |
| B. Set the existing `production` fact for production DevOps text → `production_release` ("Releases and deploys to production or a live environment") | No new category; but "restart the production database" or "migrate prod" is not a release/deploy | Rejected: still not the real reason for most production DevOps work |
| **C. New category `production_devops`, label "DevOps work that destroys or changes production", reached only by a new fact on a reserved `devops_destructive` call whose request names production work** | Production DevOps text gets the card's reason; non-production destructive text keeps "Deleting ..."; every other path (desk items, operator, question clock, gateway) passes no new fact and is unchanged | **Chosen** |

### Design (option C)

`packages/shared/src/ceo/owner-only.ts`:

```ts
export const OWNER_ONLY = [
  'production_release',
  'production_devops',
  'secrets', 'spending', 'deletion', 'members', 'own_rights',
] as const;

export const OWNER_ONLY_LABEL: Record<OwnerOnly, string> = {
  production_release: 'Releases and deploys to production or a live environment',
  production_devops: 'DevOps work that destroys or changes production',
  // the other five labels unchanged, byte for byte
};

export interface OwnerOnlyFacts {
  // ...
  /**
   * A DevOps request that names production work (production, a deploy, a release or a rollback). It only picks the
   * reason: it counts only together with reservedKey 'devops_destructive', which is owner-only on its own.
   */
  devopsProduction?: boolean | undefined;
}

export function ownerOnlyOf(f: OwnerOnlyFacts): OwnerOnly | null {
  // rules 1-4 unchanged (class, self, secret read, production)
  if (f.reservedKey === 'devops_destructive' && f.devopsProduction === true) return 'production_devops';
  // rule 5 (reserved key), rule 6 (item) unchanged
}
```

Why this cannot change what is refused: the new rule fires only when `reservedKey === 'devops_destructive'`, and rule 5
already returns a category (owner-only) for that key. The fact alone, without the key, returns nothing new. `OWNER_ONLY_OF_RESERVED`
stays `devops_destructive: 'deletion'`. Update the module comment above the rules if it lists them.

`apps/server/src/ceo/types.ts` (`Prepared`, next to `production`): add `devopsProduction?: boolean | undefined` with the same
comment. `apps/server/src/ceo/engine.ts` `ownerOnlyOfPrepared`: pass `devopsProduction: prepared.devopsProduction === true`.

`apps/server/src/ceo/actions.ts`:

```ts
/** The production words of DESTRUCTIVE: a reserved request that names one is refused as production work, not deletion. */
const PRODUCTION_WORK = /\b(production|prod|deploy|release|rollback)\b/i;
```

- `againOf`: also return `production: family.some((r) => PRODUCTION_WORK.test(String(r.summary)))` (the repeated job's own
  wording counts, as for `reserved`).
- `devops.prepare` return: `devopsProduction: reserved && (PRODUCTION_WORK.test(p.text) || again?.production === true)`.
  Keep it gated on `reserved` explicitly. A recipe request is never reserved, so it never gets the fact.

The brief: `ownerOnlyBriefText()` now lists seven lines; the new line is true and matches the gate (the brief and the gate
share one list, GWP-600 §5.1).

Not changed: `packages/shared/src/platform/devops-guard.ts`, the platform guard texts, `OWNER_RESERVED_LABEL`, the web
words, the desk-item paths (`operator.ts`, `question-clock.ts`, `engine.ts:871`, `gateway.ts`), which pass no new fact.

### Tests

`packages/shared/test/ceo-owner-only.test.ts` (all existing assertions stay as they are):

- `ownerOnlyOf({cls: 'devops.request', reservedKey: 'devops_destructive', devopsProduction: true})` → `'production_devops'`.
- Same without the fact → `'deletion'` (existing line 42 already covers the desk class; add the `devops.request` class).
- `ownerOnlyOf({cls: 'devops.request', devopsProduction: true})` → `null`; with `reservedKey: 'outbound'` → `null` (the fact
  never makes anything owner-only).
- Label table: `OWNER_ONLY_LABEL.production_devops` is "DevOps work that destroys or changes production", and the other six
  labels equal their current strings (write the six literals, so a later edit of any reason fails the test).
- The "never changes with the delegated reserved keys" loop: also run it with `devopsProduction: true`.

`apps/server/test/p3-ceo-devops-again.test.ts` and `platform-devops-guard-ceo.test.ts` (after commit 2):

- B1 case 1 ("deploy the production release ..." repeated as "run yesterday's job again"): message contains
  `OWNER_ONLY_LABEL.production_devops` and not `OWNER_ONLY_LABEL.deletion`; the audit row's `result.ownerOnly` is
  `'production_devops'` (proves the repeated job's wording counts).
- B1 case 2 ("tidy the build cache", reserved by the owner's accept): message contains `OWNER_ONLY_LABEL.deletion`
  (non-production destructive work keeps its reason).
- Platform "off the platform project" ("deploy this fix to production"): contains the production DevOps label, not the
  deletion label.
- Optional, cheap: one wake `devops` with "drop the old test volumes" → refused with the deletion label.

Run the shared package tests and both server files. `apps/server/test/ceo-owner-only.test.ts`, `ceo-injection.test.ts` and
`ceo-read-box.test.ts` (brief section checks) must stay green.

Commit 3: "Owner-only floor: production DevOps work is refused with its own reason".

## 6. Risks

- **A remembered yes for an existing repair is asked again.** Only for shift starts with `devops.repair`, which is new
  (GWP-597/598) and previously matched too broadly. Intended.
- **Regex wording.** `PRODUCTION_WORK` only chooses between two refusal reasons; it is gated on `reserved`, so a wrong match
  changes a label, never an outcome.
- **Overlap with GWP-605** (open, same `ceo/actions.ts`, `operator.ts`, the floor). Small textual overlap in `actions.ts`
  (`devops.prepare` return) and `owner-only.ts`; no ordering needed. Whoever merges second resolves.
- **Brief size.** One more line in the "Always the owner's" section.

## 7. Acceptance criteria mapped

| Acceptance criterion | Design |
| --- | --- |
| Each part: already fixed on development or which commit | §2: none is fixed on `ea549ab1b`; commits 1, 2, 3. The builder names the three commit hashes on the card. |
| S2 classification passes; `repair` in `JOB_KEY_FIELDS.devops`, not bookkeeping | §3 one-line change in `held.ts` |
| New runner test: other action or other params → other key; identical → same key | §3 new test (two actions, params, no repair, redispatch) + family-table row |
| Card cites GWP-600 | §4: §4.6, §4.7, §5.1 rule 5, §5.2, D1, D5 of the GWP-600 design. The builder quotes this on the card. |
| Three tests expect `refused`, still check no request is filed | §4 test changes; count checks kept, and added where missing |
| Production deploy refusal names the real reason; test; other reasons unchanged | §5 option C, shared label table test, server message tests |
| No check weakened | Only `recommended` → `refused` (per GWP-600) and `owner-reserved` → `always the owner's` (same assertion, new wording); count and audit checks added |
| Full runner and server (Postgres 18) suites pass locally | Builder runs both and records the counts. Postgres server tests need the DB the builder's shell has (ask DevOps if not). |
