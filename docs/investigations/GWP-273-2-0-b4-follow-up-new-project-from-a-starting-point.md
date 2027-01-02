# GWP-273 (2.0 B4 follow-up): new project from a catalogue starter or an existing repository

Date: 2026-12-18. Status: design. Base: `development` at fb19fb183.

## 1. The question

The new-project flow on `/new` (B4) takes three inputs: one sentence (done), a starting point from the stack
catalogue (B1), and an existing repository (B6). All three must end on the same plan screen (`PlanView`) with the same
draft lifecycle (draft, question, edit, redraft, retry, discard, start), and the sentence path must stay as it is. What
is missing, and how should it be added?

## 2. Findings

### 2.1 What exists

- **Shared** `packages/shared/src/projects/plan.ts`: `PlanSourceSchema` is a discriminated union of three kinds:
  - `sentence { text }`: goes to Ada on the runner.
  - `starting_point { point, text? }`: `point` is one of the eight np-01 tiles (`PLAN_STARTING_POINTS`: website,
    online_shop, ... office_work). It also goes to Ada. The runner turns it into the line `Starting point: A website.`
    (`apps/runner/src/plan/instructions.ts:60`). **This is not a catalogue starter.** A tile names a kind of project;
    Ada still chooses the stack.
  - `repository { inspectionId }`: the server builds the plan itself (see below).
- `packages/shared/src/projects/plan-run.ts`: `PlanRunSourceSchema` (what the runner accepts) has only `sentence` and
  `starting_point`. The runner never sees a repository source.
- `packages/shared/src/projects/plan-catalogue.ts`: `BUILT_WITH_OPTIONS` (catalogue starters + three no-code options),
  `builtWithOption`, `toolsForBuiltWith`, `isStarterId` (over `STARTERS` from `stacks/catalogue.ts`), `planCrewPreset`.
  The catalogue has **no crew preset per starter**: `Starter` has id, name, tag, why, whenNot, parts, tools, create,
  identify, start. The crews are `solo`, `product`, `full` (`packages/shared/src/crews/index.ts`).
- `packages/shared/src/projects/plan-from-inspection.ts`: `planFromInspection` is a pure function that builds a whole
  plan with no model call. Name from the repository, key from the name (`freeKey`), Built with from the recognised
  starter plus the first two other code options as alternatives, crew `product`, one fixed first card. It is the model
  for a starter plan.
- **Server** `apps/server/src/commands/project-plan.ts`:
  - `startPlanDraft` and `redraftPlan` each have a `source.kind === 'repository'` branch that calls
    `planFromRepository` (inspection row of this org and user, `done`, the computer still the user's) and writes the
    draft straight to `ready`. Every other kind goes through `sendPlanRequest` to Ada.
  - `retryPlanDraft` always calls `sendPlanRequest`. A repository draft is never `failed` today (it is written as
    `ready`, and the offline and timeout paths only touch `drafting`), so this is not reachable. If it ever were, the
    runner would refuse the payload, because `PlanRunSourceSchema` has no repository kind. `sendPlanRequest` hides this
    with a cast (`draft.source as ProjectPlanPayload['source']`).
  - `sourceTexts` (the input to `assertNoSecret`) covers sentence and starting_point text and returns `[]` for repository.
  - `assertManager` is the first line of every command. `assertWithinLimit(..., 'projects')` is in `startFromPlan`, which
    all sources share.
  - Request validation errors come back as `400 { error: { code: 'validation_error', message: 'request validation
    failed: <path>: <message>' } }` (`apps/server/src/app.ts:512`).
- **Web** `apps/web/src/pages/new-project/`:
  - `NewProject.tsx` `Describe`: the sentence form, "Or start from", and a grid `data-testid="plan-tiles"` with the eight
    tiles plus "I already have code" (`plan-tile-existing-code`, opens `BringIn`).
  - `BringIn.tsx`: Picker (local clones, git address), Reading (polls the inspection, then `useStartPlanDraft` or
    `useRedraftPlan` with `{ kind: 'repository', inspectionId }`), failed with Try again / Back.
  - `PlanView.tsx`: one plan screen for every source. The line under the heading, the quoted text with **Edit**
    (`plan-redraft`, which leads to redraft), shows **only for a sentence**. So a repository draft (and a tile draft) has
    no way back to redraft from the plan screen. The only way out is Discard.
  - `usePlanDraft` parses the response with `PlanDraftDtoSchema`, so any new source kind must be in `PlanSourceSchema`.
- **Tests that pin the describe screen** (must stay unchanged):
  - `e2e/tests/project-plan.spec.ts:116`: `plan-tiles` holds **exactly 9 buttons**.
  - `apps/web/src/test/new-project-plan.test.tsx:122-153`: the tiles' words, and the exact sentence and tile request
    bodies.
  - `packages/shared/test/project-plan.test.ts:223`: the source accepts sentence and starting_point and rejects
    `point: 'game'`.
- **Test coverage of path (c), existing repository:**
  - Covered: shared `plan-from-inspection.test.ts` (8 cases), web `bring-in-existing-code.test.tsx` (plan screen,
    picker, waiting, failed), e2e `bring-in-existing-code.spec.ts` (Next.js and Django clones, unknown stack, start,
    rebuild, failures, refused open) and `project-plan.spec.ts:155` (unknown inspection gives 404).
  - **Not covered:** `apps/server/test/project-plan.test.ts` has no repository case at all: start, redraft keeping the
    source, non-manager, an inspection that is not done or belongs to someone else. There is also no web test that the
    picker sends a repository source through *redraft* when a draft exists.

### 2.2 What this means

- **Path (c) works end to end.** Gaps: the missing server tests, retry routing (latent, see 2.1), and no Edit/redraft
  entry on the plan screen for a repository draft.
- **Path (b), a catalogue starter, does not exist.** The `starting_point` kind is the np-01 tile, a different thing.
  The card's "starting point from the stack catalogue" means a B1 starter id (nextjs, astro, ..., empty).

## 3. Options

### 3.1 Source shape for a catalogue starter

| Option | Verdict |
| --- | --- |
| Widen `starting_point` with an optional `starterId` (and `point` optional) | No. It mixes two meanings in one kind, and the runner's `PlanRunSourceSchema` would need the same change. The tile request `{kind:'starting_point', point}` must stay byte-identical, which gets awkward to keep. |
| Replace `point` by starter ids | No. It breaks the tile request shape and the existing tests (forbidden by the card). |
| **New kind `starter { starterId }`** | **Chosen.** Additive, so old clients and the tile and sentence shapes are untouched. It reads like `repository { inspectionId }`. GWP-240 section 5.2 only fixes how B4 *reads* the catalogue (through `plan-catalogue.ts`); it does not fix a starter source, so this does not conflict with it. |

### 3.2 Who builds a starter plan

| Option | Verdict |
| --- | --- |
| Send `{starter}` to Ada on the runner (stack locked, Ada writes name, crew, cards) | No. A starter alone says nothing about *what* to build, so Ada would mostly answer "I need to know what you want to build". That is the sentence path with extra steps. It also needs a runner protocol change, a capability bump and a model call for a choice the user already made. |
| **Build it in code, like the repository path (`planFromStarter`)** | **Chosen.** The user picked the stack, so nothing needs judgement. It is deterministic, instant (`ready` at once), needs no runner change, and is tested by pure unit tests. Everything else (name, key, team, tools, first cards) can be changed on the plan screen as usual. A user who wants Ada's judgement types a sentence. |

### 3.3 Unknown starter id

Validated in the shared schema: `starterId: z.string().max(60).refine(isStarterId, { message: PLAN_UNKNOWN_STARTER })`.
The route then refuses it with `400 validation_error` and the message `request validation failed: source.starterId: That
starting point is not in the stack catalogue.`, before the handler runs, so no draft is created. `planFromStarter`
checks `isStarterId` again (it returns `{ ok: false }`, and the server maps that to `400 unknown_starter` with the same
message) for direct callers. The test plan asks for the rejection in the shared schema, so the refine lives there and not
only on the server. A starter id removed from the catalogue later behaves like a removed stack in a saved plan today
(the plan's `builtWith` would fail too), so there is nothing new to handle.

### 3.4 Where the third choice sits on `/new`

`plan-tiles` must keep exactly 9 buttons (e2e asserts it), so the new entry goes **outside** that grid: one button
directly below it, "Start from a stack" (`data-testid="plan-pick-stack"`). It opens a small picker view like `BringIn`
that lists every catalogue starter by name and tag. All three choices (the sentence box, the tiles and "I already have
code", and "Start from a stack") are then visible on one screen and are all native buttons or inputs, so they are reachable
by keyboard.

## 4. Recommendation and design

### 4.1 Shared (`packages/shared`)

**`src/projects/plan.ts`**: add the kind to `PlanSourceSchema` (keep the other three unchanged, in place):

```ts
export const PLAN_UNKNOWN_STARTER = 'That starting point is not in the stack catalogue.';
// in the union, after starting_point:
/** A starter picked from the stack catalogue (B1): the plan is filled in from it by code, no model call. */
z.strictObject({
  kind: z.literal('starter'),
  starterId: z.string().max(60).refine(isStarterId, { message: PLAN_UNKNOWN_STARTER }),
}),
```

`plan.ts` already imports from `plan-catalogue.ts`; add `isStarterId` to that import. `PlanRunSourceSchema` in
`plan-run.ts` stays as it is: the runner never gets a starter.

Also export a helper the server uses to route sources (in `plan.ts` or `plan-run.ts`):

```ts
/** Sources the server turns into a plan itself (no model call); every other kind goes to Ada. */
export const isDirectPlanSource = (s: PlanSource): s is Extract<PlanSource, { kind: 'repository' | 'starter' }> =>
  s.kind === 'repository' || s.kind === 'starter';
```

**New `src/projects/plan-from-starter.ts`** (export it from `projects/index.ts`), modelled on `planFromInspection`:

```ts
export type StarterPlanInput = {
  starterId: string;
  workstationId: string;
  takenKeys: readonly string[];
  repoOwner: string | null;          // the server sends null today, as for Ada's plans
};
export type StarterPlanResult = { ok: true; plan: ProjectPlan } | { ok: false; reason: string };

const FIRST_CARD: PlanFirstCard = {
  title: 'Decide what the first version does',
  description: 'Write down who it is for and what the first version must do, so the team can split it into cards.',
};

export function planFromStarter(input: StarterPlanInput): StarterPlanResult {
  if (!isStarterId(input.starterId)) return { ok: false, reason: PLAN_UNKNOWN_STARTER };
  const opt = builtWithOption(input.starterId);           // always set for a starter id
  if (!opt) return { ok: false, reason: PLAN_UNKNOWN_STARTER };
  const name = opt.name;                                  // "Next.js web app"; editable under Code lives in
  const k = keyFromName(name);
  const key = freeKey(k.length >= 2 ? k : 'PRJ', input.takenKeys);
  if (!key) return { ok: false, reason: 'no valid free key' };
  const alternatives = BUILT_WITH_OPTIONS.filter((o) => !o.noCode && o.id !== opt.id).slice(0, 2);
  const crew = planCrewPreset('product');                  // the catalogue gives no preset per starter
  if (!crew || alternatives.length !== 2) return { ok: false, reason: 'catalogue incomplete' };
  const candidate = {
    version: 1 as const, name, key,
    builtWith: {
      pick: { id: opt.id, reason: 'You picked this starting point.' },
      alternatives: alternatives.map((a) => ({ id: a.id, reason: a.why.slice(0, 300) })) as [Choice, Choice],
      chosen: opt.id,
    },
    repository: { kind: 'new' as const, owner: input.repoOwner, name: repoSlug(name) },
    crew: { preset: crew.id, reason: 'The usual team for an app people will use. You can change it.' },
    tools: opt.tools.map((t) => ({ id: t.id, install: true })),
    runsOn: { workstationId: input.workstationId },
    firstCards: [FIRST_CARD],
  };
  const parsed = ProjectPlanSchema.safeParse(candidate);
  return parsed.success ? { ok: true, plan: parsed.data }
    : { ok: false, reason: parsed.error.issues.map((i) => i.message).join('; ') };
}
```

Notes:
- "Crew preset where the catalogue gives one": it gives none today, so `product` is used, the same default as
  `planFromInspection`. If B1 later adds a preset per starter, it is one line here.
- All starters are code starters (`noCode: false`), including `empty`, so the repository is always `new`. That
  matches `completePlan` with `repoOwner: null`.
- The pick, alternatives and crew reasons are model-free fixed words. They are plan data, not screen words, the same
  as `FIRST_CARD` in `plan-from-inspection.ts`.

### 4.2 Server (`apps/server/src/commands/project-plan.ts`)

1. `sourceTexts`: cover every kind explicitly, so no new kind can skip the check:
   ```ts
   const sourceTexts = (s: PlanSource): (string | undefined)[] =>
     s.kind === 'sentence' ? [s.text] : s.kind === 'starting_point' ? [s.text]
       : s.kind === 'starter' ? [s.starterId] : [];   // repository: an id only; the address was checked on inspection
   ```
2. One helper for the sources built by code. It replaces the two copies of the repository branch:
   ```ts
   /** Builds the plan for a source that needs no model (repository, starter). */
   async function directPlan(db, user, org, source: DirectSource, wantWs?: string | null)
     : Promise<{ plan: ProjectPlan; workstationId: string }> {
     if (source.kind === 'repository') return planFromRepository(db, user, org, source.inspectionId);
     const computers = await userComputers(db, user.id, org.id);
     const ws = (wantWs && computers.find((c) => c.id === wantWs)) || computers[0];
     if (!ws) throw conflict('no_computer', 'connect a computer first');
     const built = planFromStarter({ starterId: source.starterId, workstationId: ws.id,
       takenKeys: await takenKeys(db, org.id), repoOwner: null });
     if (!built.ok) throw badRequest('unknown_starter', built.reason);
     return { plan: built.plan, workstationId: ws.id };
   }
   ```
   - `startPlanDraft`: `if (isDirectPlanSource(source))` → `directPlan(db, user, org, source, input.workstationId)`,
     then the existing INSERT as `ready`. A starter id that `planFromStarter` refuses throws before the INSERT, inside
     the transaction, so no row is written.
   - `redraftPlan`: same branch, with `wantWs = d.workstation_id` (keep the draft's computer when it is still the
     user's), then the existing UPDATE to `ready`.
   - `retryPlanDraft`: read `d.source`. If it is a direct source, rebuild with `directPlan` and UPDATE to `ready` (the
     same UPDATE as redraft, but `source` unchanged). Otherwise send to Ada as today. This keeps "retry keeps the source"
     true for every kind, and removes the latent case where a repository source would be sent to the runner.
3. `sendPlanRequest`: replace the cast with a check: `const run = PlanRunSourceSchema.safeParse(draft.source); if
   (!run.success) return setFailed(db, draft.id, 'error');`, and put `run.data` in the payload. A non-runner source can
   then never reach the computer.
4. Guards: `assertManager` and `assertNoSecret(...sourceTexts)` stay first in `startPlanDraft` and `redraftPlan` (they
   run before the source branch, so they apply to all kinds). `retryPlanDraft` keeps `assertManager`. The org limit
   (`assertWithinLimit('projects')`) is in `startFromPlan`, which every source shares. No change there.
5. `answerPlanQuestion`: no change. A direct draft is never in `question`, so it answers `409 plan_not_question`, which
   is the same answer a ready sentence draft gets.
6. Routes (`apps/server/src/routes/project-plan.ts`): no change. The body schemas take the new kind through
   `PlanSourceSchema`.

### 4.3 Runner

No change. `PlanRunSourceSchema` and the `project.plan` handler stay as they are, and
`apps/runner/test/project-plan.test.ts` is untouched (the card's runner tests apply only "if the plan request changes").

### 4.4 Web (`apps/web/src/pages/new-project/`)

1. **`NewProject.tsx`**
   - Move `Describe`'s `send` (start or redraft, plus the `plan_draft_exists` refetch) into a small hook in the same
     file, `useSendPlanSource(draft, onDone)`, so `Describe` and the new picker share it. The request bodies stay
     exactly as they are.
   - New state `picking` next to `bringing`. Render `<StarterPick draft={d} onDone={...} onBack={() =>
     setPicking(false)} />` when it is set. `onDone` clears `picking` and `redrafting`, the same as `BringIn`.
   - In `Describe`, **below** the `plan-tiles` grid (not inside it), add one secondary button `W_STARTER_TILE`,
     `data-testid="plan-pick-stack"`, `onClick={onPickStarter}`. Do not touch the grid, the tiles, their words or their
     test ids.
2. **New `StarterPick.tsx`** (same folder, same layout as `BringIn`'s Picker): heading `W_STARTER_TITLE`, lead
   `W_STARTER_LEAD`, then one `Button` per starter from `STARTERS` (`@aom/shared`), in catalogue order, showing `name`
   (semibold) and `tag` (small, muted), `data-testid={`plan-starter-${s.id}`}`, which sends `{ kind: 'starter',
   starterId: s.id }`. Add a Back button (`plan-starter-back`, `W_BACK`) and an `ErrorBox` for a refusal. The list
   comes only from `STARTERS`: no ids are written into the web app.
3. **`PlanView.tsx`**: the same component for every source. Only the source line under the heading changes:
   - sentence: unchanged (quoted text + Edit).
   - starter: `W_FROM_STARTER(builtWithOption(id)?.name ?? id)` + the same Edit button (`plan-redraft`, `onRedraft`).
   - repository: `B_FROM_REPO(plan.inspection?.repoName ?? '')` + the same Edit button.
   - starting_point (tile): unchanged (no line), to keep that path as it is.
   Edit leads to `Describe` in redraft mode as today. From there any of the three choices redrafts the same draft.
   Picking the same starter again, or reading the same repository again, keeps the source.
4. **Words.** These words are not drawn. Following the B4/B6 rule (ledger fcf7c081, 39070e2c), they go in the one words
   file and the owner is asked to confirm them in the handoff. In `words.ts`, section "not drawn":
   ```ts
   export const W_STARTER_TILE = 'Start from a stack';
   export const W_STARTER_TITLE = 'Which stack?';
   export const W_STARTER_LEAD =
     'Pick one from the catalogue. The plan is filled in from it, and you can change any part of it before anything starts.';
   export const W_FROM_STARTER = (name: string) => `Started from ${name}`;
   export const W_BACK = 'Back';
   ```
   In `bring-in-words.ts`: `export const B_FROM_REPO = (repo: string) => `Read from ${repo}`;`
5. Queries: no change (`useStartPlanDraft` and `useRedraftPlan` already take a `PlanSource`).

### 4.5 Data model

No migration. `project_plan_drafts.source` is JSONB and keeps the new kind as it is. The draft row, its states and its
version handling are unchanged.

## 5. Risks and traps

- **Do not change the 9-button `plan-tiles` grid** or any tile word or test id. The e2e and web tests assert them.
  The new button sits outside the grid.
- **Kind name.** The card says "starting point", but `starting_point` is taken by the np-01 tiles. Use `starter`. Do
  not widen or rename `starting_point`, and do not change `PlanRunSourceSchema`.
- **Zod v4 discriminated union + refine:** check in the shared test that an unknown `starterId` fails with the
  `PLAN_UNKNOWN_STARTER` message at path `['starterId']`, and in the server test that the 400 body's message contains it.
- **Secret check on a starter:** the only input is an id that must match the catalogue, so a secret-looking value is
  refused by the schema (400) before `assertNoSecret` runs. That is a refusal with nothing stored, which is what the
  criterion needs. The server test should assert both: the 400, and that there is no row. The sentence path keeps its
  422 `plan_secret`.
- **Repository secret check:** the source is a uuid. The address was already checked when the inspection was created
  (`repo-inspections.test.ts` covers tokens in the address). Do not add a second reader.
- **`toDto` and web parsing:** the DTO's `source` is parsed with `PlanSourceSchema` in the web app, so the new kind must
  be in the shared union (it is), and `PlanView` must handle every kind without crashing.
- **Group:** GWP-274 (the seat warning on the plan screen) follows in the same group and touches `PlanView`. Keep the
  `PlanView` change to the source line only.

## 6. Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Three choices visible and keyboard-reachable | 4.4.1: sentence box, `plan-tiles` (incl. "I already have code"), and the new `plan-pick-stack` button, all native controls |
| Starter → draft with that source, same PlanView, stack = catalogue entry | 4.1 `starter` kind + `planFromStarter` (Built with chosen = starter id, tools = its catalogue tools); 4.2 `directPlan`; 4.4.2 `StarterPick`; PlanView unchanged except the source line |
| Unknown or removed starter id → 4xx, readable, no draft | 3.3: schema refine → 400 `validation_error` with `PLAN_UNKNOWN_STARTER`; server re-check → 400 `unknown_starter`; thrown before INSERT |
| Repository → draft from inspection, same PlanView | exists (`planFromRepository`); now through `directPlan`; tests added (7) |
| Answer, edit, redraft, retry, discard, start behave the same; redraft and retry keep the source | edit, discard and start are source-agnostic (unchanged); redraft via the PlanView Edit (4.4.3) + `directPlan`; retry routed by source kind (4.2.2); a direct draft has no question (409, the same as a ready sentence draft) |
| Non-manager and secret refused on both | `assertManager` first in every command; `sourceTexts` covers every kind; schema refusal for a starter (5) |
| Sentence path unchanged | no change to the sentence or tile shapes, `PlanRunSourceSchema`, the runner, or the tile grid; the existing tests stay untouched |
| Typecheck + unit suites of shared, server, runner, web | section 7 |

## 7. Tests for the builder

- **Shared** (`packages/shared/test/project-plan.test.ts`, new `it` blocks only; keep the one at l.223 as it is):
  - `PlanSourceSchema` accepts `{kind:'starter', starterId:'nextjs'}` and `{kind:'repository', inspectionId:<uuid>}`.
  - It rejects `starterId: 'cobol'` (with the `PLAN_UNKNOWN_STARTER` message), `starterId: ''`, an extra field, a
    repository with a non-uuid id, and one with an empty id.
  - New `packages/shared/test/plan-from-starter.test.ts`: for **every** `STARTER_IDS` entry the plan passes
    `ProjectPlanSchema` and `builtWith.chosen === id`, `tools` equal `toolsForBuiltWith(id)`, `crew.preset ===
    'product'`, repository `new`, exactly two alternatives that are not the starter. A taken key gives the next free
    one. An unknown id gives `{ ok: false }`.
- **Server** (`apps/server/test/project-plan.test.ts`, new `describe` blocks; use the existing helpers):
  - starter: start → 201, `state: 'ready'`, `source` = the starter, plan Built with = the starter, **no
    `project.plan` command queued**. Unknown id → 400, the message contains the catalogue sentence, 0 draft rows.
    Redraft to the same starter (and from a sentence draft to a starter) keeps `source.kind === 'starter'`. Retry on a
    draft forced to `failed` (an SQL update in the test) rebuilds to `ready` with the source unchanged, and queues
    nothing. A member role → 403 on start and redraft. Edit, discard and start work the same as for a sentence draft
    (start creates exactly one project).
  - repository (seed a `repo_inspections` row in state `done` with a valid result for the user's computer): start
    gives `ready` with `plan.inspection` set and no command queued. An inspection of another user → 404. One not
    `done` → 409 `inspection_not_ready`. Redraft and retry (forced `failed`) keep the repository source. Member → 403.
  - `sendPlanRequest` guard: a draft whose source is direct never gets a `project.plan` command.
  - The existing sentence cases are not edited.
- **Runner:** none (no change).
- **Web:**
  - `new-project-plan.test.tsx` (new `it` blocks): the describe screen shows `plan-pick-stack` outside `plan-tiles`
    (the tile count is unchanged). Clicking it lists every catalogue starter by name. Picking Next.js sends exactly
    `{ source: { kind: 'starter', starterId: 'nextjs' } }` and the returned ready draft shows `plan-view` with "Started
    from Next.js web app". Back returns to the describe screen. A 400 shows the message. Edit on a starter plan opens
    the describe screen, and picking a starter again sends a redraft with the starter source.
  - `bring-in-existing-code.test.tsx` (new `it` blocks): with no draft, reading a local clone posts `{ source: { kind:
    'repository', inspectionId }, workstationId }` and shows `plan-view` with "Read from {repo}". With an open draft,
    the same flow posts to `/project-plan/redraft` with the repository source.
- **E2E** (the tester's work, new scenarios only; `project-plan.spec.ts` and `bring-in-existing-code.spec.ts` existing
  tests untouched, no `e2e-change` needed): (1) `/new` → `plan-pick-stack` → `plan-starter-nextjs` → `plan-view`, the
  Built with summary starts with "Next.js web app", then discard (0 rows) or Start (one project). (2) The repository
  scenario already exists (`bring-in-existing-code.spec.ts` "a Next.js clone gives the plan screen ...", and the start
  in "an unknown stack ..."). Add only: Edit on that plan → "I already have code" → the same clone → the plan again with
  the source kept. As ruled for D2/D3/D5/D6, the browser E2E is not a merge gate here. If it cannot run in the shift,
  say so in the handoff.

## 8. Files to change (summary)

| File | Change |
| --- | --- |
| `packages/shared/src/projects/plan.ts` | `starter` kind, `PLAN_UNKNOWN_STARTER`, `isDirectPlanSource` |
| `packages/shared/src/projects/plan-from-starter.ts` (new) + `projects/index.ts` | `planFromStarter` |
| `apps/server/src/commands/project-plan.ts` | `sourceTexts`, `directPlan`, start/redraft/retry routing, `sendPlanRequest` guard |
| `apps/web/src/pages/new-project/NewProject.tsx` | `useSendPlanSource`, `picking` state, `plan-pick-stack` button |
| `apps/web/src/pages/new-project/StarterPick.tsx` (new) | the starter list |
| `apps/web/src/pages/new-project/PlanView.tsx` | the source line for starter and repository + Edit |
| `apps/web/src/pages/new-project/words.ts`, `bring-in-words.ts` | new words (not drawn; owner to confirm) |
| tests as in section 7 | |

Size: roughly 150 product lines + 250 test lines over shared, server and web. The card is already marked large.
