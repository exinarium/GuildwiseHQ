# GWP-670: consultations search pages through the shared keyset helper

## Question

`apps/server/test/public-api-keyset.test.ts`, case "only public-api/keyset.ts reads or makes a list cursor or a page
limit", fails on development. Why, and how should `searchConsultations` page without its own cursor code, keeping the
same order, filters, cursor binding and error behaviour?

## Findings

1. **Cause.** The rule test bans `encodeCursor|decodeCursor|pageLimit|pageSorted|readCursor(x.query)` in every file
   under `apps/server/src` except `public-api/keyset.ts`. A grep with the same pattern over `apps/server/src` gives
   exactly two files: `public-api/keyset.ts` (allowed) and `consultations/read.ts` (the only offender). The consultations
   audit (commit 08d406f6f) added `searchConsultations`. It imports `decodeCursor` and `encodeCursor` from `@aom/shared`
   (lines 7-8), decodes the cursor itself (line 173) and encodes the next cursor itself (line 247).
2. **The cursor already has the keyset format.** `read.ts` makes `[opened_at microsecond text, id, filterHash(filters)]`.
   `keysetCursor(position, filters)` makes `encodeCursor([...position, filterHash(filters)])`, which is the same
   array. The position text comes from `to_char(c.opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.
   This is the same SQL as `keysetTime('c.opened_at')`, and its output matches the `TIME` regex in `keyset.ts`. So
   `keysetPage` with `shape: ['time', 'uuid']` reads every cursor that clients already hold, as long as the `filters`
   object passed in is the same as today's (same keys and values, including `orgId` and the upper-cased `cardRef`).
3. **Same error.** `read.ts`'s `invalidCursor()` and `keyset.ts`'s `invalid()` are both
   `HttpError(400, 'invalid_cursor', 'the cursor cannot be used with this request')`. `keysetPage` also checks that
   position 0 is a microsecond ISO time and position 1 is a uuid. The current code does not: a tampered cursor with the
   correct hash but a bad time or id reaches Postgres as a cast error (a 500). After the change it is a 400. This is
   stricter, never looser.
4. **The limit does not change.** `keysetPage` reads the limit through `pageLimit` (default 50, maximum 200). The
   consultations query is parsed by `ConsultationSearchQuerySchema`: `limit` is `z.coerce.number().int().min(1).max(100).default(25)`.
   It always reaches `searchConsultations` as an integer from 1 to 100, and `pageLimit` returns such a value unchanged.
   The `ConsultationSearchQuery` type makes `limit` a required number, so a direct call (the existing test passes
   `{ limit: 1 }`) cannot leave it out. The default 25 and the maximum 100 stay with the schema.
5. **Callers.** Only `routes/consultations.ts` (`GET /api/consultations`) and `test/consultation-audit.test.ts` call
   `searchConsultations`. `runner-gateway/consult-rpc.ts` uses `agentMayReadSql` and `redactParts`.
   `ceo/consultation-report.ts` uses `outcomeTextOf` and `touchedProjects`. `consultations/share.ts` does not import
   `read.ts`. None of these exports changes. The response shape `{ rows, next }` (`ConsultationSearchResponseSchema`,
   which the web app reads in `apps/web/src/api/queries/consultations.ts`) must stay. `keysetPage` returns
   `{ data, nextCursor }`, so the function maps the result back.
6. **No overlap.** GWP-644 (open, in test) changes `consultations/chain.ts` and adds `consultations/group-approval.ts`.
   It does not touch `read.ts` or `consultation-audit.test.ts`. GWP-669 (hr-m7) does not touch these files either.

## Options

| Option | Verdict |
|---|---|
| A. `keysetPage` with shape `['time','uuid']`, the SQL query inside the fetch callback | **Chosen.** This is how `ceo/key-chat.ts` and `read-desk.ts` page by `(time, id)`. Cursors stay compatible, and `keyset.ts` needs no change. |
| B. `keysetSorted` (in memory) | Rejected: it would load every visible consultation for each page. |
| C. Exception or allow-list entry in the rule test | Not allowed by the card. |
| D. Move the cursor helpers into a new consultations-specific module | It still breaks the rule (the regex matches any file), and it duplicates `keyset.ts`. |

## Design

### `apps/server/src/consultations/read.ts` (only product file that changes)

- Imports: remove `decodeCursor` and `encodeCursor` from the `@aom/shared` import. Replace
  `import { filterHash } from '../public-api/keyset.ts'` with `import { keysetPage, keysetTime } from '../public-api/keyset.ts'`.
- Delete `invalidCursor` (line 147). Its only use is the cursor check that goes away.
- In `searchConsultations`, the `filters` object stays exactly as it is, with the same keys and values. It is the
  cursor binding, and changing it would make clients' current cursors invalid.
- Hand the cursor, the limit and the row fetch to `keysetPage`. Build the WHERE inside the fetch callback, so the order
  of errors stays as it is today: the cursor is checked first (`invalid_cursor`), then the dates (`invalid_date`).

```ts
export async function searchConsultations(db, orgId, reader, q): Promise<{ rows: ConsultationSummaryDto[]; next: string | null }> {
  const filters = { orgId, projectId: q.projectId, cardRef: q.cardRef?.toUpperCase(), agentId: q.agentId,
                    q: q.q, outcome: q.outcome, kind: q.kind, from: q.from, to: q.to };
  const page = await keysetPage(
    { cursor: q.cursor, limit: q.limit },
    { filters, shape: ['time', 'uuid'], positionOf: (r: Row) => [r.pos as string, r.id as string] },
    async (after, take) => {
      const params: unknown[] = [orgId, readerId(reader)];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      const where = ['c.org_id = $1::uuid', mayReadSql(reader, 'c', '$2')];
      // ... the projectId / cardRef / agentId / q / outcome / kind / from / to clauses, unchanged ...
      if (after) where.push(`(c.opened_at, c.id) < (${p(after[0])}::timestamptz, ${p(after[1])}::uuid)`);
      return rows(db,
        `SELECT ${SUMMARY_COLS('c')}, ${keysetTime('c.opened_at')} AS pos
           FROM consultations c
          WHERE ${where.join(' AND ')}
          ORDER BY c.opened_at DESC, c.id DESC
          LIMIT ${p(take)}`,
        params);
    },
  );
  return { rows: page.data.map(toSummary), next: page.nextCursor };
}
```

Notes for the builder:
- `take` is already `limit + 1`. Do not add 1 again, and do not slice the rows: `keysetPage` cuts the page and decides
  whether there is a next cursor.
- `toSummary` runs after paging, on `page.data`. `positionOf` needs the raw row's `pos` and `id`.
- Keep `date()`, the plain-date rule for `to`, `hasWord`/`likeOf` and the doc comment ("visibility rule in the same
  WHERE as the filters and the page") as they are.
- `pos` stays in the SELECT; `toSummary` ignores it.
- Do not touch `public-api/keyset.ts`, `public-api-keyset.test.ts` or `packages/shared/src/public-api/cursor.ts`.
- The response type and the route stay the same.

### Data model / API

No change: the same SQL, the same order `opened_at DESC, id DESC`, the same response `{ rows, next }`, and the same
cursor bytes for the same position and filters. The 25/100 limits stay in `ConsultationSearchQuerySchema`.

## Tests

Extend `apps/server/test/consultation-audit.test.ts` next to "pages with a cursor bound to its filters". That test
stays and must keep passing.

1. **Walk every page (new).** Create 7 consultations with the `answered(...)` helper. Put a word that no other test
   uses in each question (for example `pagewalkmarker`) and filter on it with `q`, so other rows in the shared org do
   not affect the result. Give three of them the same `opened_at` with
   `UPDATE consultations SET opened_at = <one value> WHERE id = ANY($1)`. This proves that rows with the same time are
   ordered by id, with none skipped or repeated. Walk with `limit: 2` (4 pages) through `searchConsultations` and the
   admin user, following `next` until it is `null`. Assert:
   - the walk returns 7 ids with no duplicates (`new Set(ids).size === 7`), and they are exactly the 7 created;
   - the order equals `SELECT id FROM consultations WHERE id = ANY($1) ORDER BY opened_at DESC, id DESC` (same order
     as before);
   - the last page has `next === null`, and every earlier page has exactly 2 rows.
2. **Rejected cursors (extend).** Every case gets a 400 with `code: 'invalid_cursor'`, through the route or by
   `rejects.toMatchObject` on the function:
   - a cursor reused with other filters (the existing `kind=group` case, plus one with a different `q`);
   - a garbage cursor (`cursor=bogus`);
   - a tampered cursor: decode the real cursor in the test, change the id to `not-a-uuid`, and encode it again. The test
     may call `decodeCursor`/`encodeCursor` from `@aom/shared`, because the rule only scans `apps/server/src`.
3. **Rule test.** `public-api-keyset.test.ts` is not edited. After the change it passes, because `read.ts` no longer
   contains a banned name.

Run: `pnpm --filter @aom/server exec vitest run test/public-api-keyset.test.ts test/consultation-audit.test.ts
test/consultations-routing-chain.test.ts test/consultation-order-ledger.test.ts test/consultations-core.test.ts`. The
consultation tests need the test database the server suite uses. The rule test does not.

## Risks

- **Changed filters would make current cursors invalid.** Keep the `filters` object exactly as it is.
- **Double `+1` or a slice left in place** would lose or repeat a row at a page boundary. The walk test catches it.
- **Error precedence**: build the WHERE inside the fetch callback. Otherwise a request with both a bad cursor and a bad
  date would answer `invalid_date` instead of `invalid_cursor`. This is minor, but no change is the goal.
- A tampered cursor that was a 500 becomes a 400. This is intended.

## Acceptance criteria → design

| Criterion | Where |
|---|---|
| `read.ts` pages through `keysetPage`; no `encodeCursor`/`decodeCursor`/own limit | Design of `read.ts`: imports removed, `keysetPage` with `pageLimit` inside, no `limit + 1` or slice |
| Same order and filters; invalid or foreign-filter cursor rejected | Same WHERE and ORDER BY, same `filters` hash; test 1 (order) and test 2 (rejections) |
| Rule test unchanged and passes | Finding 1: `read.ts` is the only offender; test 3 |
| Walk over more than one page, each consultation exactly once | Test 1 (7 rows, limit 2, same-time rows) |
| Callers keep working; consultation tests pass | Finding 5: only the route calls it, and the response shape stays; existing tests run |
| Core CI "Server tests" has no failure from the rule test | Follows from the above; confirm on the CI run after the merge |
