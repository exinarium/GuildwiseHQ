# GWP-860: Desk, one clear line for a step that waits for an approval on a computer

## Question

The Desk item of a workstation hold (a step that waits for an approval on a computer) shows two lines that contradict
each other:

> Ada has no recommendation for this one.
> Recommended: Deny. Nothing runs until you approve it on the computer.

This was seen on the hold for installing playwright-chromium in the end-to-end run of 28 December (phases.spec.ts:261).
Where does each line come from? Is "Recommended: Deny" a real recommendation? And how should the item show exactly one
line?

## Findings

### 1. The two lines come from two components that do not know about each other

`apps/web/src/pages/Desk.tsx`, `DeskItem`:

| Line | Component | Shown when |
|---|---|---|
| "Ada has no recommendation for this one." (`data-testid="desk-no-recommendation"`, `DESK_WORDS.noRecommendation`) | `AdaRecommends` (~line 778), rendered at ~line 895 | the item is open and `item.ceo?.recommendation` is not set |
| "Recommended: Deny. Nothing runs until …" (`data-testid="desk-recommended"`) | `RecommendedLine` (~line 2005), rendered at ~line 1012 for open items | `item.decision.recommended` names one of the choices |

`AdaRecommends` looks only at Ada's own recommendation (`ceo_recommendation`). `RecommendedLine` looks at the server's
`decision.recommended`, which can come from Ada (`by:'ada'`), the asker (`by:'asker'`) or the registry's standing
default (`by:'rule'`). When the recommendation comes from the rule, both lines show.

The GWP-607 design (section "Web", point 2) said: "`AdaRecommends` shows it in place of the 'no recommendation' line
whenever `item.decision` is set." That was not built: the two components still render on their own. So the
contradiction is **not limited to holds**. Every open item that has a rule or asker recommendation but no Ada
recommendation shows both lines. Examples: a parked loop ("Recommended: Send to the BA …"), `approval_step`
("Recommended: Approve") and `requirement_gap` ("Recommended: Keep it open"). The existing test
`apps/web/src/test/desk-choices.test.tsx` "shows the choices, the recommended one and its reason" renders both lines
today; it only asserts the second one.

There is a second, smaller duplicate. When Ada **does** recommend and her text maps to a choice, `AdaRecommends` shows
the `CeoRecommendation` box ("Ada recommends: Deny", the reason, the confidence) **and** `RecommendedLine` shows "Ada
recommends: Deny. <reason>". The same recommendation appears twice, which goes against requirement 3 ("once").

### 2. "Recommended: Deny" on a hold is a standing default, not a recommendation

`packages/shared/src/desk/choices.ts:425-442`, registry entry `workstation_hold`:

```ts
recommended: rec('deny', 'Nothing runs until you approve it on the computer.'),
```

`deskDecisionFor` (same file, ~line 759) uses it as the `by:'rule'` fallback when neither Ada nor the asker
recommended. Nothing else is involved:

- The hold's Desk item is created in `apps/server/src/commands/workstation-holds.ts` (~line 260) with `options: []` and no
  `recommendation`, so no asker recommendation exists.
- `holdDtosByDeskItem` and `holdOf` (desk-attention) do not set any recommendation.
- `recommendedChoiceOf` / `RECOMMENDABLE_CHOICES` (`packages/shared/src/desk/recommendation.ts`) have no
  `workstation_hold` entry, so they return null for holds. They are not the source.

The reason text "Nothing runs until you approve it on the computer" is a fact about the step, not a reason to deny. The
GWP-607 table recorded this default ("`deny` unless Ada recommended"), but it gives the owner no advice about the step
itself. Requirement 4 asks that such a default no longer counts as a recommendation.

### 3. Who reads `decision.recommended` (and what a null value means for each)

| Reader | Today | With `recommended: null` |
|---|---|---|
| `apps/web/src/pages/Desk.tsx` `RecommendedLine` | `d.recommended.choiceId` | must check for null (change) |
| `apps/web/src/lib/desk.ts:206` `recommendedChoiceIdOf` (AnswerForm badge and preselect) | `item.decision?.recommended.choiceId` | `?.recommended?.choiceId` (change). Holds never use AnswerForm. |
| `apps/server/src/desk/choices-guard.ts:51` `missingChoices` (creation interceptor) | `decision.recommended.choiceId` | **must change**. A hold's `DeskItemCreated` passes through this guard (`isDecisionItem('alert','workstation_hold')` is true because of `DECISION_SUBJECTS`). Without the change, every new hold item would throw. |
| `apps/server/src/watch/prompts.ts:93` | uses `rec` only when `by` is `ada` or `asker` | unchanged (`rec &&`) |
| `apps/server/src/ceo/desk-chat.ts:131,141` (Ada's Desk list: `advised`, `advice`) | `?.recommended?.choiceId` / `rec ? … : undefined` | unchanged. A hold now lists with `advice: null`, so Ada no longer says "Ada advises: Deny". |
| `packages/shared/src/desk/owner-lines.ts` `adviceLine` | `!rec` gives `noAdvice` | unchanged ("Ada has no recommendation for this one.") |
| `owner-lines.ts` `yesNoOf` | `decision.recommended?.choiceId`, used only for answer options | unchanged (a hold has no answer options) |
| `choices.ts` `deskStoredChoices` | `built.recommended.choiceId` | null check (change). It never runs for holds, which have no answer choices. |
| `apps/server/src/ceo/learning.ts` `onOwnerDecided`, `apps/server/src/push/watch-text.ts` `adviceLabel`/`adviceSentence`, `apps/web/src/components/ceo/GoWithAda.tsx` | read `ceo_recommendation` through `recommendedChoiceOf` | not affected (they do not read `decision`) |
| Public API `read-desk.ts` | exposes the history `decision` word, not `decision.recommended` | not affected |
| Runner, desktop app | do not read `decision` | not affected |

### 4. What a hold item can say in plain words

`item.hold` (`WorkstationHoldDto`) has `summary` (the runner's one-line description of the step, for example "DevOps
task for Dana: Billing" or "prepare the environment of project … with installs"), `workstationName`, `card` (ref) and
`kind`. The item's body is the same summary (`holdBody`). The raw `kind` (`devops.task`, `env.ensure`) is an internal
code, and its plain label (`holdKindLabel`) lives only on the server.

### 5. Closed holds

A hold that is approved, refused, gone or expired closes its Desk item through `resolvedEvent`, so the item's status is
no longer `open`. `AdaRecommends` and `RecommendedLine` already render nothing for closed items, and `DeskItem` shows
the status line (`answered: …` / `dismissed`). The change below keeps every one of those paths exactly as it is.

## Options

| | What | For | Against |
|---|---|---|---|
| **A. Web only**: hide `RecommendedLine` for holds when `by === 'rule'` and add a hold sentence | 1 file | The server still says "Recommended: Deny": Ada's Desk list ("Ada advises: Deny (…)"), the decide API and every other reader keep a recommendation that is not one. This fails requirement 4. Parked loops, approval steps and similar items keep the contradiction. |
| **B. Source + one recommendation slot on the web** (recommended) | Registry: a kind may have **no** standing recommendation (`recommended: null`); `workstation_hold` uses that. Web: one slot per item (Ada's box, or the recommended line, or the no-recommendation line), never two. | Fixes the hold at its source. All readers agree (web, Ada's chat, watch). Fixes the same contradiction for every other item kind, as GWP-607 intended. Small change: about 10 production lines in shared/server, about 40 in the web. | A schema field becomes nullable, so every reader must handle null. The reader list above is complete (checked by grep across apps and packages). |
| C. New `by: 'none'` value with a dummy choice id | No nullable field | A fake recommendation that every reader must learn to ignore. Error-prone. |

## Recommendation: option B

### Shared: `packages/shared/src/desk/choices.ts`

1. `DeskItemDecisionSchema`: `recommended: DeskRecommendedSchema.nullable()`. Doc comment: "null: nobody recommends.
   The kind has no standing default (a workstation hold), and neither Ada nor the asker recommended."
2. `type Built = { choices: DeskChoice[]; recommended: { choiceId: string; reason: string } | null }`. In the
   `DeskChoiceSpec.build` doc, say that null means the kind has no standing recommendation.
3. `workstation_hold` entry: `recommended: null`. Add a comment: the computer decides, and "Nothing runs until you
   approve it" is a fact about the step, not advice. The Desk says that in its own line.
4. `deskDecisionFor`: keep the order Ada, then the asker. Then:
   ```ts
   if (!built.recommended) return { choices: built.choices, recommended: null };
   ```
   before the existing rule fallback. Ada's recommendation on a hold still maps (`choiceOfRecommendation` by label
   "Approve"/"Deny" or id) and gives `by:'ada'`.
5. `deskStoredChoices`: `if (!built.recommended || !options.some(…)) return null;`.
6. Update the function doc ("the one recommended choice, or none for a kind without a standing default").

No other registry entry changes. `ceo_permission` and the `*approval` fallback have similar "Nothing runs/changes until
you allow it" defaults. They are out of scope and are suggested as a follow-up (see Risks).

### Server

- `apps/server/src/desk/choices-guard.ts:51`: refuse only a recommendation that does not resolve:
  ```ts
  if (decision.recommended && !decision.choices.some((ch) => ch.id === decision.recommended?.choiceId))
  ```
  A null recommendation can only come from a registry entry that declares none, so the guard still enforces the
  GWP-607 rule for every other kind. The agent-question rule above it (two options plus `--recommend`) is unchanged.
- No other server change. `holdDtosByDeskItem`, `holdOf`, `toDeskDto` and `withDecision` stay as they are. Type-check
  `desk-chat.ts`, `watch/prompts.ts`, `owner-word.ts` and `decide.ts`; they already use optional access.

### Web

**`apps/web/src/lib/desk.ts:206`**: `item.decision?.recommended?.choiceId ?? item.recommendation ?? null`.

**`apps/web/src/pages/Desk.tsx`**: one recommendation slot per open item.

```ts
/** Which one recommendation an open item shows: Ada's own box, the server's recommended line, or none. Never two. */
function recommendationShown(item: DeskItemDto): 'ada' | 'line' | 'none' {
  if (item.ceo?.recommendation) return 'ada';
  const d = item.decision;
  if (d?.recommended && d.choices.some((c) => c.id === d.recommended?.choiceId)) return 'line';
  return 'none';
}
```

- `AdaRecommends`: for `'ada'`, keep today's behaviour (the box, or null when `box` is false because AnswerForm draws
  it). For `'line'`, return null: the recommended line is the only line. For `'none'`, show the no-recommendation line.
  For `item.subkind === DESK_SUBKIND.workstationHold`, show `<HoldNoRecommendation item={item} />` (below). For every
  other kind, show today's `DESK_WORDS.noRecommendation`. Keep `data-testid="desk-no-recommendation"` on both.
- `RecommendedLine`: render only when `recommendationShown(item) === 'line'`. This covers the null check and removes
  the duplicate of Ada's box.
- The "Recommended" badge in `AnswerForm` already follows `recommendedChoiceIdOf`. `WorkstationHoldDeskItem` has no
  recommended badge or highlighted button today, and none is added. Its "Approve with passkey" button uses
  `variant="primary"` because it is the only approving action, not because it is recommended. Leave it.

`HoldNoRecommendation` (in `Desk.tsx` next to `AdaRecommends`, or in `WorkstationHoldDeskItem.tsx` and exported from
there). It is one paragraph, made of three sentences:

```tsx
function HoldNoRecommendation({ item }: { item: DeskItemDto }) {
  const h = item.hold;
  const computer = h?.workstationName ?? (typeof item.data?.workstationName === 'string' ? item.data.workstationName : null);
  const what = (h?.summary ?? '').replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '').slice(0, 300);
  return (
    <p className="mt-3 text-sm text-subtle" data-testid="desk-no-recommendation">
      {DESK_WORDS.holdNoRecommendation}{' '}
      {what && DESK_WORDS.holdWhatItDoes(what, h?.card?.ref ?? null, computer)}{' '}
      {DESK_WORDS.holdNothingRuns(computer)}
    </p>
  );
}
```

The words go in `apps/web/src/pages/desk/words.ts`, with the existing `noRecommendation`:

```ts
holdNoRecommendation: 'Nobody recommends a choice for this step.',
holdWhatItDoes: (what: string, card: string | null, computer: string | null) =>
  `What it does: ${what}${card ? ` for ${card}` : ''}${computer ? ` on ${computer}` : ''}.`,
holdNothingRuns: (computer: string | null) =>
  `Nothing runs until you approve it on ${computer ?? 'the computer'}.`,
```

Example for the observed case: "Nobody recommends a choice for this step. What it does: install playwright-chromium for
GWP-12 on Studio. Nothing runs until you approve it on Studio." The text uses the runner's summary as is; the builder
must not add the raw `hold.kind`.

Result per case:

| Case | Lines shown |
|---|---|
| Open hold, nobody recommends | only `HoldNoRecommendation` |
| Open hold, Ada recommends (`aom ceo recommend --item … --text Deny`) | only the `CeoRecommendation` box ("Ada recommends: Deny", her reason, confidence) |
| Open hold, the product recommends (a future `decision.recommended` with `by` `rule`/`asker`) | only "Recommended: <choice>. <reason>" |
| Other open item with a rule/asker recommendation (approval step, parked loop) | only "Recommended: …" (the contradicting "Ada has no recommendation" line goes) |
| Other open item with no decision | "Ada has no recommendation for this one." as today |
| Closed hold (approved, refused, gone, expired, dismissed) | unchanged: status line only |

## Files to change

| File | Change |
|---|---|
| `packages/shared/src/desk/choices.ts` | nullable `recommended` (schema, `Built`), hold entry `null`, `deskDecisionFor`, `deskStoredChoices` |
| `apps/server/src/desk/choices-guard.ts` | null-safe recommendation check |
| `apps/web/src/lib/desk.ts` | `recommendedChoiceIdOf` null-safe |
| `apps/web/src/pages/Desk.tsx` | `recommendationShown`, `AdaRecommends`, `RecommendedLine`, `HoldNoRecommendation` |
| `apps/web/src/pages/desk/words.ts` | three hold words |
| tests (below) | new and updated |

No migration, no event change, no API route change. The DTO field gets wider (nullable). No E2E spec needs a change:
grep finds no spec that asserts `desk-recommended`, `desk-no-recommendation` or the recommendation words.

## Risks

1. **The guard.** If `choices-guard.ts` is not changed, every new hold throws in the append interceptor, and holds stop
   reaching the Desk. The server test below covers this.
2. **Wording change on other kinds.** Items with a rule or asker recommendation lose the "Ada has no recommendation"
   line. That is the intent (requirement 1, and the GWP-607 design), but the builder must run every web Desk test,
   not just the hold tests.
3. **Ada's box versus a different rule choice.** When Ada's text does not map to a choice, the slot is `'ada'`, so the
   rule line is hidden. The AnswerForm badge may still mark the rule's choice. This is pre-existing and outside holds.
   Leave it.
4. **Follow-ups (not in this card):** `ceo_permission` ("Nothing runs until you allow it.") and the `*approval` fallback
   ("Nothing changes until you approve it.") are rule defaults of the same kind. The hold badge shows the raw
   `hold.kind` code, and the runner's `env.ensure` summary contains the project id. These were filed as a backlog
   suggestion.

## Tests

Shared, `packages/shared/test/desk-choices.test.ts`:
- `check()`: for a subkind in a `NO_STANDING_RECOMMENDATION = ['workstation_hold']` list, expect
  `decision.recommended` to be `null`, and parse the decision with the schema. Every other subkind keeps today's
  assertions.
- New: `workstation_hold` without Ada gives `recommended === null`. With `ada: { text: 'Deny', reason: 'x' }` it gives
  `{ choiceId: 'deny', by: 'ada', reason: 'x' }`. With `ada: { text: 'Approve' }` it gives `approve` by `ada`.

Server:
- `apps/server/test/desk-choices-api.test.ts` "workstation_hold: …": replace `expectComplete(d)` with the choice and
  passkey assertions plus `expect(d?.recommended).toBeNull()`. Add a case with `ceo_recommendation: { text: 'Deny',
  reason: '…' }` that gives `by:'ada'`.
- The guard unit test (`desk-choices-guard` test file): a hold `DeskItemCreated` (`kind:'alert'`,
  `subkind:'workstation_hold'`, `options: []`, `blocking:false`) gives `missingChoices(...) === null`. The existing
  refusal cases stay.
- `apps/server/test/workstation-holds.test.ts` should still pass unchanged; it proves that creating a hold still works
  through the interceptor.

Web, new `apps/web/src/test/desk-hold-recommendation.test.tsx`. Render `DeskItem` the way `desk-choices.test.tsx`
does, with the hold fixture from `workstation-hold-desk.test.tsx` and its `fetch` stubs for the approvals and passkeys
URLs. Build `decision` with the real `deskDecisionFor`, so the test also proves the default is gone.
1. **No recommendation**: `desk-no-recommendation` contains "Nobody recommends", the summary, the computer name and
   "Nothing runs until you approve it on Studio". Expect `desk-recommended` to be null, no text `/Recommended:/`, no
   "Ada has no recommendation", and no `[data-recommended]` element.
2. **Ada recommends**: `ceo.recommendation = { text: 'Deny', reason: R, confidence: 0.8, … }` and the decision from
   `deskDecisionFor({ …, ada: { text: 'Deny', reason: R } })`. Expect `ceo-recommendation` to contain "Deny" and R,
   `getAllByText(R)` to have length 1, and no `desk-no-recommendation` or `desk-recommended`.
3. **Product recommends**: a hand-built `decision.recommended = { choiceId: 'approve', reason: P, by: 'rule' }`. Expect
   `desk-recommended` to read "Recommended: Approve. P" exactly once, and no `desk-no-recommendation`.
4. **Closed holds**: status `answered` (answer "Refused on Studio") and `dismissed`. Expect the status line as before,
   and no `desk-no-recommendation`, no `desk-recommended` and no `workstation-hold-item`.

Web, existing:
- `desk-choices.test.tsx` parked-loop and requirement-gap tests: add
  `expect(within(card).queryByTestId('desk-no-recommendation')).toBeNull()`. This is the regression for the general
  contradiction.
- `desk-one-item.test.tsx` "Ada's recommendation … / no recommendation line": unchanged. Its `q(2)` fixture has no
  `decision`, so it keeps the generic line. Run it.
- Run `workstation-hold-desk`, `hold-group-steps`, `hold-passkey-approve`, `desk-ceo`, `desk-ada-annotated` and
  `desk-requirement-gap` unchanged.

E2E: no spec change. The tester runs `e2e/tests/phases.spec.ts` and checks the hold item (playwright-chromium install
near line 261) for the single line.

## Acceptance criteria → design

| Criterion | Design | Test |
|---|---|---|
| A hold never shows "Ada has no recommendation" and a "Recommended: …" line together | Registry null for holds; one slot (`recommendationShown`) in `Desk.tsx` | web test 1, 3; shared hold test |
| No recommendation: says none, says what the step does, says nothing runs before approval, no recommended choice | `HoldNoRecommendation`; no badge or highlight in the hold item | web test 1 |
| Recommendation from Ada or the product: shown once, with its reason | slot `'ada'` hides `RecommendedLine`; slot `'line'` hides the no-recommendation line | web tests 2, 3; server Ada case |
| The playwright-chromium hold (phases.spec.ts:261) shows one consistent line | same code path, since every hold item goes through `DeskItem` | E2E check by the tester |
| Skipped and expired items look and behave as before | closed-status path untouched; no change to resolve, deny, expiry or the guard rules for other kinds | web test 4; `workstation-holds.test.ts` |
| Web tests with and without a recommendation pass; phases.spec.ts still passes | new web test file plus the updated existing tests | web suite; E2E by the tester |
