# AI account: change the plan, reset it on a new sign-in, and the Ultra (Max 20x) row

## Question

On the AI capacity screen, a plan that was chosen or detected is shown as plain text and cannot be changed. Every
Claude row in the plan table says 3 agents at once, Max 20x included. The owner asks for:

1. a "Change" action for chosen and detected plans,
2. a hand-chosen plan that is dropped when the account gets a new token or sign-in,
3. Max 20x renamed "Ultra (Max 20x)" with a default of 10, keeping operator overrides,
4. a plain statement that the number is an estimate, not a limit, with a link to the setting that does limit,
5. tests for points 1 to 3.

## Findings

### Plan table and overrides (R3)

- `packages/shared/src/ai-plans/index.ts` `AI_PLANS` holds the rows in code:
  `{ id: 'claude_max_20x', label: 'Claude Max 20x', defaultAgentsAtOnce: 3 }`. The label exists only here. Tests
  and one E2E spec repeat it (see "Tests and specs that repeat the old values").
- Operator overrides are stored in one platform setting, `platform_settings.key = 'ai_plan_capacity'`, as
  `{ planId: number }`. `aiPlanTableOf(overrides)` uses a stored value when it is valid (1..50), and the shipped
  default otherwise.
- `setAiPlanCapacity` only stores a value that differs from the default. So no stored row of `claude_max_20x` can
  hold 3 today. Every stored Max 20x override is a real operator number, and it keeps winning after the default moves
  to 10.
- **The default lives in code, not in stored data. No migration is needed or allowed.** One edge case: an operator who
  stored exactly 10 earlier now reads as `overridden: false` (the value equals the new default). The next
  `setAiPlanCapacity` call for any plan rewrites the setting with only `overridden` rows, so that 10 disappears from
  storage. The number shown and used is still 10, so nothing changes for the user. Accept this.

### Plan choice today (R1)

- The choice is stored in `workstations.ai_plan_choices` (jsonb `{ "<scope>|<account>": planId }`). It is written only
  by the `WorkstationAiPlanChosen` event (projector in `apps/server/src/projections/workstations.ts`; `planId: null`
  removes the key). `setAiPlanChoice` (`apps/server/src/commands/ai-plans.ts`) appends it inside `withAppendTx`, and
  only the computer's owner may do this (`user_id=$2`, 404 otherwise).
- `aiCapacityOf` uses a stored choice **only when detection gives candidates**. When detection gives an id, the choice
  is ignored. So the "Change" action on a detected plan (AC 2) needs one rule change: a hand choice beats a detection.
- `AiCapacityAccount.candidates` means "the user must choose". `useHasPlanToChoose` and `ChoosePlanLink` depend on
  that meaning, so it must not change. Change needs a new list of the rows the user *may* pick.
- `PlanPicker` lists `account.candidates`, starts with no choice selected, has no Cancel button, and never closes
  (after saving it disappears only because the account then has a number). `useSetAiPlanChoice` invalidates
  `['ai-capacity']`, so the screen refreshes without a reload.

### Where a new token or sign-in reaches the server (R2)

Tokens never reach the server's database. They are sealed to the runner and stored there
(`apps/runner/src/integrations/claude-store.ts`, `savedAt` on every save). The server sees three kinds of signal:

| # | Signal | Where | What it means |
|---|--------|-------|---------------|
| S1 | Interactive sign-in finished from the app | `applyIntegrationSession` in `apps/server/src/commands/integrations.ts`, `m.state === 'connected'` (already appends `WorkstationIntegrationConnected`) | a new sign-in |
| S2 | A token or API key pasted on the app and accepted | `applyIntegrationCommandResult`, `cmd.type === 'integration.connect'` without failure (already appends `WorkstationIntegrationConnected`) | a new token |
| S3 | The runner's periodic `integrations.report` | `applyIntegrationsReport` (deletes and reinserts `workstation_integrations` rows) | sign-ins made outside the app (`aom-runner auth oauth-token`, `claude /login` on the computer): the status's `savedAt`, `account` (e-mail), `method` or `keyEnding` change |
| S4 | The runner's `runtimes.report` and `hello` | `runtimesReport` and `hello` in `apps/server/src/runner-gateway/handlers.ts` (both overwrite `workstations.runtimes`) | the detected plan facts of an account change (for example an upgrade picked up by a new sign-in) |

For AI kinds, `IntegrationStatus.kind` equals the plan scope (`claude-code`, `codex`, `gemini`). The instance is `''`
for the main account and the account key otherwise. The choice key is `<scope>|<instance || 'main'>`.

The runner's "found on this computer" hint (`ai-found.ts`, `Runner.foundSignIns`) describes the *user's own*
sign-in, offered as "Use this". It is not the runner account's credential, so **no runner change is needed**.

Repeat reports (reconnect, heartbeat, `integration.test`) carry the same `savedAt`, `account`, `method` and
`keyEnding`, and the same plan facts. A comparison on those fields does not fire on them.

### Estimate vs limit (R4)

- The real limit is the per-computer shift limit: the `ShiftLimit` form ("Shifts at once") in
  `apps/web/src/components/workstations/ShiftLimit.tsx`, shown in the workstation card on `/workstations`.
  `/workstations?open=<workstationId>` already opens that card (used by the Desk). Every account in the capacity
  response has a `workstationId`, so the link is exact.
- `crew/AiPlanCard.tsx` and `team/CapacityPanel.tsx` show the org number ("N agents at once", "x of N seats busy").
  Their wording already matches `agentsAtOnce`. No change is needed there.

## Options compared

**R1: how a choice can beat a detection**
- (a) A choice always wins while it is one of the scope's rows, and the reset hooks (S1 to S4) clear it when the
  credentials or the detection change. This needs no storage change. **Chosen.**
- (b) Store the detection with the choice and apply the choice only while the detection is the same. This changes the
  jsonb value shape, the projector, the reader and the event, which is more than the card needs.

**R2: which hook**
- Only S1 and S2 (app actions) would miss tokens saved with the runner CLI and logins made on the computer.
- S3 field comparison catches those. It compares a field only when both sides have it, so a runner that starts
  reporting a field it did not report before (for example after an upgrade) does not cause a reset.
- S4 (the detected plan id changed) covers "an upgrade is detected again" after the hand choice beat detection. It
  only fires when both the old and new detection are an id and the ids differ. A flap from an id to candidates and
  back to the same id never resets.
- **Use S1 + S2 + S3 + S4.** They all call one reset function.

## Design

### 1. Shared (`packages/shared/src/ai-plans/index.ts`, `events/workstation.ts`)

- `AI_PLANS`: `{ id: 'claude_max_20x', provider: 'claude', label: 'Ultra (Max 20x)', defaultAgentsAtOnce: 10 }`.
  The id is unchanged. No other row changes. `AI_PLAN_PROVIDER_WORDS` is unchanged (renaming Max 5x is out of scope).
- Detection (small, recommended): in `planOfAccount` for Claude, `tier.includes('ultra')` and type `ultra` or
  `claude_ultra` map to `claude_max_20x`. Add these next to the `max_20x` line. Do not change the existing mappings.
- `AiCapacityAccountSchema`: add `options: z.array(AiPlanIdSchema).default([])`. This lists the rows the viewer may
  pick with Change, and is empty when there is nothing to change.
- `aiCapacityOf` per account:
  ```ts
  const provider = a.scope === 'direct' ? null : AI_PLAN_SCOPE_PROVIDER[a.scope];
  const options: AiPlanId[] =
    'candidates' in of ? of.candidates
    : of.id === 'api_key' || !provider ? []
    : idsOf(provider);
  const pickable = options.length >= 2 ? options : [];   // gemini (one row), api key, direct: no Change
  const chosen = …stored choice…;
  if ('id' in of && chosen && pickable.includes(chosen)) { planId = chosen; planSource = 'chosen'; }
  else if ('id' in of) { planId = of.id; planSource = 'detected'; }
  else if (chosen && of.candidates.includes(chosen)) { planId = chosen; planSource = 'chosen'; }   // as today
  else candidates = of.candidates;                                                                  // as today
  … push { …, options: pickable }
  ```
  `candidates` keeps its meaning (non-empty only when the user must choose).
- New pure helpers, unit-tested, next to `aiPlanChoiceKey`:
  ```ts
  /** The plan-choice key of an AI integration instance, or null for other kinds. */
  export function aiPlanChoiceTarget(kind: string, instance: string): { scope: AiPlanScope; account: string } | null
  // kind ∈ AI_PLAN_SCOPES; account = instance === '' ? 'main' : instance; null when it fails ACCOUNT_KEY_RE.

  /** The sign-in behind an AI integration changed: a field present on both sides differs (account compared lowercased). */
  export function aiSignInChanged(
    before: { method?: string; account?: string; savedAt?: string; keyEnding?: string } | undefined,
    after:  { method?: string; account?: string; savedAt?: string; keyEnding?: string },
  ): boolean   // undefined before → false

  /** Accounts whose detected plan id changed between two runtimes reports (both detected ids, different). */
  export function detectedPlanChanges(before: unknown, after: unknown): Array<{ scope: AiPlanScope; account: string }>
  // use capacityInputsOf with a stub workstation + planOfAccount; skip 'direct'; non-array input → [].
  ```
  Use structural types, not `IntegrationStatus`, so `ai-plans` does not import `integrations/schema`.
- `WorkstationAiPlanChosen` payload: add `reason: z.enum(['new_sign_in']).optional()`. `changedBy` stays required.
  For a reset it is the user who signed in (S1, S2) or the computer's owner (S3, S4). The projector is unchanged.

### 2. Server

- `apps/server/src/commands/ai-plans.ts`:
  - Move the event append of `setAiPlanChoice` into a local `appendAiPlanChoice(ctx, tx, { workstationId, scope,
    account, planId, changedBy, actor, scope: userScope(owner), reason? })`. `setAiPlanChoice` keeps its checks and
    behaviour (Change reuses it as it is: PUT `/workstations/:id/ai-plan`). This keeps a single write path for the
    choice.
  - New `clearAiPlanChoicesOnNewSignIn(ctx, tx, workstationId, targets, by?: { userId: string })`:
    `SELECT user_id, ai_plan_choices FROM workstations WHERE id=$1 FOR UPDATE`. For each target whose key exists,
    append `WorkstationAiPlanChosen { planId: null, reason: 'new_sign_in', changedBy: by?.userId ?? ws.user_id }`.
    The actor is `userActor(by.userId)` when a user is given and `SYSTEM_ACTOR` otherwise. Return the number of resets.
    If no choice exists, it writes nothing (so repeats are no-ops).
- Hooks (each runs inside `withAppendTx`):
  - S1 `applyIntegrationSession`, after `upsertStatus` on `connected`: target `aiPlanChoiceTarget(m.kind,
    m.instance)`, `by = { userId: req.user_id }`.
  - S2 `applyIntegrationCommandResult`, `integration.connect` without failure: target from `req.kind` and
    `req.instance`, `by = { userId: req.user_id }`.
  - S3 `applyIntegrationsReport`: inside its existing transaction, **before** the `DELETE`, read the old rows
    (`SELECT kind, instance, status FROM workstation_integrations WHERE workstation_id=$1`). For each new AI status
    with `aiSignInChanged(old, new)`, add a target. Call the reset after the inserts.
  - S4 `runtimesReport` (it already reads `before`) and `hello` (read `runtimes` before its `UPDATE`): targets =
    `detectedPlanChanges(before, after)`. Wrap the call in `.catch` with a log line, like the other `sync…` calls, so
    a reset failure never fails a report.
  - Because S1 and S2 write the status (`upsertStatus`) before the next report arrives, S3 then sees no change. This
    avoids a double reset.
- `aiCapacityForOrg` is unchanged (it passes the choices through). `setAiPlanCapacity` and `overridesOf` are
  unchanged.
- Live refresh: `keysForEvent` already refetches `ai-capacity` for events on the `workstation-<id>` stream (test
  `ai-capacity refresh`). The reset event uses that stream, so the screen updates without a reload. Add one
  `keysForEvent({ type: 'WorkstationAiPlanChosen', … })` case to that test.

### 3. Web (`apps/web/src/components/ai-capacity/`)

- `words.ts`: new undrawn words, in the "pending owner confirmation" group (ledger B4/B6 rule):
  ```ts
  export const CHANGE = 'Change';
  export const changePlanLabel = (who: string) => `Change the plan of ${who}`;   // aria-label, contains "Change"
  export const CANCEL = 'Cancel';
  export const changeText = (who: string) => `Choose the plan of ${who}. The number follows the plan you choose.`;
  export const ESTIMATE_NOT_LIMIT = 'This number is an estimate from your plan, not a limit.';
  export const SHIFT_LIMIT_LINK = 'Set how many agents this computer runs at once';
  ```
- `PlanPicker({ account, initial?, onDone?, onCancel? })`:
  - rows = `account.options.length ? account.options : account.candidates`
  - `useState(initial ?? null)`, so the current plan is preselected
  - provider name from `AI_PLAN_SCOPE_PROVIDER[account.scope]`, not `candidates[0]` (which is empty in Change mode)
  - text: `changeText` when `onCancel` is given, `pickText` otherwise
  - Save: `save.mutate(body, { onSuccess: () => onDone?.() })`
  - a Cancel button (`variant` secondary) only when `onCancel` is given; it calls `onCancel` and sends nothing
  - Keep `data-testid="plan-picker"` and the radio label format `"<label> · N agents at once"`.
- `AccountPlanLine`: local `editing` state. When editing, render `<PlanPicker account initial={account.planId}
  onDone={close} onCancel={close} />`. Otherwise keep the existing `<p data-testid="account-plan-line">` text
  **exactly** (`label · N agents at once`; E2E specs match it), and put a `Button size="sm" variant="ghost"`
  `data-testid="change-plan"`, `aria-label={changePlanLabel(email ?? key)}`, text `CHANGE`, beside it (in a flex
  wrapper, outside the `<p>`). Show it only when `account.options.length > 0`. The candidates branch is unchanged.
- New `EstimateNote({ workstationId })`: `<p data-testid="estimate-note" className="text-xs text-muted">
  {ESTIMATE_NOT_LIMIT} <Link to={`/workstations?open=${workstationId}`} data-testid="shift-limit-link">
  {SHIFT_LIMIT_LINK}</Link></p>`.
- `AccountCapacity` (sign-in Done step):
  - API key branch: the line, then `EstimateNote`.
  - Known-plan branch: `roomFor` (unchanged), then `<AccountPlanLine account />` (plan name, Change and the inline
    picker), then `BASED_ON_PLAN` (unchanged, drawn), then `EstimateNote`.
- `ComputerPlans` (AI runtime section of the Integrations page): after the account list, render one `EstimateNote`
  for the computer when any account has a number.
- `crew/*` and `team/*`: no change. Their wording ("N agents at once") already matches.
- Help: `apps/web/src/help/articles/ai-runtimes.md#agents-at-once`. Add that the number is an estimate from the plan
  and not a limit. The limit is the computer's **Shifts at once** setting on the Workstations page (link
  `/workstations`). Add that **Change** next to the plan picks another plan, and that a new sign-in or token asks
  again (or uses the detected plan). Keep the anchor `{#agents-at-once}`.

### Risks

- **A hand choice now beats a detection.** If a user picks a wrong plan over a correct detection, the wrong plan stays
  until the user changes it again or signs in again. This is what AC 2 asks for. S4 clears the choice when the
  detection itself changes.
- **Older runners** that do not report `savedAt` or `account`: S3 does not fire for them, but S1 and S2 still do.
  This is acceptable.
- `hello` runs on every reconnect. S4 compares detected ids only, so it is quiet unless the plan facts really change.
- `options` defaults to `[]` in the schema. A web build that reads an older server response shows no Change, and
  nothing breaks.

## Tests and specs that repeat the old values

The builder updates these unit tests:
- `packages/shared/test/ai-plans.test.ts` (l.41 `TABLE.claude_max_20x` 3 → 10; l.121-128 "sizes one Claude Max 20x
  account at three" → Ultra and 10; l.166 and l.176)
- `apps/server/test/ai-plans.test.ts` l.79-84 (label and number)

The E2E spec `e2e/tests/team.spec.ts` l.218-225 is recorded for the tester. The radio name becomes
`/Ultra \(Max 20x\)/`, the line becomes `Ultra (Max 20x) · 10 agents at once`, and Team shows `of 10 seats busy`.
`e2e/tests/platform.spec.ts` uses Max 5x only, so it is unaffected.

## Acceptance criteria → design → test

| AC | Design | Test |
|----|--------|------|
| Change for a chosen plan; saves, updates without reload | `options`, `AccountPlanLine` editing, `PlanPicker` `initial` and `onDone`, query invalidation | web: an account with `planSource:'chosen'` shows `change-plan`. Click → `plan-picker` with the current radio checked. Pick another → PUT body `{scope, account, planId}`. After the refetch the line shows the new label and number |
| Change for a detected plan | `aiCapacityOf` choice beats detection | shared: detected `claude_pro` plus choice `claude_max_20x` → `planSource:'chosen'`, 10. Server: report a detected plan, PUT a choice, `/ai-capacity` shows it chosen, and a `WorkstationAiPlanChosen` event is written. Web: detected account shows Change |
| Cancel leaves the plan | Cancel sends nothing | web: click Change, then Cancel → no PUT call, line unchanged |
| New token or sign-in clears a hand choice, detected or prompt returns, event | S1 to S4 → `clearAiPlanChoicesOnNewSignIn` | server: (a) a choice on an account with candidates, then an `integrations.report` with a new `savedAt` → choice gone, `candidates` non-empty, event with `reason:'new_sign_in'`. (b) a choice over a detected plan, then S1 (session connected) → `planSource:'detected'`. (c) S2 connect result → reset. (d) S4 detected id changes → reset. Shared: `aiSignInChanged` and `detectedPlanChanges` cases |
| Unchanged re-report keeps the choice | field comparison only on fields both sides have; same ids → no S4 | server: the same `integrations.report` twice, and the same `runtimes.report` and `hello` → choice kept, no event. Shared: a field missing on one side → false; id→candidates→id → no change |
| Ultra label and 10, id unchanged | `AI_PLANS` row | shared: `aiPlanRow('claude_max_20x')` → label `Ultra (Max 20x)`, default 10. Other Claude rows still 3. `planOfAccount` with tier `max_20x` → same id |
| Operator override kept; 10 without | default only in code, no migration | shared: `aiPlanTableOf({claude_max_20x: 5})` → 5, overridden. `{}` → 10. Server: store 5 through PUT, read `/ai-plans` and `/ai-capacity` → 5. Reset to null → 10 |
| Operator can still edit Ultra | `setAiPlanCapacity` unchanged | server: PUT `/platform/ai-plans/claude_max_20x` 7 → applied, event written |
| Estimate, not limit, and link | `EstimateNote` in `AccountCapacity` and `ComputerPlans` | web: `estimate-note` text, and `shift-limit-link` href `/workstations?open=<id>` |
| Tests pass in CI | as listed above | shared, server and web unit suites; E2E change recorded for the tester |
