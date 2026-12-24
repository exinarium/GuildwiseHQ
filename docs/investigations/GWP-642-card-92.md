# GWP-642: classify `consultation` in the shift-start approval key

## Question

A recent change added the optional field `consultation` to `ShiftStartSchema`
(`packages/shared/src/protocol/runner.ts:2912`, `ConsultShiftSchema.optional()`). The runner test
`apps/runner/test/quiet-approvals.test.ts` › "S2 classification" requires every top-level shift-start field to be in
the R2 key (`JOB_KEY_FIELDS.top`), an `IDENTITY` id, or `brief`/`devops`. It now fails with
`shift.start consultation`. How should the field be classified without invalidating existing approvals?

## Findings

1. **The failure reproduces on the base commit, and it is the only failure in the file.** `quiet-approvals.test.ts`:
   47 tests pass and 1 fails (`shift.start consultation: expected false to be true`, line 1047).
   Note for local runs inside an agent shift: unset `AOM_SHIFT_TOKEN` and `AOM_SHIFT_ID`
   (`env -u AOM_SHIFT_TOKEN -u AOM_SHIFT_ID pnpm --dir apps/runner exec vitest run test/quiet-approvals.test.ts`).
   Otherwise `assertNotAgentSession` makes 23 unrelated tests fail. This is not a product issue; CI does not set these
   variables.

2. **An absent `consultation` leaves the key unchanged, with no code change in the projection.** `jobProjection`
   (`apps/runner/src/policy/held.ts:328`) copies a top field only when `body[k] !== undefined`. When `consultation` is
   absent or `undefined`, nothing is added to the projection, so `r2Key` hashes exactly the same canonical JSON as
   before. `jobProjection`, `r2Key` and the `v: 2`/`v: 3` versioning need no edit.

3. **`heldVersion` (S2) already covers the field.** It hashes `withoutDispatchIdentity(body)`, the whole shift start
   minus the dispatch ids. A consultation already changes the held version. No edit is needed.

4. **Consult shifts never reach `r2Key` today.** `r2Key` is called only from `ApprovedRequests.record/match`
   (`approved-requests.ts:113,141`):
   - `match` is called from `routeDevopsShift` (`devops-route.ts:192`), which `runner.ts:5182` calls only for DevOps
     starts.
   - `record` runs only when `msg.kind === 'devops' && msg.agent?.isDevops` (`runner.ts:6591`).

   A consult shift has `kind: 'consult'` and is handled by the supervisor (`supervisor.ts:1558`, read-only runtimes,
   consult RPC allowlist). So the classification is defence in depth, as for `question`, `baTask`, `releasePrep` and
   `ceo`, which are also in `top` as whole objects.

5. **Whole object or only its stable part (the planner's flag).** `ConsultShiftSchema` has fields that change during one
   consultation (`turns`, `roundsLeft`, `deadlineAt`, `depth`). Putting the whole object in the key means that a
   consultation that moved on gets a new key.

   This is the correct, conservative behaviour. The held.ts rule is "a field missing here can never widen a yes", and
   on a match the APPROVED body runs with only the IDENTITY values taken from the new message (`rebind`). If only the
   id and the question were in the key, a match would replay the old turns, the old round budget and the old deadline:
   that is stale content, which is worse than asking again.

   Every other object-valued top field (`question`, `baTask`, `ceo`, `releasePrep`, `delegation`) is keyed whole. Since
   consult shifts never reach the store (finding 4), asking again costs nothing in practice.

   Decision: **the whole object goes in the key**, as the card says. The acceptance criterion "same consultation, same
   key" holds for identical objects, and the test should show it with an identical deep copy.

6. **No other code depends on the exact list.** `JOB_KEY_FIELDS` is used only in `held.ts` (`jobProjection`), mentioned
   in a comment in `approved-requests.ts`, and checked in `quiet-approvals.test.ts`. No test pins the exact contents of
   `top`. `Approvals.hold/heldOfRequest` and `held-groups.ts` use `heldVersion`/`groupHash` and not `r2Key`, so they
   are unaffected.

## Options

| Option | Effect | Verdict |
|---|---|---|
| A. Add `'consultation'` to `JOB_KEY_FIELDS.top` | Absent: key unchanged. Present: any change asks again. | **Chosen** (card requirement, matches the convention) |
| B. Key only `consultation.id` + `question` | Needs special code in `jobProjection`; a match would replay stale turns and limits | Rejected |
| C. IDENTITY / BOOKKEEPING | A yes would cover another consultation | Forbidden by the card |

## Design

### `apps/runner/src/policy/held.ts`

Append to `JOB_KEY_FIELDS.top`, after `'ceo'`, with a one-line comment in the style of the `devops` list:

```ts
    'ceo',
    // GWP-614: the consultation a consult shift answers (question, turns, limits); a yes for one never covers another
    'consultation',
  ],
```

Do not change `IDENTITY`, `BOOKKEEPING`, `REBIND_FROM_*`, `jobProjection`, `r2Key` or `heldVersion`.

### `apps/runner/test/quiet-approvals.test.ts`

1. **Table of changes** (`'each field family that decides what the job may do changes the key'`, ~line 989). Add a
   row next to the other top-level rows (`kind`, `maxShiftMinutes`, `postAs`):

   ```ts
   consultation: { ...m, consultation: CONSULT },
   ```

2. **A schema-valid fixture.** Declare it at file or describe scope so that both tests can use it:

   ```ts
   const CONSULT = {
     id: '0190a000-0000-7000-8000-0000000000c1',
     question: [{ kind: 'text', text: 'Is the cache key stable?' }],
     turns: [],
     askedBy: 'Kate',
     subject: { project: 'TOY' },
     deadlineAt: '2026-11-25T07:00:00.000Z',
     roundsLeft: 3,
     depth: 0,
     maxDepth: 2,
     slots: 1,
   };
   ```

   `ConsultShiftSchema.parse(CONSULT)` must succeed. Import `ConsultShiftSchema` from `@aom/shared` if it is exported
   there; otherwise check it with `ShiftStartSchema.safeParse({ ...m, consultation: CONSULT }).success`.

3. **A new `it` in the `p3 card 4` describe, next to the existing pin test (~line 1464):** "pin: a shift start without
   a consultation keeps its key; a consultation is keyed whole". Reuse the existing `fixed` body and its pinned `V2`.
   Move `fixed` and `V2` into a describe-level `const` (or a `pinnedBody()` helper) and have the existing pin test use
   them unchanged. Assertions:
   - `r2Key(fixed)` is `V2`, and `r2Key({ ...fixed, consultation: undefined })` is `V2`: an absent field leaves the old
     key unchanged, so existing approvals stay valid.
   - `jobProjection({ ...fixed, consultation: undefined })` has no `consultation` key (optional; `jobProjection` is
     exported).
   - `r2Key({ ...fixed, consultation: CONSULT })` is not `V2`.
   - `r2Key({ ...fixed, consultation: structuredClone(CONSULT) })` equals `r2Key({ ...fixed, consultation: CONSULT })`:
     the same consultation gives the same key, so a yes covers the repeat.
   - A change of `id`, `question`, an appended turn, or `roundsLeft` each gives another key (a short loop; this
     documents the whole-object decision).
   - Optionally, a store check: `recorded({...realShaped(), consultation: CONSULT})` matches the identical body and not
     the body without a consultation, nor the reverse (same pattern as the `devops.repair` test at ~line 964).

Do not change the "S2 classification" test itself: with the field added to `top`, it passes.

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| quiet-approvals.test.ts passes in full | `'consultation'` in `top` makes "S2 classification" pass; the other 47 already pass |
| `consultation` in `top`, not in IDENTITY/BOOKKEEPING | the held.ts edit; the classification test checks `top` |
| New table-of-changes row | `consultation: { ...m, consultation: CONSULT }` |
| Key without consultation is unchanged | new pin test: `r2Key(fixed)` and `r2Key({...fixed, consultation: undefined})` are both the 1.10.0 literal `V2` |
| Same consultation, same key | new pin test: a deep copy gives an equal key |
| Full apps/runner suite green | run as below |

## Tests to run

- With `env -u AOM_SHIFT_TOKEN -u AOM_SHIFT_ID` in a shift:
  - `quiet-approvals.test.ts`, `quiet-approvals-runner.test.ts`, `quiet-approvals-phase-b.test.ts`,
    `policy-approvals.test.ts`, `held-groups.test.ts`, `devops-recheck-held.test.ts`.
  - Then the apps/runner unit suite in the foreground, with a timeout.

## Risks

- **Existing approvals:** none. An absent field is skipped by the existing `!== undefined` guard, and the literal pin
  shows it.
- **Behaviour:** none in production. Consult shifts never reach R2 (finding 4).
- **Future:** if consult shifts are ever routed through R2, every new turn asks again. This is intended: the approved
  body would otherwise replay stale turns.
