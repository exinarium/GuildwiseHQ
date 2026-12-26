# Webhook 202 answer: no project repository names when the repository name does not match

Date: 2026-12-22. Area: `apps/server` (incoming webhooks, `create_card` action). Builds on the GWP-347 design
(`docs/investigations/GWP-347-webhook-cards-map-repository-and-structured-fields.md`, section 3.1).

## Question

An incoming webhook call (`POST /api/hooks/:id[/:secret]`) whose `repo` mapping names a repository the project does not
have still answers 202. Today that public answer lists every active repository of the project. How do we keep the names
out of the 202 answer while the run record (seen only by project members) keeps the candidate list and the fact that the
name did not match, and while the matched case answers exactly as before?

## Findings

### Where the names come from

| Step | File | What it does |
| --- | --- | --- |
| Route | `apps/server/src/routes/hooks.ts` (handler) | Calls `receiveHook`, sets `reply.code(r.status)`, returns `r.body`. Sets no header of its own. |
| 202 body | `apps/server/src/commands/hooks.ts` `receiveHook` (around line 141) | `{ ok: true, runId, status, summary: outcome.summary, cardIds? }`. |
| Run record | `apps/server/src/commands/schedule-actions.ts` `runRecordedEvent` (around line 721) | `ScheduleRunRecorded.summary = o.summary`, projected into `schedule_runs.summary`. |
| Text | `schedule-actions.ts` `executeAction`, `create_card` branch (around lines 412-449) | `toBa` gets `; the repository name matches none of the project's repositories (it has: <names>)` when `card.repo === 'unmatched'`, then the BA clause (`next.text`). `summary = "Created <ref>[ as a draft] from a webhook call" + toBa`. |
| Names | `apps/server/src/commands/card-repo.ts` `matchRepoByName` | Returns the names of all active repositories (`project_repos`, `removed_at IS NULL`). |

So the run record and the public answer share **one string** (`RunOutcome.summary`). That is the whole leak.

### Other places checked

- `outcome.summary` reaches an outside caller only in `hooks.ts` line 147. The "Run now" answer
  (`schedules.ts` around line 1072) and the run list (`listRuns`, around line 1254) are member routes. Nothing else needs to change.
- The other texts appended to a webhook card summary (`sendWebhookDraftToBa`, `queueCompletion` in
  `commands/ba-intake.ts`) use fixed text and field labels (`missingText`). They never hold repository names. They stay as they are
  (card brief, trap 3).
- The 422 path (`run_failed`) returns the error message. In the `create_card` hook path nothing throws with repository names:
  `matchRepoByName` never throws, and `resolveRepo` (which does list names) is not on this path.
- Headers: the route adds none. Fastify and the rate-limit plugin add only generic headers (`content-type`, `content-length`,
  `x-ratelimit-*`, `date`, `connection`). None of them is derived from the summary.
- A one-repository project with an unknown name (`(e)` in `hook-cards-routing.test.ts`) keeps its only repository, and its summary
  still says `(it has: toy)`. The fix must cover this case too.

### The "unmatched name" in the run record (acceptance criterion 2)

AC 2 says the run record "still holds the unmatched name and the project's repository list, visible to project members **as
before**". Today the run record does **not** hold the name the caller sent, and that is deliberate.
- GWP-347 §3.1: "Never echo the payload's name. The run must not carry payload text."
- The header comment of `commands/hooks.ts`: "the payload text is not stored in it".
- Test `(c)` asserts `JSON.stringify(run)` does not contain `secret-internal-name`.
- Test "keeps the payload text out of the run" in `hooks.test.ts` makes the same promise for the other fields.

The card's **Requirements** section asks for "the list of candidate repositories, and the fact that the name did not match"
in the run record. Today's run text already holds both: "the repository name matches none of the project's repositories
(it has: api, toy)".

**Decision (architect): keep the run record exactly as it is.** AC 2 is read as "the run record still records that the
name did not match, and the candidate list, as before". The caller's name itself stays out of the run record. Test `(c)`'s
`not.toContain('secret-internal-name')` assertion is **kept, not changed**. Reasons:
1. "As before" and the Requirements section both describe today's run text, which already meets them.
2. Storing the name would reverse a recorded security decision (no outside text in the run history; GWP-347 and the
   `hooks.ts` contract). That is not this card's goal. This card removes private data from a public answer. It does not add
   outside data to a private record.
3. It keeps "no data is dropped from the run record" true: the run record does not change at all.

If the owner does want the caller's name in the run history, that is a separate decision and a small follow-up: store it
as a structured, length-limited and charset-limited value (not in the free-text summary) and change test `(c)` on purpose
then. This card does not do it. The planner's note that test `(c)` "must change" is withdrawn by this design.

## Options

| Option | How | Verdict |
| --- | --- | --- |
| A. A second, public text on the run outcome | `RunOutcome.publicSummary?: string`. `executeAction` builds it next to `summary` for webhook cards. `receiveHook` returns `outcome.publicSummary ?? outcome.summary`. | **Chosen.** One small, explicit change at the source. The run record stays the same, and the matched case stays the same byte for byte. Other actions are untouched (the field is absent, so they fall back to `summary`). |
| B. Strip the clause in `receiveHook` | A regex removes `(it has: ...)` from `outcome.summary`. | Rejected. It is fragile: it couples to the wording, and a later change to the text leaks again. Repository names can hold `)` or `,`. |
| C. Drop the list from the summary, move it to `result` | Add `unmatchedRepo: { candidates }` to `ScheduleRunResult`. | Rejected. It changes the shared schema and the web run history for no gain, and the run text would lose what members see today. |
| D. Drop `summary` from the 202 answer | | Rejected. It changes the matched-case answer, which breaks the constraint. |

## Design (option A)

### 1. `apps/server/src/commands/schedule-actions.ts`

`RunOutcome` (around line 254) gets one optional field:

```ts
  summary: string;
  /** The text an outside caller may see (the incoming webhook's 202 answer). Absent: `summary` holds nothing private. */
  publicSummary?: string;
```

In the `create_card` branch, build the public text alongside `toBa`:

```ts
    let toBa = '';
    let toCaller = '';
    ...
      if (card.repo === 'unmatched') {
        toBa += `; the repository name matches none of the project's repositories (it has: ${card.repoNames.join(', ') || 'none'})`;
        // The caller learns only that the name did not match: the project's repository names stay in the run record.
        toCaller += "; the repository name matches none of the project's repositories";
      }
      if (asDraft) {
        ...
        toBa += `; ${next.text}`;
        toCaller += `; ${next.text}`;
      }
    ...
    const head = `Created ${card.ref}${asDraft ? ' as a draft' : ''}${mail ? ' from an e-mail' : hook ? ' from a webhook call' : ''}`;
    return {
      ...base,
      events,
      status: 'ok',
      summary: `${head}${toBa}`.slice(0, 2000),
      ...(hook ? { publicSummary: `${head}${toCaller}`.slice(0, 2000) } : {}),
      ...
```

- Matched (or no repository name): `toCaller === toBa`, so `publicSummary === summary`. The 202 answer does not change.
- Unmatched: the public text has the general "matches none" clause and the BA clause, without `(it has: ...)`.
- `summary` (the run record) is built exactly as today.
- The `Skipped: ...` early returns (dedupe, rate limit) list no repositories. Leave them as they are: they have no
  `publicSummary`, so the fallback returns `summary` as today.

Keep the wording of the shared clause in one place if you like (a local `const NO_REPO_MATCH = "the repository name matches none of the project's repositories"`). Test `(e)` looks for `matches none` and test `(c)` for `matches none of the project`, so both texts must keep that wording.

### 2. `apps/server/src/commands/hooks.ts`

```ts
      summary: outcome.publicSummary ?? outcome.summary,
```

Add one sentence to the header comment: the 202 answer carries the public text of the run. The project's repository names
and other project data stay in the run record.

### 3. No other code changes

No change to `routes/hooks.ts`, `card-repo.ts`, `ba-intake.ts`, `packages/shared` (`RunOutcome` is server-internal; the
202 body is not a shared type) or the web app. No migration and no event change: `runRecordedEvent` keeps using `o.summary`.

### 4. Docs

- `docs/design/workflow-builder.md`, the "Built:" paragraph under Q5 (around line 247): add one sentence. When the name
  matches none, the answer to the caller says only that. The run history lists the project's repositories.
- `docs/investigations/GWP-347-...md` §3.1 line 127 is a historical design. Leave it.

## Tests

### `apps/server/test/hook-cards-routing.test.ts`

- **(c) unknown name, two repositories:** keep every existing assertion, **including**
  `expect(JSON.stringify(run)).not.toContain('secret-internal-name')`. Add:
  - `res.json()` has the keys `ok, runId, status, summary, cardIds`, and `body.summary` contains `matches none of the project`.
  - For **every** active project repository name (query `SELECT name FROM project_repos WHERE project_id=$1 AND removed_at IS NULL`,
    which gives `api` and `toy` here): `JSON.stringify(res.json())` and `JSON.stringify(res.headers)` do not contain the name, and `res.body` (the raw
    text) does not contain it either.
  - Also assert that the run summary contains **each** name (today it checks only `api`). This covers AC 2: no data dropped.
  - **Trap:** the test project's key is `TOY`, so card refs look like `TOY-5`. Check the names **case-sensitively** (`toy` vs
    `TOY-5`). A case-insensitive check would fail on the ref, not on a leak. Do not lowercase the body.
- **(e) one repository, unknown name:** capture the response of `call(odd, COMPLETE('nope'))`. Assert 202, and that the body
  and headers do not contain `toyName`. Keep the run summary check (`matches none`) and add that it contains `toyName`.
- **(a) matched name:** add that `res.json()` has exactly the keys `ok, runId, status, summary, cardIds` and that
  `summary` equals the run record's `schedule_runs.summary` for that run. This pins "the same 202 answer as today", because in
  the matched case the public and the private text are the same.

### `apps/server/test/hooks.test.ts`

No new case is needed (its schedules have no `repo` mapping). Its existing cases cover the fallback for actions without
`publicSummary`: `expect(res.json().summary).toBe('Asked the CEO')` and the 202 shape of a plain webhook card. Run the file
to show they still pass.

### Run

`apps/server` unit suite (these files need the test Postgres the server suite uses; run them as the other server tests are
run), plus `pnpm -C apps/server typecheck` (or the repository's typecheck script) and lint. No E2E specs change.

## Acceptance criteria mapping

| AC | Design | Test |
| --- | --- | --- |
| 1. Unmatched: 202 body and headers hold no project repository name | `publicSummary` without `(it has: ...)`, returned by `receiveHook`. The route sets no headers. | `(c)` and `(e)`: every active repository name is absent from the body (JSON and raw) and the headers, case-sensitive |
| 2. Run record still holds the unmatched fact and the repository list, visible to members as before | `summary` and `runRecordedEvent` unchanged. The caller's own name stays out, as GWP-347 decided (see "Decision" above). | `(c)`: the run summary contains `matches none of the project` and every repository name, and still not the caller's name. `(e)`: the run summary contains `toyName` |
| 3. Matched: same 202 and mapping | `publicSummary === summary` when `toCaller === toBa`. Mapping code untouched. | `(a)`: status 202, `repo_id` matched (existing), exact body keys, body `summary` equal to the run summary |
| 4. Tests assert the names are absent | | `(c)` and `(e)` additions |

## Risks

- **Wording drift**: if someone later edits only one of the two "matches none" texts, the tests that look for `matches none` in
  the body and in the run still catch a missing clause. A shared constant avoids the drift.
- **Future actions** that put private data in `summary` and run from a webhook leak again unless they set `publicSummary`.
  The doc comment on the field says so. Today only `create_card` does it.
- **Size**: about 20 product lines and 30 test lines. Small; not flagged large.

## Not in scope

- Storing the caller's unmatched name in the run history (see "Decision"). It is a possible follow-up only if the owner asks.
- The other GWP-483 items (redactUrl, Caddyfile filter, PR review disclosure) are GWP-514, GWP-515 and GWP-517.
