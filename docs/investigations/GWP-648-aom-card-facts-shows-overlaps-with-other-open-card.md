# GWP-648: `aom card facts` shows overlaps with other open cards; builder and architect prompts ask to agree the order

Part of GWP-645. Builds the "seeing the overlap" half of GWP-615 design 4.7
(`docs/investigations/GWP-615-gwp-590-2-4-agents-ask-each-other-routing-to-the-m.md`, sections 2.4 and 4.7).
Target branch: development.

## 1. The question

1. Where do a card's changed files come from, cheaply enough for every `aom card facts` call?
2. How does `cardFactsRpc` compute `overlaps: [{ref, title, paths[]}]` (open, not landed, same project, max 5 cards and
   10 paths, stable order)?
3. Where do the shared type, the runner display and the builder and architect prompt lines go?

## 2. Findings

### 2.1 The source of a card's changed files: `card_diffs.paths` (already recorded)

- At every build handoff (`ReviewRequested` with `requireBuildEvidence`) the runner sends `changedPaths`
  (`computeCardDiff(worktree, baseBranch)`, the card branch against its base; capped at `CHANGED_PATHS_MAX = 5000`).
- `apps/server/src/commands/shifts.ts` `storeCardDiff` (called at line ~486) upserts one row per card into
  `card_diffs(card_id PK, sha, base, body, bytes, truncated, files, paths jsonb, created_at)` (migration
  `2140_code_v6.sql`). A rework handoff overwrites the row, so `paths` is the card's latest build.
- It is already the file-to-card source of the GWP-615 routing: `consultations/routing.ts` `subjectCards` uses
  `EXISTS (SELECT 1 FROM card_diffs d WHERE d.card_id = c.id AND d.paths ? $3)`. The tester brief
  (`brief.ts` ~907) and `post-merge-bugs.ts` read it too.

**Decision (recorded on the card): overlaps are computed from `card_diffs.paths`.** No git call, no new table, no
migration. One indexed lookup of this card's row plus one query over the project's open cards that have a row.

Consequences to state plainly:
- A card appears in overlaps only once it has handed off a build at least once (it has a `card_diffs` row), and its
  paths are as of its last build handoff.
- A card with no build yet (most cards in design, or a first build that has not handed off) has no paths of its own, so
  its overlaps are `[]`. The architect line therefore matters mainly for rework designs, an investigate-after-test stage,
  and `aom card facts <OTHER-REF>` checks. This is the "computed when this card has a diff" rule of GWP-615 4.7.
- Alternatives rejected: (a) a git diff of every open card per call (the card's constraint forbids it; the server has no
  clones); (b) parsing the free-text `fields.affectedAreas` (not paths, unreliable); (c) a new recorded list written at
  design time (new protocol and a new place agents must fill; out of scope, can be a follow-up).

### 2.2 "Open" and "not landed"

- `apps/server/src/dispatcher/dependencies.ts` `landedSql(alias)` is the canonical rule:
  `status IN ('done','cancelled') OR merged_into_working_at IS NOT NULL`. Use `NOT ${landedSql('c')}`. That covers
  closed (done), cancelled and merged/landed (also a merge-finalized card that is not done yet).
- Also exclude `status = 'draft'` (same as the planning brief's open-card list in `brief.ts` ~920). A draft never has a
  build, so this changes nothing in practice; it keeps "open" consistent.

### 2.3 Cards that share a worktree

A bug child can work in its parent's worktree (`cards.worktree_card_id`, used in `cardFactsRpc` as `wcard`). Their
branch is the same branch, so their diffs overlap by construction and "agreeing an order" between them is meaningless.
Exclude every card whose worktree is the target card's worktree: `c.id <> $wcard AND COALESCE(c.worktree_card_id, c.id) <> $wcard`.
For the target's own paths use its own `card_diffs` row, falling back to the `wcard`'s row when it has none (the child
builds on the parent's branch).

This is the only exclusion beyond the card's list; it does not affect the acceptance criteria (two independent cards).

### 2.4 Cards in the same group

A group is worked in order by one builder, so an overlap with a group sibling is already ordered. The card does not ask
to hide them and the facts shape has no group field, so **they stay listed** (AC1 read literally); the builder prompt line
tells the builder to skip cards of its own group (its brief lists them).

### 2.5 Shared type, runner, docs

- There is no shared card-facts type today: `cardFactsRpc` returns an untyped object, and the runner prints
  `JSON.stringify(r, null, 2)` (`apps/runner/src/aom/aom-cli.ts` ~2262). So the new field reaches `aom card facts`
  output without runner code; the runner change is the help text (~3906), the comment (~2261) and a test.
- Prompt text: the builder and architect role instructions live in `packages/shared/src/roles/builtin.ts`
  (`BUILDER_INSTRUCTIONS`, `ARCHITECT_INSTRUCTIONS`). A change there needs a role version bump
  (`builtin-version-snapshot.test.ts` refuses a changed definition under the same version; agents only follow a newer
  version, `rebaseAgentsToCurrentRoles` at boot). The general "Other commands" list in
  `packages/shared/src/prompt/instructions.ts` line 105 describes `aom card facts` for all roles.
- No prompt tells a card shift about `aom consult ask` yet. The precise subject for "the other card" is
  `--about-card <REF>` (`consult-rpc.ts`: with `--propose-order` the order card is `subjectCardRow ?? routing.subjectCardId`;
  `--about-file` picks the newest diff that has the file, which can be a third card when several share it). So the
  prompt uses `--about-card`, never `--agent` (GWP-647 restricts `--agent` with `--propose-order`).

## 3. Design

### 3.1 Shared type: `packages/shared/src/cards/card-facts.ts` (new), exported from `cards/index.ts`

```ts
/** `aom card facts`: another open card of the project whose last build changes some of the same files (GWP-615 4.7). */
export interface CardFactsOverlap {
  ref: string;
  title: string;
  /** The shared files, sorted, at most CARD_FACTS_OVERLAP_PATHS_MAX. */
  paths: string[];
}
/** At most this many overlapping cards are listed (most shared files first, then card number). */
export const CARD_FACTS_OVERLAP_CARDS_MAX = 5;
/** At most this many shared files per overlapping card. */
export const CARD_FACTS_OVERLAP_PATHS_MAX = 10;
```

Optionally a `CardFacts` interface for the whole object can be added, but only if it describes every existing field
exactly (the constraint: existing fields do not change shape). The minimum the card needs is the overlap type and the
two limits; `cardFactsRpc` uses them.

### 3.2 Server: `apps/server/src/commands/card-facts.ts`

Add a function in the same file (or `commands/card-overlaps.ts` if the builder prefers; keep it next to its only caller):

```ts
/**
 * Open cards of the project, not landed, whose last build (`card_diffs.paths`) changes some of the same files as this
 * card's (GWP-615 4.7). Cards sharing this card's worktree are left out. Most shared files first, then card number;
 * at most CARD_FACTS_OVERLAP_CARDS_MAX cards and CARD_FACTS_OVERLAP_PATHS_MAX paths each. [] when this card has no build.
 */
export async function cardOverlaps(db: Queryable, card: Row, wcard: Row): Promise<CardFactsOverlap[]> {
  const list = await rows(
    db,
    `WITH mine AS (
       SELECT COALESCE((SELECT paths FROM card_diffs WHERE card_id = $2),
                       (SELECT paths FROM card_diffs WHERE card_id = $3)) AS paths
     )
     SELECT ref, title, shared FROM (
       SELECT c.ref, c.title, c.number,
              ARRAY(SELECT p FROM jsonb_array_elements_text(d.paths) p
                     WHERE (SELECT paths FROM mine) ? p ORDER BY p) AS shared
         FROM cards c JOIN card_diffs d ON d.card_id = c.id
        WHERE c.project_id = $1 AND c.id <> $2 AND c.id <> $3
          AND COALESCE(c.worktree_card_id, c.id) <> $3
          AND c.status <> 'draft' AND NOT ${landedSql('c')}
          AND jsonb_typeof((SELECT paths FROM mine)) = 'array'
          AND jsonb_typeof(d.paths) = 'array'
          AND d.paths ?| ARRAY(SELECT jsonb_array_elements_text((SELECT paths FROM mine)))
     ) o
     WHERE cardinality(shared) > 0
     ORDER BY cardinality(shared) DESC, number ASC
     LIMIT ${CARD_FACTS_OVERLAP_CARDS_MAX}`,
    [card.project_id, card.id, wcard.id],
  );
  return list.map((r) => ({
    ref: r.ref as string,
    title: String(r.title ?? ''),
    paths: (r.shared as string[]).slice(0, CARD_FACTS_OVERLAP_PATHS_MAX),
  }));
}
```

Notes for the builder:
- `card.number` is per project, so `number ASC` is the stable tie-break (a string sort of refs puts `X-10` before
  `X-9`). The card's "then ref" example is met in spirit: same project, so number order is ref order by number.
- `jsonb_typeof` guards a `NULL` or non-array `paths` (old rows): no row, no error. The `ARRAY(SELECT ...)` of a NULL is
  empty and `?|` of an empty array is false, but the guard keeps it explicit.
- Postgres cannot use an output alias inside an `ORDER BY` expression, hence the subquery.
- Cost: one primary-key lookup for `mine`, then the project's cards (`cards_project` index on `project_id, stage`) joined
  to `card_diffs` by primary key. No migration and no new index: `card_diffs` has one row per card.
- Same `Queryable` / `rows` helpers as the rest of the file; `landedSql` is already exported from
  `dispatcher/dependencies.ts` (import it next to `dependencyStates`).

In `cardFactsRpc`, after `budget` and before the return:

```ts
const overlaps = await cardOverlaps(ctx.pool, card, wcard);
...
      budget: { ... },
      overlaps,
```

Always present (`[]` when none), appended last; no existing field changes. It is computed for the target card, so
`aom card facts <REF>` shows that card's overlaps (all within the shift's project, which `targetCard` already enforces).

### 3.3 Runner: `apps/runner/src/aom/aom-cli.ts`

- No code change to the output (the JSON is printed as is).
- Help line (~3906): `card facts [<REF>]  what the server knows: environment, whether each dependency has merged,
  branch, stage, blockers, open cards that change the same files (overlaps) (look here before you ask)`.
- The comment at ~2261: add "overlaps".

### 3.4 Prompts (additive, short)

`packages/shared/src/roles/builtin.ts`:

Builder (`BUILDER_INSTRUCTIONS`, step 2, after "run `aom card facts` instead of asking."), add:

> When `aom card facts` lists overlaps (another open card changes the same files), agree the order with that card's
> agent before you build on the shared files: `aom consult ask --about-card <REF> --propose-order <FIRST> <THEN>
> --question "<why this order>"`. A card of your own group is already ordered: skip it.

Architect (`ARCHITECT_INSTRUCTIONS`, step 6, after the "Order between cards is yours to record" sentence), add:

> When `aom card facts` lists overlaps (another open card changes the same files), agree the order with that card's
> agent (`aom consult ask --about-card <REF> --propose-order <FIRST> <THEN> --question "<why>"`) before the build
> works on the shared files.

Bump the versions: builder 13 → 14, architect 8 → 9 (or +1 from whatever is current on development when you build:
a group sibling may have bumped one first). Then regenerate the snapshot:
`UPDATE_BUILTIN_SNAPSHOT=1 npx vitest run test/builtin-version-snapshot.test.ts` in `packages/shared`, and update the
version expectations in `packages/shared/test/wp3-architect.test.ts` (architect `version: 8` line ~49, builder
`toBe(13)` line ~125). Grep `packages/shared/test` and `apps/server/test` for other pinned builder/architect versions.

`packages/shared/src/prompt/instructions.ts` line 105 (all roles' command list), additive:

> `aom card facts [<REF>]`: environment status, whether dependencies have merged, branch, stage, blockers and open
> cards that change the same files (overlaps). The server answers these: look before you ask.

and update the two expected texts in `packages/shared/test/prompt.test.ts` (~262, ~337).

### 3.5 Docs

- `docs/RUNNER.md` ~1500 (command table) and ~1512: mention overlaps and that they come from each card's last build
  (`card_diffs.paths`), so a card without a build has none.

## 4. Tests (map to the acceptance criteria)

New server test `apps/server/test/card-facts-overlaps.test.ts`, set up like `work-ref-branch.test.ts`
(`createWorld({ listen: false })`, `w.card(...)`, call `cardFactsRpc(ctx, { card_id, workstation_id: null }, {})`).
Seed paths directly, as `post-merge-bugs.test.ts` ~126 does:
`INSERT INTO card_diffs (card_id, sha, body, bytes, paths, created_at) VALUES ($1,'abc','',0,$2::jsonb,now())`.
Set status / `merged_into_working_at` / `project_id` / `worktree_card_id` with direct `UPDATE cards` where needed.

| AC | Test |
| --- | --- |
| AC1 two open, not-landed cards sharing a file list each other with the path | A `['src/a.ts','src/b.ts']`, B `['src/b.ts','src/c.ts']` → A's facts `overlaps: [{ref:B, title, paths:['src/b.ts']}]`, B's facts list A. Also `cardFactsRpc(..., { ref: B.ref })` from A's shift gives B's overlaps. |
| AC2 closed / cancelled / landed / other-project never listed | Cards with the same file: `status='done'`, `status='cancelled'`, open with `merged_into_working_at` set, a card of a second project (`w` helper or insert a project) → none listed; a draft → not listed; a card sharing the target's worktree (`worktree_card_id`) → not listed. A card never lists itself. |
| AC3 at most 5 cards and 10 paths, same on repeated calls | 7 overlapping cards with different shared counts (some ties) and one sharing 15 paths → exactly 5 cards, ordered by shared count desc then number asc; the 15-path card has 10 sorted paths; two calls return deep-equal results. |
| AC4 no overlap → `[]` | Card with paths that nobody shares → `overlaps: []`; card with no `card_diffs` row → `[]`; card with `paths` NULL → `[]`. |
| AC5 prompts contain the instruction | `packages/shared/test/wp3-architect.test.ts` (or a new small test): builder and architect instructions contain `--propose-order` and `aom card facts` overlap wording; snapshot test passes with the bumped versions. |
| Runner display | `apps/runner/test/aom-cli-question.test.ts`: the fake `card.facts` reply (line ~40) returns `overlaps: [{ ref: 'TOY-1', title: 'x', paths: ['src/a.ts'] }]`; assert the printed JSON contains it. |

Regression: the existing `question-flow.test.ts` `card.depend and card.facts` and `work-ref-branch.test.ts` use
`toMatchObject` / picked fields, so the extra field does not break them; run both.

Suites left for testers: none new (server tests need the test database, as the existing card-facts tests do).

## 5. Risks

- **Stale paths.** Paths are as of the other card's last build handoff. Acceptable: the consultation itself is where the
  agents compare the current change; the facts only say "talk".
- **No overlap before a first build.** Stated in RUNNER.md and the report; not a defect of this card.
- **Role version conflict in the group.** GWP-647 / GWP-649 may touch prompts too. Bump from the version current on
  development at build time and regenerate the snapshot once.
- **Old runners.** An old runner prints the extra field as well (plain JSON). `aom consult ask --about-card ...
  --propose-order` needs a GWP-615 runner; older runners reject the flag with their usage text, which is harmless.

## 6. Files

| File | Change |
| --- | --- |
| `packages/shared/src/cards/card-facts.ts` (new), `cards/index.ts` | `CardFactsOverlap`, the two limits |
| `apps/server/src/commands/card-facts.ts` | `cardOverlaps`, `overlaps` in the facts |
| `packages/shared/src/roles/builtin.ts` | builder and architect lines, version bumps |
| `packages/shared/test/fixtures/builtin-definitions.snapshot.json` | regenerated |
| `packages/shared/src/prompt/instructions.ts`, `packages/shared/test/prompt.test.ts` | card facts line |
| `packages/shared/test/wp3-architect.test.ts` | versions, overlap instruction asserted |
| `apps/runner/src/aom/aom-cli.ts`, `apps/runner/test/aom-cli-question.test.ts` | help text, display test |
| `apps/server/test/card-facts-overlaps.test.ts` (new) | AC1-AC4 |
| `docs/RUNNER.md` | overlaps in `aom card facts` |

About 150-200 changed lines; small risk.
