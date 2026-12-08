# CI gate Desk item: environment label, structured block and link

## Question

Three defects were found by the two-repository CI gate end-to-end spec (`e2e/tests/ci-gate-two-repos.spec.ts`):

1. The Desk title and the "CI passes again (<env>)" fix-card comment use the environment name ("uat") instead of the
   label the owner set up ("UAT").
2. The Desk list drops the structured data of a `ci_blocked` item, so `CiBlockedBlock` never renders and the
   `#ci-core` reference is only text.
3. The spec has never been shown to fail against a server with a broken gate.

What is the smallest correct change, and what has to change in the spec so it passes without loosening it?

## Findings

### 1. `envLabelOf` reads a field that never exists

`apps/server/src/delivery/ci-gate.ts:497-505`:

```ts
export async function envLabelOf(db, projectId, env) {
  const r = await one(db, `SELECT COALESCE(approved_parsed, parsed) AS recipe FROM delivery_recipes WHERE project_id=$1`, [projectId]).catch(() => undefined);
  const envs = (r?.recipe as { environments?: Array<{ name: string; label?: string }> } | null)?.environments;
  return envs?.find((e) => e.name === env)?.label ?? null;
}
```

The recipe schema (`packages/shared/src/delivery/recipe.ts`) has no `label` on an environment, so this always returns
`null`. The guided setup does have one: `SetupEnvSchema` in `packages/shared/src/delivery/setup.ts:369-373` has
`label: z.string().min(1).max(60)` ("Test copy", "Live site"). It is stored in `delivery_recipes.setup` (jsonb,
migration `2282_guided_deploy_setup.sql`, nullable). Other server code already reads it raw in the same way
(`apps/server/src/delivery/connect.ts:369`: `SELECT setup FROM delivery_recipes WHERE project_id=$1`).

Callers, all with `?? env` already:

| Caller | Where | What uses the label |
|---|---|---|
| `refreshCiBlockNotice` (held branch) | ci-gate.ts:447 | `ciBlockedNotice` → title `"<KEY>: <Label> is blocked: CI fails in …"` and the first body line |
| `refreshCiBlockNotice` (pass branch) | ci-gate.ts:487-492 | `passText: "CI passes again (<Label>). …"`, posted on each linked fix card by `closeCiStreak` |
| `factsBase` | ci-manual.ts:228-235 | `holdFailureFacts`, `fixCardComments` → `ciFailureComment` / fix card text in `packages/shared/src/delivery/ci-manual.ts:213,227` |

None of them need a change: they all take `string | null` and fall back to `env`. The shared text builders only
interpolate `envLabel`, so they also need no change.

Note: the Desk title starts with the project key (`CIG: UAT is blocked: …`). The acceptance criteria and the spec use
`toContain`, so that is fine.

### 2. The Desk list's data gate leaves out `ci_blocked`

`apps/server/src/queries/desk.ts:313-322` (`toDeskDto`) puts in `data` only when the stored data has
`workstationId`, `key` or `askId`, or the subkind is in a fixed list. Even then it copies only named fields per subkind.
A `ci_blocked` item's stored data is `{ projectId, env, runId, repos }` (ci-gate.ts:428). It matches none of those
conditions, so `dto.data` is missing. `getDeskDto` (single item) goes through the same `toDeskDto`.

The web side is ready:
- `apps/web/src/pages/Desk.tsx:660-674`: when `data.repos` is an array it shows only the first paragraph of the body,
  then renders `<CiBlockedBlock data=…>`. When the item is open and `canAnswer`, it also renders
  `<CiBlockedActions data=…>`.
- `CiBlockedBlock` reads `data.repos[]` (`repoName, commit, state, link, jobs[name, status, summary, failingStep{name,
  command}, logTail[]]`). Its link is a router `<Link to={r.link} data-testid="desk-ci-link">`.
- `CiBlockedActions` reads **`data.projectId` and `data.env`** (and nothing else). `canAnswer` for `ci_blocked` is
  already computed server-side (desk.ts:213). So the actions were clearly meant to show too, and forwarding only `repos`
  (as the planning brief said) would leave Run CI now / fix card hidden. Forward `projectId`, `env` and `repos`.

Response parsing: the web `get()` (`apps/web/src/api/client.ts:78-83`) only `safeParse`s the response in dev builds,
to warn, and returns the raw JSON. GET `/api/desk` has no response schema on the server (`routes/desk.ts:58`). So extra
keys are not stripped anywhere. `env` is already in `DeskItemDtoSchema.data`. `projectId` and `repos` are not, so a dev
build logs a schema warning today. Add them to the schema as optional fields: that documents the payload and keeps dev
quiet. It is still "only the data field" (the constraint allows it).

### 3. The E2E spec needs more than removing the two `test.fail` lines

Reading the spec against the fixed behaviour, three changes are needed. The first was already recorded by planning; the
other two are new and would make the spec fail even with a correct product:

a. **Setup seed label.** `e2e/tests/ci-gate-two-repos.spec.ts:387-402` writes the setup with `label: name`, so after
   the fix the label is `"uat"` and the title is still `"CIG: uat is blocked: …"`. The known-failure test at l.630 then
   still fails. The seed must give `uat` the label `"UAT"` (e.g. `label: name === 'uat' ? 'UAT' : name`, or
   `name.toUpperCase()`). This is the real-world shape: the setup schema requires a label.

b. **Test 3, l.471** asserts `toContainText('/p/CIG/environments#ci-core')`. That text only exists today because the
   body is shown in full as plain text. After the fix the body is cut to its first paragraph, and the link renders as
   "Open the CI checks of core" with the path only in `href`. So test 3 would start failing. Replace that one line with
   the stronger assertion `expect(item.getByTestId('desk-ci-link')).toHaveAttribute('href', /\/p\/CIG\/environments#ci-core$/)`.
   This is not a loosening: it checks a real link instead of literal text. The other test-3 assertions (`core on <sha7>`
   is in the title; `Lint`, `Failing step: Biome`, `pnpm lint` and the log lines are in the block) still hold.
   Test 4's assertions also still hold (title, job name, `Failing step: Vitest`, `pnpm test`, log lines in the block;
   the old log is not in the block).

c. **The two `test.fail` cases** (l.475-491 and l.628-637): drop the `test.fail(...)` lines and the "known failure" /
   backlog wording in the titles and comments. The assertions stay as written (block `desk-ci-repo` contains the sha;
   `desk-ci-link` href ends in `#ci-core`; title contains `UAT is blocked: CI fails in core on <sha7>`).

Builders may not edit E2E specs, so all three go to the tester (an `e2e-change` record is filed for b and a, on top of
the one planning filed for c).

### 4. Broken-gate run (#31)

This is a runtime experiment, not a code change: skip the `waiting_ci` hold locally, run the spec, record what fails,
revert. It belongs to the Test stage (the tester runs the spec against a local server). Expected result, for the
report: test 1 fails first at `expect(res.runs[0]?.status).toBe('waiting_ci')` (the run is `queued`), and the later
tests fail on that state (no hold, no Desk item). Note from the ledger: earlier Test stages could not launch the
Playwright browser on this workstation. If that is still so, the tester should say so plainly; the broken-gate run's
API-only tests (1, 3's DB part, 4, 5) do not need a browser, but the spec as a whole does.

## Options

### Label source

| Option | Verdict |
|---|---|
| A. Read `delivery_recipes.setup.environments[]` matched on `name`, return `label` when it is a non-empty string | **Chosen.** No schema change; it is where the label lives; same raw-read style as `connect.ts`. |
| B. Keep the recipe as main source and fall back to setup | Rejected: the recipe has no label, so it is dead code (the card says so). |
| C. Add `label` to the recipe schema | Rejected: schema change, out of scope (constraint). |
| D. Parse the setup through `parseSetup` | Rejected: a full parse is heavy and fails on any unrelated invalid field. We only need one string, so a guarded raw read is safer. |

### Desk data

| Option | Verdict |
|---|---|
| A. Add `ci_blocked` to the gate and copy `projectId`, `env`, `repos` (repos re-shaped to the fields the block reads) | **Chosen.** Same pattern as the other subkinds (allow-list per subkind). |
| B. Forward `r.data` as is for `ci_blocked` | Rejected: it would also forward `repoId`, `ciRunId`, `runId` and anything added later; the file deliberately allow-lists. |
| C. Forward only `repos` | Rejected: `CiBlockedActions` needs `projectId` and `env`, so the actions would stay hidden. |

## Recommendation and design

### Files to change

1. `apps/server/src/delivery/ci-gate.ts`: replace `envLabelOf`:

   ```ts
   /** The display label of an environment from the guided setup (`delivery_recipes.setup`), or null (callers use the name). */
   export async function envLabelOf(db: Queryable, projectId: string, env: string): Promise<string | null> {
     const r = await one(db, 'SELECT setup FROM delivery_recipes WHERE project_id=$1', [projectId]).catch(() => undefined);
     const envs = (r?.setup as { environments?: unknown } | null | undefined)?.environments;
     if (!Array.isArray(envs)) return null;
     const e = envs.find((x) => !!x && typeof x === 'object' && (x as { name?: unknown }).name === env) as
       | { label?: unknown }
       | undefined;
     return typeof e?.label === 'string' && e.label.trim() ? e.label.trim() : null;
   }
   ```

   Keep the signature and the `null` contract. Callers stay unchanged.

2. `apps/server/src/queries/desk.ts` (`toDeskDto`): add `r.subkind === CI_BLOCKED_SUBKIND` to the gate at l.313-321,
   and a spread next to the other subkind spreads:

   ```ts
   // "<Env> is blocked: CI fails in …": the project and environment the actions read, and each failing repository
   ...(r.subkind === CI_BLOCKED_SUBKIND
     ? {
         ...(typeof r.data.projectId === 'string' ? { projectId: r.data.projectId } : {}),
         ...(typeof r.data.env === 'string' ? { env: r.data.env } : {}),
         repos: ciBlockedRepos(r.data.repos),
       }
     : {}),
   ```

   with a small helper in the same file that keeps only `repoName, commit, state, link` (strings) and
   `jobs[{ name, status, summary, failingStep: {name, command} | null, logTail: string[] }]`, capped (for example 20
   repos, 20 jobs, 20 log lines; the server already masks and clips when it writes). Do not touch any other branch of
   the gate. `CI_BLOCKED_SUBKIND` is already imported (desk.ts:28).

3. `packages/shared/src/api/desk.ts` (`DeskItemDtoSchema.data`): add optional `projectId: z.string().optional()` and
   `repos: z.array(<CiBlockedRepo object>).max(50).optional().catch(undefined)`. Keep the repo object loose enough
   that it does not reject (strings, `failingStep` nullable, `logTail` string array). `env` already exists. No other
   shape change.

4. No change expected in `ci-manual.ts` (server or shared), `CiBlockedBlock.tsx`, `CiBlockedActions.tsx` or
   `Desk.tsx`. If the block still does not render once data arrives, fix it in this card and say so in the handoff.

### Tests (apps/server/test, unit, against the test Postgres like the other ci-* tests)

New file, e.g. `apps/server/test/ci-blocked-desk.test.ts`. Model it on `ci-streak.test.ts` (deliveryWorld, approved CI
checks, `requestDeployRun` on env `local`, `applyCiRunResult` failing):

1. `envLabelOf`:
   - setup with `environments: [{ name: 'local', label: 'UAT', … }]` → `'UAT'`;
   - setup that lists another environment only, or this one with no or empty label → `null`;
   - `setup` NULL → `null`;
   - no `delivery_recipes` row (random project id) → `null`.
   Set the setup with `UPDATE delivery_recipes SET setup=$2::jsonb WHERE project_id=$1`, as the E2E spec does.
2. With the label `UAT` set: deploy, finish failing, then `GET /api/desk` as the owner (`d.w.t.req('GET', '/api/desk',
   { cookie: d.w.owner.cookie })`). The `ci_blocked` item has `title` containing
   `UAT is blocked: CI fails in <repo> on <sha7>`, and `data.repos[0]` has `repoName`, `commit`, `state`, `link`
   (`/p/<KEY>/environments#ci-<slug>`) and `jobs[0]` with `name`, `failingStep`, `logTail`. `data.projectId` and
   `data.env` are set; `ciRunId`/`repoId` are not forwarded.
3. Regression: one subkind that already had data keeps it (e.g. an item with `data.workstationId`), and one subkind
   without data still has no `data`. Seed both with a direct insert or the existing helpers in `helpers/`.
4. Fallback: with the setup label removed (or `setup` NULL), the refreshed title says `local is blocked: …` (no
   `null`, no empty label).
5. "CI passes again (UAT)": the pass path posts `passText` on linked fix cards only (`closeCiStreak`). Either extend
   `ci-manual.test.ts` (it creates a fix card, l.261) to set the label and assert the fix card's thread message is
   `CI passes again (UAT). This card can be closed when its own work is done.`, or link a card to the streak in the new
   file and assert the message. The Desk resolve note stays exactly `CI passes again` (existing tests).

Keep green: `ci-gate.test.ts`, `ci-hold.test.ts`, `ci-manual.test.ts`, `ci-streak.test.ts` (they have no setup, so
they still see the name: that is the fallback path), web `ci-gate-hold.test.tsx`, `ci-manual-actions.test.tsx`,
`desk.test.tsx`, and the shared desk schema tests if there are any.

### E2E (tester)

`e2e/tests/ci-gate-two-repos.spec.ts`: the three changes in Findings 3 (setup label `UAT` for `uat`; test 3 l.471
text → `desk-ci-link` href; drop both `test.fail` markers and the known-failure wording). Then run the broken-gate
experiment (Findings 4) and record it in the test report.

### Risks

- `setup` may hold an old or hand-edited shape. The guarded raw read never throws, and falls back to the name.
- A label containing markdown goes into a Desk title (plain text, rendered with `whitespace-pre-wrap`) and a card
  message. It is the owner's own setup text, at most 60 characters by schema, so no new exposure.
- `env` and `projectId` in `data` change nothing for other subkinds. The new spread runs only for `ci_blocked`.
- Test 3 changes in the spec: without change (b) the fix would make the spec fail on correct behaviour.

### Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| Setup label "UAT" → title "UAT is blocked: CI fails in <repo> on <sha7>" | `envLabelOf` (1); server test 2; E2E l.630 with seed (a) |
| "CI passes again (UAT)" | `envLabelOf` via `passText`; server test 5 |
| No label → name, no null/empty/crash | `envLabelOf` contract (trim, non-empty) + callers' `?? env`; tests 1 and 4 |
| GET /api/desk returns ci_blocked data, others unchanged | desk.ts spread (2); tests 2 and 3 |
| Server test for data + "UAT is blocked" | test 2 |
| Web renders CiBlockedBlock with a clickable link | existing Desk.tsx/CiBlockedBlock once data arrives; E2E l.478 and test 3 (b) |
| Spec has no test.fail and passes | E2E changes (a)–(c), tester |
| Broken-gate run recorded | Test stage, Findings 4 |
