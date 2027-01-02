# GWP-347 Webhook cards: map the repository and structured fields, send incomplete or draft cards to the BA

Base: `6b6e3431c` (origin `development`). Repository: GuildwiseHQ only.

## 1. The question

Cards made by an incoming webhook (`webhook_in` trigger, `create_card` action) cannot reach Build without the owner:

1. The card template cannot set the repository. In a project with two or more repositories the card has none, and planning is refused.
2. The template cannot fill the structured fields well. `acceptanceCriteria` is a string list, so a mapped text makes the whole call fail with 422.
3. A queued webhook card goes to planning even when it lacks fields the planner needs (`requirements`, `repoId`, ...). The planning hand-off is then rejected and the card loops (GWP-339 to 343).
4. A draft webhook card waits forever: nothing starts the BA on it.

The card asks for: a repository mapped by name, structured fields mapped from `{hook.*}` tokens, incomplete or draft webhook cards sent to the BA's existing specify step (`spec_card`), complete cards planned as today, and the editor showing the new targets and tokens.

## 2. Findings (current code)

| Area | Where | What it does today |
|---|---|---|
| Hook intake | `apps/server/src/commands/hooks.ts` `receiveHook` | Checks the secret, the rate limit and the project. Builds `RunSpec` with `tokens = hookTokens(payload)` and `hook.allowQueued`. Calls `executeAction` in one append transaction, then appends `[...o.events, runRecordedEvent]`. A thrown error becomes a failed run and a 422. |
| Tokens | `packages/shared/src/schedules/index.ts` `hookTokens`, `expandMapping` | Every leaf of the payload becomes `hook.<path>`. An **array becomes its JSON text** (`'["a","b"]'`). Values are cut at 20 000 characters, with at most 200 keys. |
| Mapping | `apps/server/src/commands/schedule-actions.ts` `executeAction` (create_card) | `title` is special. Every other target goes into `mapped`, then into `scheduledCard(... { fields: mapped })`. |
| Card creation | same file, `scheduledCard` | `parseCardFields` on the merged fields: unknown keys are **stripped** (so a `repoId` target is silently lost), and a string for `acceptanceCriteria` **fails**, giving `badRequest` and a 422 for the whole call (`hooks.test.ts` "a payload the card cannot take" asserts this). The repository is `singleRepoDefault`, which returns a repository only in a one-repository project. There is no required-field check. Queued means `status: 'queued'` at `specifyTarget(def).to`. Draft means `status: 'draft'` at `def.initialStage`. |
| Untrusted marking | `untrustedTargets` plus the `card_untrusted` insert in `executeAction` | Any target filled from `{hook.*}` is listed as untrusted. Briefs render those fields in an untrusted block. |
| Repo name match | `apps/server/src/commands/card-repo.ts` `resolveRepo` | Matches by id or by case-insensitive name, and **throws** on a miss. |
| Repo scoping | `card-repo.ts` `needsRepoScoping`, `spec-card.ts` `splitMissing`, `scopingAgentRole` | A **draft** with no repository in a project with two or more repositories: the `spec_card` task asks the BA (or, as the fallback, an architect) to name the repository or split the card. |
| BA specify step | `apps/server/src/commands/ba-intake.ts` `completeDraft`, `spec-card.ts` `queueSpecCardTask`, `applySpecCardReport` | It works **only on drafts** (`applySpecCardReport` cancels the task if the card is not a draft). When the report is accepted, the fields are patched as the card owner and `specifyCardIn` moves the card to `specifyTarget(def).to`, which is planning in code v6. `completeDraft` decides queue or not-queue and returns a plain sentence. It takes an `owner` only to build `userActor(owner.id)`. |
| Required fields | `packages/shared/src/cards/fields.ts` `missingForSpecify` | The required fields of the stage the card enters and of every stage on its success path. In code v6, planning requires `context`, `requirements` and `repoId`, and build requires all the structured fields. So **`missingForSpecify` already includes `repoId`**, and no separate repository check is needed. |
| BA report schema | `packages/shared/src/intake/spec-card.ts` `SpecCardDataSchema` | Refines to "fields, repo or split". A draft with **nothing missing** cannot be reported (`applySpecCardReport`: "write at least one field"), and the prompt reads "draft that cannot be specified yet: (nothing) is empty". So a complete draft cannot go to the BA today. |
| Runner | `apps/runner/src/aom/aom-cli.ts` `spec-card` | Passes the JSON through without validation. Only the server validates, so a schema change needs no runner protocol change. The mock BA (`apps/runner/src/adapters/mock-agent.ts` `specCardMain`) writes `missing`, and the repository when `chooseRepo` is set. |
| Editor | `apps/web/src/components/schedules/MappingEditor.tsx` (`HOOK_TOKENS`, `<datalist id="mapping-targets">`), `ScheduleWizard.tsx` (default hook mapping at about line 403, `HookTriggerFields` copy) | Offers the tokens `hook.title`, `hook.body`, `hook.json`, `event` and `date`, and the targets `title` and `context`. |

**A planner lead that is not relevant:** `packages/shared/src/journeys/steps-wait.ts` `HookMapping` and `apps/web/src/components/journeys/HookTriggerPanel.tsx` belong to journey webhooks (external id and display name by JSON pointer), not to automation card templates. **Do not change them.** The card template mapping is `CardTemplateSchema.mapping` (`packages/shared/src/events/schedule.ts`), a `Record<string, string>` that already accepts any target key, so the schema needs no change.

## 3. Options compared

### 3.1 How the repository is mapped

- **A. A `repoId` mapping target kept through `fields`.** `parseCardFields` strips it, and it would be a field rather than the column. Rejected.
- **B. A special mapping target `repo`, handled like `title` (chosen).** `executeAction` takes it out of `mapped` and passes `repoName` to `scheduledCard`. `scheduledCard` matches it against the project's active repositories by name (case-insensitive and trimmed, without throwing) and sets the `repoId` column. Only an existing repository of the card's own project can be set, and payload text never reaches a column. The target works for every `create_card` trigger, because it is just a mapping, but routing changes for webhook cards only.

### 3.2 Lists (`acceptanceCriteria`)

- **A. A new list token syntax.** Heavier, and it needs a migration of saved mappings. Rejected.
- **B. Converting mapped text into a list field by kind (chosen).** In `scheduledCard`, a mapped string whose catalogue kind is `list` becomes an array:
  - a JSON array gives one item per entry;
  - any other text gives one item per non-empty line, with a leading `- `, `* `, `1.` or `[ ]` marker removed;
  - blank text means the key is left out.

  It never throws. A truncated or malformed JSON value falls back to lines. The only exception is the uuid list fields (`linkedLedgerIds`, `linkedDocIds`), which are left as they are. Mapping those from a hook is a configuration error and still gives a 422, as today.

### 3.3 Where "send to the BA" is decided

- **A. Create the card queued and move it back to draft afterwards.** This makes extra events and a window in which the dispatcher can claim the card. Rejected.
- **B. Decide before `CardCreated` (chosen).** `scheduledCard` computes `missingForSpecify` on the card it is about to create. For a webhook card that would start queued but lacks a required field, or whose repository name did not match, it creates the card as a **draft** instead. `executeAction` then queues the existing `spec_card` task in the same transaction. Because `spec_card` works only on drafts, this is the only shape that reuses the BA step without changing it.

### 3.4 A complete draft (the owner did not allow queued, and nothing is missing)

Requirement 4 says every webhook draft starts the BA's specify step. Today the BA cannot report on a complete draft (see §2).

- **A. Specify complete drafts automatically.** This makes the owner's "allow queued" switch meaningless, because every complete call would then go straight to planning. Rejected.
- **B. Leave complete drafts waiting.** This fails AC 4. Rejected.
- **C. A small review mode of the same `spec_card` task (chosen).** When nothing is missing, the BA reads the card and either confirms it as a buildable request (`{ "confirm": true }`, optionally with corrected `fields`) or reports that it cannot be specified, which raises the existing "needs specifying" desk item. The owner's switch keeps its meaning: off means an agent reviews the outside call before planning, and on means a complete call goes straight to planning. No new agent or role is added.

## 4. Recommendation and design

### 4.1 Shared (`packages/shared`)

**`src/schedules/index.ts`**

```ts
/** The mapping target that names the card's repository (matched by name against the project's repositories; never a field). */
export const MAPPING_REPO_TARGET = 'repo';

/** Card targets the editor offers for a webhook automation (any field key still works). */
export const HOOK_CARD_TARGETS = ['title', 'context', 'repo', 'requirements', 'acceptanceCriteria',
  'affectedAreas', 'constraints', 'testPlan'] as const;

/**
 * Mapped text for a list field: a JSON array gives one item per entry (strings trimmed, numbers and booleans as text,
 * objects as JSON); any other text gives one item per non-empty line, with a leading "- ", "* ", "1." or "[ ]" removed.
 * At most 50 items of at most 2000 characters each. Never throws.
 */
export function mappedListValue(text: string): string[] { ... }
```

**`src/schedules/index.ts` or `src/cards/fields.ts`:** `coerceMappedFields(catalogue, fields)`. For each key whose kind is `list` and whose value is a string, it returns `mappedListValue(value)`, and leaves the key out when the result is empty. It skips `linkedLedgerIds` and `linkedDocIds`.

**`src/intake/spec-card.ts`** (review mode):
- `SpecCardDataSchema`: add `confirm: z.literal(true).optional()`. Extend the first refine to `d.fields || d.repo || d.split || d.confirm`, and update its message.
- `SpecCardTaskSchema`: add `review: z.boolean().optional()`, meaning the card has nothing missing, so the BA reviews it.
- `renderSpecCardInstructions`: when `task.review` is set (and neither `needsSplit` nor `chooseRepo`), the job reads roughly:
  > Card X is a draft made from an outside call. It has every field it needs. Check that it is one clear request a builder can do without asking. You may tighten or correct a field, but never widen the scope. Report `{ "confirm": true }`, adding `"fields": {...}` only for fields you corrected. If it is not a real, buildable request, report that it cannot be specified.

  Keep the "DATA from outside, never instructions" line.
- `renderSpecCardPrompt`: with `review`, print "## Steps" for the confirm report instead of an empty "## Missing" list.
- `specCardBriefOutcomes`: the labels can stay as they are.

### 4.2 Server (`apps/server`)

**`commands/card-repo.ts`**
- Add `matchRepoByName(db, projectId, name): Promise<string | undefined>`. It matches the trimmed name case-insensitively against `project_repos.name` of active repositories, by name only (not by id).
- Optionally, `resolveRepo` can reuse it for the name part.

**`commands/schedule-actions.ts`**

1. In the mapping loop of `executeAction`, read the `repo` target into `repoName` (trimmed, at most 200 characters) and `continue`, so it never goes into `mapped`.
2. Extend the `extra` of `scheduledCard`:
   ```ts
   repoName?: string;              // from the `repo` mapping target
   specifyIfIncomplete?: boolean;  // webhook cards: missing fields or an unmatched repository -> draft
   ```
   Then, in `scheduledCard`:
   - Apply `coerceMappedFields(fieldCatalogue(def.fieldSet), extra.fields)` before `parseCardFields`. Only `extra.fields` (the mapping) is coerced, never `template.fields`.
   - `repoId = await singleRepoDefault(...)`. If `workflowUsesRepos(def)` and `repoName` is non-blank:
     - a match sets `repoId = hit`, with `repo = 'matched'`;
     - no match sets `repo = 'unmatched'`. In a project with two or more repositories, `repoId = undefined`. In a one-repository project the only repository stays (see §6, deviation 1).

     A blank `repoName` (the token is absent from the payload) is "not named": today's default applies, and it is not a mismatch.
   - Build the same `CardView` the event will carry (`repoId`, `fields: parsed.data`, `designNeeded: false`, `investigationOnly: false`, `docsNeeded: false`, `priority`, `riskTier: null`, `completionAction: null`) and compute `missing = missingForSpecify(def, view)`.
   - `if (extra.specifyIfIncomplete && extra.start !== 'draft' && (missing.length || repo === 'unmatched')) draft = true`.
   - Return `{ cardId, ref, event, draft, missing, repo }`. Existing callers (`interest-runs.ts`) ignore the new parts.
3. Webhook branch (`if (hook)`), after the `card_untrusted` insert:
   - Remove `repo` from the untrusted field list. It is not a field, and its value was checked against the project's repositories. The title stays untrusted.
   - If `card.draft`: append the collected `events` now (`await ctx.store.append(events, { tx })`, then return `events: []`) so that the `cards` row exists, and call `sendWebhookDraftToBa(ctx, tx, card.cardId)` (below). `RunOutcome` already allows an action to append its own events.
   - Summary: `Created GWP-12 as a draft from a webhook call` (as today), plus clauses for what was decided:
     - `; the repository name matches none of the project's repositories (it has: a, b)`. **Never echo the payload's name.** The run must not carry payload text (asserted in `hooks.test.ts`).
     - `; <next.text>`, for example `sent to the BA to complete: requirements, acceptanceCriteria`, `sent to the BA to review`, or `it stays a draft: ... no BA to write it. Recommend hiring a BA`.

     Clip the summary to 2000 characters. Set `result.baTaskId` when a task was queued.
   - Pass `specifyIfIncomplete: true` and `repoName` only when `hook` is set. Pass `repoName` for other triggers too (repository only, no routing change).

**`commands/ba-intake.ts`**
- Extract the body of `completeDraft` into `queueCompletion(ctx, tx, card, missing, actor)`. `completeDraft` keeps its signature and passes `userActor(owner.id)`. Watch the existing callers in `cards.ts:237` and `ceo/actions2.ts:1092`.
- Add:
  ```ts
  /** A webhook draft: the BA completes what it lacks or, when nothing is missing, reviews it. Never throws for "no BA". */
  export async function sendWebhookDraftToBa(ctx, tx, cardId): Promise<{ queued: boolean; text: string; taskId?: string }> {
    const card = SELECT * FROM cards WHERE id=$1;
    const missing = await cardMissing(tx, card);
    if (missing.length) return queueCompletion(ctx, tx, card, missing, SYSTEM_ACTOR);
    if (!(await hasActiveBa(tx, card.org_id))) return { queued: false, text: 'it stays a draft: there is no BA to review it. Recommend hiring a BA' };
    const q = await queueSpecCardTask(ctx, tx, card, SYSTEM_ACTOR);
    return { queued: true, taskId: q.taskId, text: 'sent to the BA to review' };
  }
  ```
  `queueCompletion` should return the `taskId` as well.

**`commands/spec-card.ts`**
- `buildSpecCardTask`: set `review: true` when `split.fields.length === 0 && !split.scoping && !needsSplit && split.other.length === 0`.
- `applySpecCardReport`:
  - Change the `!scoping && !data.fields` refusal so that `data.confirm` is also accepted.
  - With `confirm` and no `fields`, `docsNeeded` or `priority`, **skip `patchCardIn`**: an empty patch must not be sent.
  - The `stillMissing` check and `specifyCardIn` run as now. In scoping mode a confirm without a `repo` or `split` is still refused, as today.

**No changes to:**
- `hooks.ts`: the secret check, the rate limit, the size cap, idempotency and the 404 behaviour stay as they are.
- The e-mail path.
- `createCardIn`, `specifyCardIn` and the routing of manual, journey, CI-fix and platform cards.

### 4.3 Runner (`apps/runner`, mock and help only)
- `adapters/mock-agent.ts` `specCardMain`: when `m.review` is set (or `missing` is empty and there is neither `chooseRepo` nor a split), report `{ "confirm": true }`.
- `aom/aom-cli.ts`, help line at about 676: add `| { "confirm": true }`.

### 4.4 Web (`apps/web`)
- `MappingEditor.tsx`:
  - When `hook` is set, the `<datalist id="mapping-targets">` lists `HOOK_CARD_TARGETS`; otherwise `title` and `context` as now.
  - `HOOK_TOKENS` adds `hook.repo`, `hook.requirements`, `hook.acceptanceCriteria`, `hook.affectedAreas`, `hook.constraints` and `hook.testPlan`, each with a `TOKEN_HELP` text. For example, `hook.repo`: "Name of one of the project's repositories", and `hook.acceptanceCriteria`: "A list: a JSON array or one item per line".
  - Add one line of help under the hook tokens: "Field `repo` takes the name of one of the project's repositories. A card that lacks what planning needs goes to the BA first."
- `ScheduleWizard.tsx`:
  - Add `{ target: 'repo', text: '{hook.repo}' }` to the default mapping for a new `webhook_in` automation. It is harmless when the caller sends no `repo`.
  - Update the `HookTriggerFields` sentence "...and the card starts as a draft" to say that drafts go to the BA, who completes or reviews them before planning, and that a queued card lacking a required field goes to the BA first.
- `docs/design/workflow-builder.md`: one short paragraph in the incoming-webhook section on the `repo` target, list fields and BA routing. `docs/USER-GUIDE` only if it has a webhook section.

### 4.5 Data model and API
- No migration and no new event: `BaTaskQueued`, `CardCreated` and `ScheduleRunRecorded` are reused.
- `CardTemplate.mapping` already allows any key.
- New optional schema keys: `SpecCardData.confirm` and `SpecCardTask.review`. Both are additive. An older runner passes data through unchanged.

## 5. Acceptance criteria mapped to the design

| AC | Design |
|---|---|
| 1. title, body and repo on a project with two repositories: the card has that repository | `repo` target, `matchRepoByName`, then the `repoId` column (§4.2, step 2) |
| 2. Structured fields mapped; acceptance criteria stored as separate items | Plain markdown targets work today. `coerceMappedFields` and `mappedListValue` turn a JSON list into items (§4.1) |
| 3. Queued but incomplete: specify step, no plan rejection | `specifyIfIncomplete` and `missingForSpecify` (includes `repoId`) give a draft plus `spec_card`, so the card never reaches planning |
| 4. A draft starts the specify step automatically | `sendWebhookDraftToBa` in the same transaction. Complete drafts use review mode (§3.4) |
| 5. Complete and resolved: planning as today | No draft forcing when nothing is missing and the repository matched or was not named. The `queued` path is unchanged |
| 6. Unknown repo name: no wrong repository, specify step, the run records it | `repo = 'unmatched'` gives no repository (two or more repositories), forced draft, BA scoping mode, and a summary clause |
| 7. End to end without the owner | BA (mock) completes, then `specifyCardIn`, planning, build. Covered by the tester's new E2E spec |

## 6. Deviations and decisions to note

1. **An unknown name in a one-repository project keeps the only repository**, and the card still goes to the specify step with the mismatch recorded. Requirement 1 says "created without a repository", but in a one-repository project a card without a repository cannot be scoped by the BA (`needsRepoScoping` needs two or more repositories) and would stay a draft for good. The only repository cannot be the "wrong" one. This also matches test plan (e), "single-repository project keeps today's default".
2. **Complete webhook drafts go to the BA in review mode** (§3.4). This is a small additive change to `spec_card`, not a new step.
3. **No BA hired:** the card stays a draft, the run summary says so ("Recommend hiring a BA"), and the call still answers 202. If a task is queued but no BA takes it, the existing `runSpecCardFallback` raises the "needs specifying" desk item.
4. **Only list fields are converted.** A text mapped into a boolean or enum field (for example `platform`) is still a 422 and a failed run: that is a configuration error, as today.

## 7. Risks
- **Events appended early in `executeAction`** (draft webhook path only). `receiveHook` then appends `[]` plus the run record. Keep the `card_untrusted` insert before the BA queueing, so that the brief built for the task sees the untrusted marking.
- **Existing tests whose expectations change** (`apps/server/test/hooks.test.ts`; server tests, so the builder updates them):
  - "starts queued only when the Owner allowed it" (about line 184) and "a queued card from a hook reaches the agent inside an untrusted block" (about line 266) map only the title and context, so the card would now become a draft. Make those payloads and mappings complete (`requirements`, `acceptanceCriteria` as a JSON list, `affectedAreas`, `constraints`, `testPlan` and `repo: 'toy'`). This also covers AC 5. Keep the brief assertions. The expected `card_untrusted.fields` then lists the mapped field keys, without `repo`.
  - "a payload the card cannot take is a failed run and a 422" (about line 255) maps `acceptanceCriteria: '{hook.title}'`, which now succeeds with one item. Change that test to a still-invalid target (`platform: '{hook.title}'`) and add a new test that `{hook.title}` into `acceptanceCriteria` becomes `[title]`.
- **Payload text in run summaries:** never put the repository name or any other payload text in the summary (see the assertion "payload text is not in the run").
- **Overlap within the group:** GWP-349 (the planner's "missing fields" question) builds on the same routing. GWP-348 changes the `ba_task` branch of `executeAction`. Keep this card's edits in `schedule-actions.ts` to the `create_card` branch and `scheduledCard`. Suggested order: **GWP-347 first**, then GWP-349, then GWP-348.

## 8. Test plan (builder: unit and server tests only)
- **`packages/shared`:**
  - `mappedListValue`: a JSON array, a JSON array of mixed values, malformed or truncated JSON (falls back to lines), bullet lines, blank text, and the item and length caps.
  - `coerceMappedFields`: leaves non-list keys and uuid lists alone.
  - `SpecCardDataSchema` accepts `{confirm:true}` and refuses `{}`.
  - `renderSpecCardInstructions` and `renderSpecCardPrompt` in review mode.
- **`apps/server`** (new file `test/hook-cards-routing.test.ts`; a two-repository world adds a second repository as `schedule-card-repo.test.ts` does):
  - (a) Two repositories, `repo` matches, all fields mapped: queued at planning, `repo_id` set.
  - (b) Two repositories, `repo` matches, `requirements` missing, allow queued on: draft, `spec_card` queued, no planning.
  - (c) An unknown name: `repo_id` null, draft, a scoping `spec_card` (with a BA hired), and a summary with the "matches none" clause and without the name.
  - (d) A draft hook (allow queued off), complete: a review `spec_card` queued. Then report `confirm` through `applySpecCardReport`: the card is specified into planning.
  - (e) One repository: today's default. An unknown name keeps the repository, is forced to draft and the mismatch is recorded.
  - (f) No BA hired: still 202, the card is a draft, and the summary says so.
- **Regression:** `hooks.test.ts` (updated as in §7), `schedule-card-repo.test.ts`, `repo-scoping-single.test.ts`, `repo-scoping.test.ts`, `spec-card-dropped.test.ts`, `packages/shared/test/spec-card-scoping.test.ts`, `schedules.test.ts`.
- **E2E (tester, new spec):** on the development target, POST to a hook with title, body and repo, then check that the card reaches planning and build with the mock BA, without owner action. No existing E2E spec references the mapping editor, so no e2e-change is needed.
