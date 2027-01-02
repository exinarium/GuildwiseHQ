# GWP-890: browser tests that count other tests' data

## Question

In two full browser runs (659f7b870 on 29 December, e8c1d1b8c on 30 December) the same three tests fail. Each one passes when it runs alone:

- `e2e/tests/ceo-chat.spec.ts:65`
- `e2e/tests/test-loop.spec.ts:205`
- `e2e/tests/hygiene.spec.ts:383-388`

When hygiene fails, 146 later tests are skipped because their projects depend on it.

All three tests count rows in the one shared database and pick up rows that earlier specs left behind. This report covers:

1. How to scope each check to the spec's own data without making it weaker.
2. The other unscoped reads of `desk_items`, `hygiene_findings` and chats under `e2e/tests` and `e2e/support`.
3. Which of those reads to change.

The change touches spec files only (`e2e/tests/*.spec.ts`). It needs no product code, no schema change, no new helper in `e2e/support/db.ts` and no change to the Playwright project graph.

## How the suite runs (why order matters)

`e2e/playwright.config.ts` uses `workers: 1` and `fullyParallel: false`, and every project has `dependencies`. Playwright runs the projects in dependency waves:

- Every project that depends only on `auth` runs first. That includes `ada-api-messages`, `involvement-routing`, `operator-loop`, `public-api-runs`, `regression-scope`, `devops-cancel`, `hr` and `org-designer`.
- The deep chains run later: `auth → pairing → core-loop → desk → desk-mark-read → chat → ceo-chat`, `chat → devops → sharing → test-loop`, and `... → intake → phases → reporter → hygiene → interests → ...`.

So by the time ceo-chat, test-loop and hygiene run, the shallow specs have already written their rows. Each spec signs in as its own user, created by `inviteAndAccept`, and that user gets its own organization (`--org "<name>'s organization"`). The exception is ceo-chat, which uses `ADMIN`. So `org_id`, `project_id` and `workstation_id` are reliable ways to tell one spec's data from another's.

Every spec file runs in `mode: 'serial'`. One failing test skips the rest of its file, so lines after a failure never ran in a full run and can hide failures of the same kind. Below they are marked **latent**.

## Findings and design

### T1: ceo-chat.spec.ts, line 65

**Cause.** `CeoChat.tsx:83` passes every chat with `agentRole === 'ceo'` to `CeoChatHistory`. The list includes chats that an API key opened with the CEO (`keyAdaThreadVisible` shows them to the Owner) and archived chats. `ada-api-messages.spec.ts:121` posts "Banner check from the key" as the `e2e-ada` key, which leaves one such chat for the admin. The page then shows two `ceo-chat-row`s.

Archive all (`archiveAllChats`, `apps/server/src/commands/chats.ts:292`) also archives key chats, so the third test (lines 117-125: `open: [ceoThreadId]`) stays correct after the fix. It never ran in a full run because of the serial skip, so the run after the fix must confirm it.

**Options.**

| Option | Strict? | Notes |
|---|---|---|
| A. Count rows whose text is not "Banner check from the key" | Weak | Depends on the text of another spec. Breaks for any other key chat. |
| B. Count before and after the click (same count expected) | Medium | "Before" can be read while the list is still loading (0 rows). This click is idempotent by design, so +1 is the wrong expectation. |
| **C. Expected rows = key chats from `/api/chats` + exactly one owner chat** | Strict | The count comes from the same source the page renders. It still fails if New chat adds a row or loses the standing chat. |

**Recommendation: C.** Next to `ceoChats` add:

```ts
// every CEO chat the page lists: the owner's (archived included) and chats an API key opened with the CEO
const allCeoChats = async () =>
  (await (await api.get('/api/chats')).json()).chats.filter((c: any) => c.agentRole === 'ceo') as any[];
```

In test 2, replace line 65:

```ts
const keyChats = (await allCeoChats()).filter((c) => c.apiKey !== undefined).length; // read before the click
...
await page.getByTestId('ceo-chat-new').click();
await expect(page).toHaveURL(urlBefore);
// key chats (ada-api-messages leaves one) are listed too; besides them there is exactly one owner chat
await expect(page.getByTestId('ceo-chat-row')).toHaveCount(keyChats + 1);
await expect(page.getByTestId('ceo-chat-row').filter({ hasText: 'Current chat' })).toHaveCount(1);
...
expect(await ceoChats()).toHaveLength(1); // exactly one owner CEO chat, archived included (what line 65 proved alone)
expect((await ceoChats()).filter((c) => !c.archived)).toHaveLength(1); // existing line 69
```

The old line 65 counted every owner CEO row, archived ones included. The new `toHaveLength(1)` on the unfiltered `ceoChats()` keeps that exact proof for the owner's chats. The row count keeps the UI proof. If New chat opened a second owner chat, the count would be `keyChats + 2` and the test fails. If the standing chat went missing, the "Current chat" check fails.

**Negative check.** Change the expectation to `keyChats + 2`, or to `toHaveLength(2)` on `ceoChats()`. The test must fail.

### T2: test-loop.spec.ts, `deskItems` (line 99) and its callers

**Cause.** `deskItems(subkind)` reads `desk_items WHERE subkind=$1` across the whole database. Every subkind it reads is created with the card's project:

- `tester_bottleneck`: `dispatcher/bottleneck.ts:375`
- `bug_reported`: `commands/testing.ts:305`
- `test_environment`: `testing.ts:443`
- `large_merge`: `finalize.ts`, `projectId: card.project_id`

The spec creates its own project `TST` (`projectId`, line 151) under its own user `TESTER`. No other spec uses that user or the workstation name `Test Box`.

**Design.** Scope the helper by project. Every caller keeps its signature.

```ts
const deskItems = (subkind: string) =>
  q<...>(
    `SELECT id, status, title, pinned, blocking, kind, card_id FROM desk_items
      WHERE subkind=$1 AND project_id=$2 ORDER BY created_at`,
    [subkind, projectId],
  );
```

`projectId` is a module-level `let` set by the setup test, so it is set before any caller runs. This covers lines 205, 210, 218, 244, 274, 353, 404, 600, 702 and 720. Each absolute check stays the same and now applies to project TST only: `toHaveLength(0)`, `toHaveLength(1)`, `r[0]?.status`, and the `approvalsBefore` delta.

**Latent failures in the same file.** These lines are hidden today by the serial skip after line 205 and must be scoped in the same change, or the full run still fails:

| Line | Today | Why it fails in a full run | Change |
|---|---|---|---|
| 356 | `cards WHERE status IN ('blocked','waiting')` = `[]` | Earlier specs leave blocked or waiting cards | `WHERE project_id=$1 AND status IN (...)`, `[projectId]` |
| 638 | `events WHERE type='RegressionRequested'` length 1 | `public-api-runs.spec.ts` (runs earlier) requests regression runs | `AND payload->>'projectId'=$2` (the payload has `projectId`, `commands/regression.ts:99`) |
| 643, 672 | `cards WHERE origin='regression'` before/after | The clock advance in this test can fire schedules that other specs left behind | `AND project_id=$1` on both queries |

Optional: `card(ref)` (line 74) reads `cards WHERE ref=$1`. Only this spec uses the key `TST`, so this can stay as it is.

**Negative check.** At line 214, expect `toHaveLength(2)`. At line 205, expect `toHaveLength(1)`. Both must fail.

### T3: hygiene.spec.ts, lines 309 and 386 (and other reads in the file)

**Cause.** `hygiene_findings` rows are written by `projections/hygiene.ts`:

- Repository findings (`HygieneRepoReported`) carry `project_id` and `subject = repoId`.
- Worktree findings (`WorktreeSweepReported`, kind `dirty_worktree`) have **`project_id = NULL`** (`hygiene.ts:152`). They are tied only to `workstation_id`.

Line 386 counts every open finding in the database and sees another project's `conflict`. Line 309 counts every open `dirty_worktree` finding.

**Which scope (the planner's open question).**

| Scope | Lines 309 and 386 | Notes |
|---|---|---|
| `project_id = projectId` | Line 309 never matches (worktree findings have no project). On line 386 a leftover `dirty_worktree` from AC4 would be hidden, so the check gets weaker. | Not usable for line 309. Weaker for line 386. |
| `subject = repoId` | Line 309 never matches. On line 386 only the repo finding counts. | Too narrow. |
| **`workstation_id = workstationId`** | Line 309 finds the HYG-2 worktree finding. Line 386 counts every open finding of this spec's own runner (repository and worktree), exactly as the isolated run did. | **Recommended.** |

`workstationId` (line 137) is this spec's own runner. `/api/workstations` returns only the caller's workstations (`w.user_id = $1`, `routes/workstations.ts:56`), and only this spec uses the `HYGIENER` user and the name `Hygiene Box`. Another project's `conflict` finding sits on another workstation and drops out of the count. The check "exactly one open finding, `branch_missing`" keeps its full meaning on this machine: no worktree finding was left open and no other problem appeared.

**Design.**

```ts
// line 309
`SELECT subject FROM hygiene_findings WHERE kind='dirty_worktree' AND status='open' AND workstation_id=$1`, [workstationId]
// line 386
`SELECT kind FROM hygiene_findings WHERE status='open' AND workstation_id=$1`, [workstationId]
```

Lines 274 and 285 already filter by `project_id` and stay as they are.

**Other reads in this file (same kind, not yet seen failing).** Scope them in the same change. Every query in the file should be scoped, and each one can break the same way:

| Line | Today | Change |
|---|---|---|
| 54-57 `requests()` | `devops_requests WHERE hygiene IS NOT NULL` | `AND workstation_id=$1`, `[workstationId]`. Without it, another runner's hygiene request that is still queued and arrives during `runHygiene` makes `r.slice(before).every(done/failed)` wait until timeout, and `requestsNow.at(-1)` (line 246) can read another runner's request. |
| 217 | `events WHERE type='ProjectRepoWorkingBranchSet' ORDER BY seq DESC LIMIT 1` | `AND payload->>'repoId'=$1`, `[repoId]` (the projector reads `p.repoId`) |
| 378 | `... payload->>'workingBranch'='release/2026'` count 0 | add `AND payload->>'repoId'=$1` |
| 367, 391 | `phases WHERE name='Autosave'` | add `AND project_id=$1`, `[projectId]`. Today nothing else is named 'Autosave' (phases.spec uses 'Phase 1: autosave'), but the filter costs nothing. |

AC1-AC6 are skipped when `IN_AGENT_SESSION` is set (`LOCAL_APPROVAL_REASON`), so the proving run must have it unset.

**Negative check.** At line 387, expect `r.length === 2`. The wait must time out.

### R4: sweep of `desk_items`, `hygiene_findings` and chats in `e2e/tests` and `e2e/support`

I grepped every `desk_items`, `hygiene_findings`, `threads` and `/api/chats` / `chat-row` use. Reads filtered by `id`, `card_id`, `org_id`, `project_id`, `subject_key` with a repo id, `data->>'devopsRequestId'`, `data->>'instanceId'`, `data->>'webhookId'` or a seeded title tag are already narrow and stay as they are. That covers mobile, journey-waits, desk-*, owner-word, consultation-chain, devops-cancel, ci-gate-two-repos, involvement, toolbox, operator-*, outbox, requirement-gap, bootstrap, ada-devops-follow, desk-chat, project-convert, involvement-routing, test-env-limit-wait, phases, housekeeping, desk-first-time-notice, consultations, merge-check-queue, public-api-journey, plain-words-ceo-name, build-ahead-rebuild, release-docs-prep, org-webhooks, dependency-decision and `support/consult-chain.ts`. `e2e/support/db.ts` holds no such query and needs no change.

The reads below have no scope. Change each one as listed:

| File:line | Today | Scope to use | Why it is safe |
|---|---|---|---|
| devops.spec.ts:321, 333 | `desk_items WHERE subkind='devops'` | `AND org_id=(SELECT org_id FROM projects WHERE id=$1)`, `[projectId]` (the same pattern as line 476) | DevOps items are org-scoped only (`desk-port.ts:26`: never project- or card-scoped). The spec user `DEVOPS` has its own organization. |
| devops.spec.ts:493, 504 | `desk_items WHERE subkind='vault_conflict'` | the same org filter | `vaults.ts:732` sets `orgId` |
| interests.spec.ts:382, 388 | `count(*) desk_items WHERE kind='rating'` (before/after) | `AND project_id=$1`, `[projectId]` (line 186) | Rating items carry `projectId` (`interest-runs.ts:440`, `feeds.ts:226`) |
| org-designer.spec.ts:397 | `desk_items WHERE title LIKE '%Bad flow%'` = 0 | `AND org_id=$1`, `[orgId]` | `orgId` is set at line 153 |
| budgets.spec.ts:159, 200, 230 | `subkind='budget_*' AND title LIKE 'BUD %'` | replace the title filter with, or add, `AND project_id=$1`, `[projectId]` | Budget items carry `projectId` (`commands/budgets.ts:279, 328`) |
| hr.spec.ts:335 | `desk_items WHERE subkind='standing_order'`, waits for length 1 | `AND org_id=$1`, `[orgId]` | The item has `project_id: null` (asserted at line 341). `orgId` is set at line 78. |
| intake.spec.ts:240 | newest `subkind='unmapped_ticket'` | `AND org_id=(SELECT org_id FROM projects WHERE id=$1)`, `[projects.INT!.id]` | The spec user `INTAKER` has its own organization |
| intake.spec.ts:457 (chats) | newest `threads kind='chat' AND title LIKE '%Ben%'` | the same org filter | `threads.org_id` is NOT NULL |
| chat.spec.ts:58 (chats) | newest `threads WHERE kind='chat'` | `AND created_by=(SELECT id FROM users WHERE email=$1)`, `[MEMBER.email]` | The spec signs in as `MEMBER` (`storagePath('member')`). Without the filter, a chat thread created at the same moment by background work elsewhere would be read. |

Left unchanged, with the reason. Name these in the hand-off:

- `ranking.spec.ts:387`: `ranking:migrate` is a migration across every organization, and the check is a before/after delta of a global count. Scoping it would stop proving that the global migration did nothing.
- `polish.spec.ts:218`: `/api/chats` is per user and the spec has its own user `POLISHER`. Already scoped.
- `guide-screenshots.spec.ts:702, 1574` (and the `UPDATE` at 1605): the `guide` project exists only with `AOM_E2E_GUIDE=1`, runs alone on its own global setup and is never part of the shared run. You may scope them if the ids are at hand, but it is not needed.
- `e2e/combined/**`: a separate config (`playwright.combined.config.ts`), outside `e2e/tests`.
- `desk-notification-answers:43`, `desk-mark-read:49`, `desk-level:38`: cleanup `UPDATE`s keyed by the spec's own title tag. They are writes, not counts.

Out of scope, noted for later: several specs also count `events` without a scope, for example `devops.spec.ts:309, 343` (`DevOpsApprovalNeeded` / `Resolved`). They did not fail in the reported runs and are not among the three tables in scope. Scope events only in the three named files, as above.

## Mapping to the acceptance criteria

| AC | Covered by |
|---|---|
| ceo-chat passes after ada-api-messages, still fails on zero or two owner chats | T1 option C: row count `keyChats + 1`, one "Current chat" row, `ceoChats()` length 1 |
| test-loop passes with other orgs' desk items; every `desk_items` read scoped | T2 `deskItems` with `project_id`, plus the latent lines 356, 638, 643, 672 |
| hygiene passes with other projects' findings; every `hygiene_findings` query scoped; the one-open-`branch_missing` check holds | T3: `workstation_id` on 309 and 386; 274 and 285 already filter by project; `requests()`, 217, 378, 367 and 391 also scoped |
| No other unscoped count of `desk_items`, `hygiene_findings` or chats | R4 table (changed) and the unchanged list with reasons |
| One run in one database: shallow specs, then ceo-chat, test-loop and hygiene, then the dependants run | See "Verification" |
| Each of the three still passes alone | Every new filter uses an id the spec created itself, so an isolated run sees the same rows as before |
| No files outside `e2e/` | Only `e2e/tests/*.spec.ts` change |

## Verification (all in the shared stack, with `IN_AGENT_SESSION` unset so the hygiene and test-loop local-approval parts run)

1. Run each spec alone against a fresh database: `ceo-chat`, `test-loop`, `hygiene`. Playwright pulls in each one's dependencies.
2. Run in one database: `--project=ada-api-messages --project=involvement-routing --project=operator-loop --project=public-api-runs --project=regression-scope --project=devops-cancel --project=ada-devops-follow`, then `ceo-chat`, `test-loop` and `hygiene`. Before the fix the three fail as reported. After the fix all pass, and `interests`, `ranking`, `polish`, `platform` and the rest of the hygiene chain run instead of being skipped.
3. Full `e2e:run`. ceo-chat, test-loop and hygiene pass, and the 146 dependants run.
4. Negative checks: one temporary change per fix (see T1, T2, T3), confirm each one fails, then revert.
5. `git diff --stat` against the base shows only `e2e/tests/*.spec.ts`.

## Risks

- **The three specs' later tests never ran in a full run** (serial skip). Other cross-spec leaks may still sit further down. The latent lines above are those I found by reading. If the combined run shows another one, scope it with the same pattern; do not add retries or deletes.
- **Running the specs** needs the build (`apps/server/dist/admin-create.mjs`, `apps/web/dist`), the Playwright browser, and a host where local approvals work. A sandbox without these cannot give the proof; the run then happens on such a host.
