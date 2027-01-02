# GWP-640: shift-limit-unit test does not know the consult shift kind

## Question

Core CI fails in `apps/server/test/shift-limit-unit.test.ts` after `'consult'` was added to
`SHIFT_KINDS_OUTSIDE_LIMIT`. What has to change, and does any other test write out the old
excluded-kinds list by hand?

## Findings

- `packages/shared/src/protocol/runner.ts:1621` defines
  `SHIFT_KINDS_OUTSIDE_LIMIT = ['chat', 'ceo', 'consult'] as const`. This is correct: consult
  shifts have their own reserved capacity and take no slot of the shift limit.
- `apps/server/src/runner-gateway/shift-limit.ts:119` builds `SLOT_KINDS_SQL(alias?)` from the
  constant, in its order, joined with `,` and no spaces:
  `kind NOT IN ('chat','ceo','consult')` and, with alias `s`, `s.kind NOT IN ('chat','ceo','consult')`.
- `apps/server/test/shift-limit-unit.test.ts:75-80`, `describe('the slot rule in SQL')`, case
  `'leaves out chat and CEO shifts'`, still expects `('chat','ceo')` on lines 77 and 78. That is
  the CI failure.
- Search of `apps/server/test` and `apps/runner/test` (and the whole of `apps/` and `packages/`)
  for `'chat','ceo'`, `'chat', 'ceo'`, `"chat","ceo"`, `"chat", "ceo"` and any chat/ceo pairing:
  the only test hit is lines 77-78 above. `apps/runner/test/shift-limit.test.ts` contains no such
  list. Other `NOT IN (` hits in server tests are unrelated (run environments, cards, deploy runs).
  `packages/shared/test/consultations.test.ts:249` already checks `takesShiftSlot('consult') === false`.
- No E2E spec is involved.

## Options

1. Update the two expected strings by hand to `('chat','ceo','consult')` (what the card asks).
2. Derive the expectation from `SHIFT_KINDS_OUTSIDE_LIMIT`. This would make the test a copy of the
   implementation and stop it catching a change to the list, so it weakens the assertion.

## Recommendation / design

Option 1. Test-only change, in `apps/server/test/shift-limit-unit.test.ts`:

```ts
describe('the slot rule in SQL', () => {
  it('leaves out chat, CEO and consult shifts', () => {
    expect(SLOT_KINDS_SQL()).toBe("kind NOT IN ('chat','ceo','consult')");
    expect(SLOT_KINDS_SQL('s')).toBe("s.kind NOT IN ('chat','ceo','consult')");
  });
});
```

No product code changes. Keep the order `'chat','ceo','consult'` (the constant's order) and no
spaces after the commas.

## Risks

None beyond the test file. If the constant's order ever changes the test will fail, which is the
intended guard.

## Acceptance criteria mapping

| Criterion | Design |
| --- | --- |
| File passes in full, locally and on CI | Two expected strings updated; run `apps/server/test/shift-limit-unit.test.ts` alone (a pure unit file, no DB) |
| Renamed case expects the three kinds with and without alias | Lines 76-78 as above |
| No case named "leaves out chat and CEO shifts" left | Case renamed |
| No other test writes the old two-kind list | Search done (see Findings): none; builder re-runs the grep to confirm |
| Only test files change | Diff limited to the one test file (plus this report) |
| Failing core CI job green | Follows from the above; confirmed by CI after landing |

## Follow-up (outside this card, not required)

`packages/shared/src/api/workstations.ts:237` has a doc comment "Chat and CEO turns running now:
they take no slot" that does not mention consult shifts. Product code, so out of scope here.
