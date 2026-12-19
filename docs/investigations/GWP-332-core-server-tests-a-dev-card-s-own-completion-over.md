# A dev card's own completion override looks ignored in business-completion.test.ts

## Question

`apps/server/test/business-completion.test.ts`, case "a dev card keeps its own override", fails on
development `26b946bfe`: it expects `{ action: 'pr', source: 'card' }` and gets `{ action: 'merge', source: 'project' }`.
Did a server change break the rule that a card's override wins over the project default? If it did, what change was
it and how do we fix it?

## Findings

### 1. The server still lets the override win for ordinary projects

`effectiveCompletion` (`apps/server/src/commands/completion.ts:13-30`) checks in this order:

1. Business card type: `{ action: null, source: 'card' }`.
2. **The project has a repository kept on a computer** (`project_repos.local_workstation_id IS NOT NULL`, not removed):
   `{ action: 'merge', source: 'project' }`.
3. The card's own `completion_action` (except the retired `push_branch`): `{ action, source: 'card' }`.
4. The project's `default_completion`: `{ action, source: 'project' }`.

Step 2 was added on 2026-12-16 by commit `93e734bd7` ("Keep code on a computer: contract, migration, server commands
and move state"). Commit `5a6fb433a` (2026-12-17) only reformatted it. In a project with no local repository, step 2
finds no row and step 3 returns the card's override exactly as before. **Production precedence did not regress.**

### 2. Step 2 is a deliberate product rule and is tested

- Design GWP-246 (`docs/investigations/GWP-246-2-0-a10-keep-code-on-this-computer.md`, §4.4, line 161):
  "`effectiveCompletion` returns `merge` for a card whose project has a local repository, **whatever the card or
  project default says**." A repository kept on a computer has no git host, so a pull request cannot exist.
  `defaultCompletion: 'pr'` and a per-card `pr` on such a project are refused with 409 `local_repo`.
- `apps/server/test/local-repo.test.ts:75-80` (a Postgres integration test) asserts that a card with
  `completion_action: 'pr'` in a local project gets `merge`.

If the override won over step 2, local projects would queue `repo.open_pr` for a repository that has no host. That
breaks A10 and fails `local-repo.test.ts`.

### 3. The real cause: the unit test's mock database is out of date

The test builds its database like this:

```ts
const db = (projectDefault: string | null) => ({
  query: async () => ({ rows: [{ default_completion: projectDefault }], rowCount: 1 }),
});
```

It returns the same row for **every** query. The test was written on 2026-10-31 (`2634be775`), when
`effectiveCompletion` ran only one query (`SELECT default_completion FROM projects`). Since `93e734bd7` there is a second
query, `SELECT 1 FROM project_repos ... local_workstation_id IS NOT NULL`. The mock answers it with a row too, so
`one()` returns a truthy row and every dev card in the test looks like it is in a local project. That gives
`merge/project`.

- "a dev card follows the project default" still passes by chance: the local branch also returns `merge/project`.
- "a dev card keeps its own override" fails: the local branch fires before the override check.

`93e734bd7` changed `completion.ts` without updating this unit test. The failure went unseen because server tests had
not passed in CI since then.

**Cause to record on the card:** the change was commit `93e734bd7` (keep code on a computer, 2026-12-16). It added a
`project_repos` lookup to `effectiveCompletion` ahead of the card override. That lookup is intentional (local projects
always merge). But `business-completion.test.ts` uses a mock database that answers every query with a row, so the
mock now pretends every project keeps its code on a computer. Production precedence for host-backed projects is
unchanged.

### 4. Runner consumer

The runner never resolves completion itself. It gets the action the server resolved: `completionAction` in the brief
(`runner-gateway/brief.ts:351`) and the finalize action (`commands/finalize.ts:593/679/774/898`, where
`card.finalize_action ?? effectiveCompletionAction(...)`). For a host-backed project with a card override of `pr`,
those paths carry `pr`, and `apps/runner/src/git/completion.ts` takes its PR branch. Nothing changes there.

## Options

| | A. Make the unit-test mock answer per query (recommended) | B. Let the override win before the local-repo check | C. Server reads the column value instead of row presence |
|---|---|---|---|
| What | The mock db answers by SQL: `project_repos` gives no rows unless the case says the project is local, and `projects` gives `{ default_completion }`. Add a case for a local project. | Move the card-override check above step 2. | `SELECT local_workstation_id ...` and test `row?.local_workstation_id != null`. |
| Product effect | None. | Breaks A10: local projects could get `pr` with no host. `local-repo.test.ts` fails. | None. |
| Test effect | The fixture matches the code. The test gets stricter (it now also covers the local rule). | Fixes one test and breaks another. | Passes only because the mock row happens to lack the column. The stale mock stays and hides the next query added. |
| Verdict | Correct. | Wrong. | A workaround that passes by accident. |

The card asks to "fix the server". That request assumes a server regression that does not exist. Option A meets
every acceptance criterion:

- The failing case passes with `pr/card`.
- Cards without an override still get the project default.
- The cause is named.
- No test is removed, skipped or loosened. The mock gets *more* precise, and one assertion is added.

## Recommendation / design

Option A. Change **only** `apps/server/test/business-completion.test.ts`. No product code changes.

### Mock

Replace the one-row-for-everything mock with one that looks at the SQL:

```ts
const db = (projectDefault: string | null, opts: { localRepo?: boolean } = {}) => ({
  query: async (sql: string) => {
    if (/FROM project_repos/i.test(sql)) {
      return opts.localRepo ? { rows: [{ '?column?': 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (/FROM projects/i.test(sql)) return { rows: [{ default_completion: projectDefault }], rowCount: 1 };
    throw new Error(`unexpected query: ${sql}`);
  },
});
```

(Check the signature `one()` in `apps/server/src/db/sql.ts` calls on `Queryable`: `query(text, params)` returning
`{ rows }`. Match it.) Throwing on an unknown query stops this from happening again: the next new lookup fails loudly
instead of reading a fake row.

### Cases

- Keep the three existing cases word for word, with the same expectations. They now run with `localRepo: false`.
- Add: "a dev card in a project whose code is kept on a computer always merges, even with its own `pr` override".
  Use `db('pr', { localRepo: true })` with `completion_action: 'pr'` and expect `{ action: 'merge', source: 'project' }`.
  This puts the A10 rule into the fast unit suite as well as the integration suite.
- Optionally add: a card carrying the retired `push_branch` follows the project default (`db('merge')` →
  `merge/project`). It is cheap and covers line 26.

### Do not change

- `apps/server/src/commands/completion.ts`. The order (business, local repo, card override, project default) is the
  intended precedence.
- `apps/server/test/local-repo.test.ts`.

### Commit

One commit on the card branch, for example: "Server tests: the completion unit test's mock answers per query, so a
card override is no longer read as a local repository".

## Acceptance criteria mapping

| Criterion | How |
|---|---|
| The failing case passes, with the override `pr/card` used | With the per-query mock, `project_repos` has no row, so step 3 returns `pr/card`. |
| Cards without an override still get the project default | The existing "follows the project default" case is unchanged. It now passes through step 4 instead of the local branch by accident. |
| The card names the cause | §3 above: commit `93e734bd7` added the local-repo lookup, and the stale mock answers it with a row. |
| No test removed, skipped or loosened; its own commit | Nothing is removed and all expectations stay as they are. The mock becomes stricter (it throws on unknown SQL), and one local-repo case is added. |

## Risks

- The owner might really want the override to beat a local repository. GWP-246 and `local-repo.test.ts` say no, and
  a `pr` with no host cannot land. If they decide otherwise, that is a product change for a new card, not this fix.
- Testing: the server vitest config's global setup connects to Postgres even for pure unit files, so run it where the
  test database is available (`pnpm --dir apps/server exec vitest run test/business-completion.test.ts test/local-repo.test.ts`).
  Leave the full "Server tests (Postgres 18)" job to CI on PR #36.
