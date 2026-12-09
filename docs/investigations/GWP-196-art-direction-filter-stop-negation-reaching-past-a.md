# Art-direction filter: stop a negation reaching past a connector into a new noun phrase

## Question

`negated()` in `packages/shared/src/blog/art-direction.ts` decides whether a flagged term (text, logo or person) is
covered by a negator such as "no" or "without". Today a negation reaches through a connector ("and", "or", ...) when the
earlier list item is a plain word. So these briefs pass the filter, although each one asks for people:

- `no clutter and a woman at a desk`
- `without shadows and two men`

How should the walk change so that these are flagged, while every brief that is accepted today for a good reason
(a real negated list) stays accepted?

## Findings

### How the walk works today

`negated(tokens, start, end)` walks backwards from the term, at most `NEGATION_WINDOW` (3) plain words:

| token kind | effect |
| --- | --- |
| barrier (`.`, `but`, `however`, ...) | not negated |
| negator (`no`, `without`, `avoid`, `never`, `not`, `zero`, `nor`) | negated |
| `,` | not negated if a plain word was seen since the term or the last comma; otherwise leaves the own phrase |
| connector (`or`, `and`, `nor`, `any`, `either`, `neither`) | leaves the own phrase, keeps walking |
| filter word (a word of any term, articles and fillers excluded) | not negated if the own phrase had a plain word; otherwise keeps walking |
| anything else (plain word, including `a`, `an`, `the`, numbers) | counts one step; marks `plainInOwnPhrase` while still in the own phrase |

Trace for `no clutter and a woman at a desk` (term `woman` at index 4):

1. `a`: plain, `plainInOwnPhrase = true`, step 1
2. `and`: connector, `ownPhrase = false`
3. `clutter`: plain, step 2 (it is not a filter word, so the `plainInOwnPhrase` check never fires)
4. `no`: negator, so the term counts as **negated** (the bug)

`without shadows and two men` fails the same way through `two`. The existing guard ("No text and a woman" asks for the
woman) only works because `text` is a filter word: the guard sits in the filter-word branch, so it cannot fire when the
earlier item is a plain word like `clutter` or `shadows`.

### Callers

- `artDirectionIssues()` and `checkArtDirection()` (same file) call `negated()` for every matched term.
- `checkEditedBrief()` (`apps/server/src/commands/cover-picker.ts:220`) calls `artDirectionIssues()` and turns the first
  issue into a `400 brief_not_allowed`. `saveManualCoverBrief` and `requestCoverRegeneration` use it.
- `submitPost` (`commands/blog.ts`) and `submitVideoPost` (`commands/video-posts.ts`) use `checkArtDirection()`.

So both entry points share one code path. A fix inside `negated()` reaches all of them with no caller change, and the
editor check and `checkArtDirection` always give the same verdict (acceptance criterion 5).

No ADR covers this filter. The rule is documented only in the comment above `negated()`. The ledger has no decision on
it (7b1e6d02 and c133df11 are about release briefs).

## Options

**A. Stop at the first connector when the own phrase starts with an article or a number (recommended).**
When the walk reaches a connector while it is still in the term's own phrase, and the token right after the connector
is an article or a number (and that token is not the term itself), return `false`. This is exactly the rule in the
requirement. It is small and local, and it only changes the outcome where the walk would otherwise reach the negator
through plain words alone.

**B. Treat articles and numbers as barriers anywhere in the walk.** This is too wide. `without a person` would flag
(the `a` sits between the negator and the term), which breaks acceptance criterion 4.

**C. Move the `plainInOwnPhrase` guard so it fires on any word after the connector.** That would flag
`no shadows and people`: the walk reaches `shadows` (a plain word) with an empty own phrase, and stopping there would
reject a real negated list. It also widens the change beyond the requirement and needs the manager's say.

**D. Restrict the new stop to the person category.** The requirement and the Card Brief say the stop applies at the
walk level, for every category, and the rule's purpose (a fresh noun phrase is a positive request) holds for text and
logos as well. A category switch would add a parameter to `negated()` for no gain. Not recommended. The planner raised
this, and the Card Brief settles it: all categories.

## Recommendation and design

Option A, inside `negated()` plus two small helpers in the same file. No change to callers, schemas, events or data.

### Code (for the builder)

```ts
const ARTICLES = new Set(['a', 'an', 'the']);
const NUMBER_WORDS = new Set([
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
  'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety',
  'hundred', 'hundreds', 'thousand', 'thousands', 'dozen', 'dozens',
]);
/** An article or a number opens a new noun phrase: "and a woman", "and two men", "and 3 people". */
const opensNewPhrase = (t: string | undefined): boolean =>
  t !== undefined && (ARTICLES.has(t) || NUMBER_WORDS.has(t) || /^\d+$/.test(t));
```

In the connector branch of `negated()`:

```ts
if (CONNECTORS.has(t)) {
  // The term's own phrase starts fresh after the connector ("no clutter and a woman", "without shadows and two
  // men"): a new, positive noun phrase that the earlier negation does not reach.
  if (ownPhrase && i + 1 < start && opensNewPhrase(tokens[i + 1])) return false;
  ownPhrase = false;
  continue;
}
```

Notes for the builder:

- Only check when `ownPhrase` is still true: the first connector reached is the boundary of the term's own phrase.
  Connectors further back sit between earlier list items and must not trigger the stop.
- `i + 1 < start` keeps an empty own phrase (`no logos and people`, `without any people`) on the old path. The
  connector check runs after the negator check, so `nor` (a negator and a connector) still returns `true` first.
- Tokens are already lower case `[a-z0-9]` words after `normalizeForFilter`, so `/^\d+$/` covers digits.
- Leave `NEGATION_WINDOW`, `BARRIERS`, `NEGATORS`, `CONNECTORS`, `FILLER` and `FILTER_WORDS` untouched.
- Extend the comment above `negated()` with a third bullet: past a connector, never into a phrase that starts with an
  article or a number ("no clutter and a woman", "without shadows and two men").

### Checked behaviour (prototype run on a throwaway copy of the filter, old vs new)

Changes (old verdict accepted, new verdict flagged), all intended:

| brief | new verdict |
| --- | --- |
| no clutter and a woman at a desk | person |
| without shadows and two men | person |
| no clutter and the people | person |
| no shadows and 3 people | person |
| no clutter and one person | person |
| no clutter and either a man | person |
| avoid clutter and the faces of | person |
| no clutter and a logo | logo (all categories, see Risks) |
| no shadows and two text labels | text (all categories, see Risks) |

Unchanged, still accepted: `no people`, `without a person`, `without any people`, `Never any people`,
`no text, logos or people`, `no text, logos, or people`, `no human figures or faces`, `no logos and people`,
`no shadows and people`, `no clutter or faces`, `no man or woman`, `no text nor a woman`, `no people and the sea`, and
every accepted case in the current test file.

Unchanged, still flagged: every "still fails" case in the current test file, including `No text and a woman at a desk`
and `no logos and two people shaking hands`.

The shared art-direction test file passes on the base commit (84/84).

### Tests to add (`packages/shared/test/art-direction.test.ts`)

1. In `still fails when a negation is followed by a request` (or a new `it.each`):
   - `no clutter and a woman at a desk` contains `person`
   - `without shadows and two men` contains `person`
   - optionally `no shadows and 3 people` (digits) and `no clutter and the people`
2. In `allows a negated mention`: add `no people`, `without a person`, `no logos and people`, `no shadows and people`,
   `without any people`.
3. A `checkArtDirection` case: for both new briefs `brief` is `null` and `issues[0]` mentions `person`, so the verdict
   of both entry points is pinned.
4. Do not edit existing cases.

For acceptance criterion 5 at the server level, the best option is a small DB-free unit test that imports
`checkEditedBrief` from `apps/server/src/commands/cover-picker.ts` and expects a `brief_not_allowed` throw for both new
briefs (the function is pure). The module only imports SQL helpers and opens no pool at import time; if the import
still needs the DB environment, skip that file. The existing `refuses the brief %j` table in
`apps/server/test/cover-picker.test.ts` is DB-backed (createTestApp). Adding the two briefs there is optional, and the
testers would run it.

## Acceptance criteria mapping

| criterion | design |
| --- | --- |
| `no clutter and a woman at a desk` is flagged | new connector stop: own phrase starts with `a` |
| `without shadows and two men` is flagged | new connector stop: own phrase starts with `two` (number word) |
| existing cases still pass unchanged | the stop only fires where the old walk reached a negator through plain words alone; the prototype confirmed every current case keeps its verdict |
| direct negations stay accepted (`no people`, `without a person`) | the negator is reached before any connector; the new branch is never hit |
| `checkEditedBrief` and `checkArtDirection` agree | both go through `artDirectionIssues` and then `negated()`; tests in item 3 and the server unit test pin it |

## Risks

- **Wider than people.** The stop applies to all categories, so `no clutter and a logo` and
  `no shadows and two text labels` are now rejected. This is the requirement's reading, confirmed in the Card Brief, and
  it is the correct outcome (each one asks for a logo or text). The builder should say so in the handoff.
- **Briefs that were accepted before and are now rejected.** Only of the form "negator, plain words, connector,
  article or number, term". A stored brief is not re-checked, so existing posts are unaffected. Only new submissions
  and editor edits see the new verdict.
- **Guildwise-Cloud** consumes `@aom/shared` through its core submodule and picks this up on its next bump. No Cloud
  change.

## Verification for the builder

- `pnpm --filter @aom/shared exec vitest run test/art-direction.test.ts`, then the whole shared suite.
- Server unit tests that touch the filter without a DB (the new direct `checkEditedBrief` test, if added).
- Left for the testers (DB-backed): `apps/server/test/cover-picker.test.ts`, `blog-manual.test.ts`,
  `blog-art-direction.test.ts`, `video-youtube.test.ts` (submitPost, submitVideoPost and the editor brief paths).
