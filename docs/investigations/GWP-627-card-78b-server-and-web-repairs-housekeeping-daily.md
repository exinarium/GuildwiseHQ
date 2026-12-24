# GWP-627: server and web repairs (housekeeping, daily report, Desk, workstation setup, help article)

Parts A to E of CARD 78 (GWP-624). Target branch `development`, repository GuildwiseHQ. Base commit `ea549ab1b`.

The backlog items (4a5a7947, a69d4ab4, b41efa45, 4e1f85a1, 85de6e2c, cb797240) could not be read from this
workstation (they are not in the vaults or the repository). This design follows the card text and what the code shows.
Each part below first says what `development` already has, then what is missing.

## Summary

| Part | Already on development? | What to build |
| --- | --- | --- |
| A Housekeeping | No. Only the "no DevOps engineer" escalation is deduplicated (`housekeeping_conflict:<repoId>`). | No new conflict request while one for the repository is open. One open working-branch conflict Desk item per repository (update it, or replace the attempt notice by the escalation). |
| B Daily report | Partly. `4d4bec50b` hides the question-clock row when a pass row has the Desk item as its subject. It misses pass rows whose subject is the **card** (`conflict:`, `mergecheck:`). The spec flake is not fixed. | Store the Desk item id on operator-log rows and deduplicate on it. Spec change at line 693 (`aom e2e-change`, recorded). |
| C Desk | No. The reopen route checks `phases` against the session's org, not the phase's org. The `ci_blocked` item shows fix cards only to viewers who get the CI-manual actions. | Check `phases` against the phase's own org inside `reopenPhase`. Add `data.fixCards` to `ci_blocked` items and render a recommendation line. |
| D Workstation setup | No. `applyEnvEnsureResult` trusts `report.emptyRepos` as sent. | Keep only the repositories the stored `env.ensure` payload asked about. Drop the others before anything is recorded. |
| E Help article | No. The article describes the state of 23 December. Since then (b03a9fb19, 74f02bfe4, f52be2652, 23eecf9f5) the Gemini CLI does Docker, tool folder, scans and release prep, and Codex DevOps is refused in every box. | Rewrite the Gemini/Codex sentences in lines 37, 41 and 42 to match `docs/USER-GUIDE.md` line 2455 and table row 2467. |

---

## A. Housekeeping: one conflict request and one Desk item per repository (backlog 4a5a7947)

### Findings

- Path: a hygiene or housekeeping run reports `problem.kind === 'conflict'`.
  `hygieneReportEvents` (`apps/server/src/commands/hygiene.ts:859-880`) then calls `hygieneConflictEvents`
  (`apps/server/src/commands/conflict-attempts.ts:178`). Housekeeping (`apps/server/src/commands/housekeeping.ts`,
  `applyHousekeepingResult`) goes the same way, with `req.origin === 'housekeeping'`.
- `hygieneConflictEvents` counts the `origin='conflict'` requests of the repository in the last 24 h.
  - If the attempt number is at most 2, it **always** files a new DevOps request (`createConflictRequest`) and a new
    `conflict_attempt` alert. It never checks whether a conflict request of that repository is still `queued`,
    `needs_approval` or `running`. A daily or hourly cadence therefore files a second request and a second Desk item
    for the same conflict while DevOps is still working on the first.
  - If the attempt number is above 2, it creates a new pinned `conflict_unresolved` escalation **on every run**. That
    escalation has no `subjectKey`, so nothing deduplicates it.
  - Only `noEngineerConflictEvents` (no DevOps engineer) deduplicates, by `subject_key = housekeeping_conflict:<repoId>`.
- "Open request" means `status IN ('queued','needs_approval','running')`, the same set as in
  `env-questions.ts:266` and `runs.ts:1130`.
- `DeskItemUpdated` (`packages/shared/src/events/desk.ts:163`) replaces the title, body and data of an open item.
  Its projection updates only `status='open'` rows. That is the "update that item" event.

### Decision on the planner's open point (per conflict or per repository)

Both rules apply per **repository**. A repository has one working branch, so it has at most one working-branch
conflict at a time:

- at most one open conflict request per repository;
- at most one open working-branch-conflict Desk item per repository, whatever its subkind (`conflict_attempt` or
  `conflict_unresolved`).

This needs no question to the owner.

### Design (all in `apps/server/src/commands/conflict-attempts.ts`)

1. **Open-request guard.** This is the first thing `hygieneConflictEvents` does:
   ```ts
   const running = await one(tx,
     `SELECT id FROM devops_requests WHERE origin='conflict' AND context->>'repoId' = $1
        AND status IN ('queued','needs_approval','running') LIMIT 1`, [repo.repoId]);
   if (running) return [];   // the same conflict is being worked on: no request, no Desk item
   ```
   The guard comes before the attempt count, so the attempt count does not change while a request is open.
2. **One subject key per repository.** Rename `housekeepingConflictSubject` to `repoConflictSubject`. Keep an exported
   alias with the old name if a test imports it. Keep the **string** `housekeeping_conflict:${repoId}` so that items
   already open in production still match.
   - Every working-branch conflict item gets this key in its `DeskItemCreated` payload: the attempt alert, the
     escalation above two attempts, and the no-engineer escalation.
3. **Raise or update.** Add a helper `repoConflictItemEvents(tx, orgId, repo, next)`. `next` is the payload the item
   would have (kind, subkind, title, body, pinned, choices). It looks up the open item with
   `openItemForSubject(tx, orgId, key)` from `desk-coalesce.ts`, then:
   - **No open item:** `DeskItemCreated` with `subjectKey` (as today).
   - **Open item with the same subkind:** `DeskItemUpdated { deskItemId, title, body }`, for example attempt 1 becoming
     "attempt 2 of 2", or a new conflict detail on the escalation. No second item.
   - **Open `conflict_attempt` alert, and the escalation is due:** `DeskItemResolved` on the alert
     (`resolution: 'acknowledged'`, `by: { kind: 'system' }`, note "Two attempts did not resolve it; see the
     escalation"), then `DeskItemCreated` for the escalation with the same key. An alert cannot become an escalation
     through `DeskItemUpdated`, because kind and pinned do not change. Closing the alert in the same append keeps
     "never more than one open item" true.
   - **Open `conflict_unresolved` escalation, and a new attempt would start** (the 24 h window rolled over while a
     person still has to decide): file **no** new request. Only `DeskItemUpdated` the escalation with the latest
     detail. The pinned escalation is already the one open item, and the person decides on it.
     - This changes what happens after 24 h today, where DevOps would start again. That is intended: the open
       escalation is the decision point.
     - Once the escalation is answered or dismissed, the next run follows the normal path.
4. `noEngineerConflictEvents` uses the same helper. Today it does nothing when an item is open. It now updates the body,
   so the newest detail shows.
5. Keep `repoConflictChoices()` on the escalation (unchanged).

### Tests (A)

Extend `apps/server/test/housekeeping.test.ts`, which already drives `applyHousekeepingResult` with
`conflictResult(payload)`:

- Same conflict twice while the first request is `queued`: one `origin='conflict'` request, one open Desk item with
  `subject_key = housekeeping_conflict:<repoId>`.
- Request finished as failed, conflict seen again: a second request (attempt 2). Still one open Desk item, and its body
  now says "attempt 2 of 2" (updated, not added).
- Third detection after two failed attempts: the alert is resolved and one escalation is open, pinned,
  `conflict_unresolved`, with the same key. A fourth detection gives no new item and no request; the escalation body
  is updated.
- Existing tests keep passing: "sync conflict becomes the conflict DevOps request", "no DevOps engineer: one pinned
  Desk item", "never another organization's engineer".
- Callers checked: `hygieneConflictEvents` is called only from `hygiene.ts:865`. Card conflicts
  (`cardConflictAttemptEvents`) are a separate path and stay unchanged.

---

## B. Daily report: one line per owner item, and the operator-loop spec (backlog a69d4ab4)

### Findings

- The "What I did" section comes from `operatorEntriesOfPeriod` (`apps/server/src/ceo/operator-log.ts:294`), in both
  the CEO-written report and the fallback (`report.ts:106,183`).
- The question clock (`apps/server/src/ceo/question-clock.ts`) writes its own row for every blocking question or
  escalation: `kind='question'`, `key='question:<deskItemId>'`. Its subject is the **card** when the item has one,
  otherwise the Desk item.
- Commit `4d4bec50b` (on development) hides a question row when a non-question row has `subject_id = <deskItemId>`.
  That works for `env:` rows (subject `desk`).
- It does **not** work for the pass rows whose subject is the card:
  - `conflict:<deskId>` (`operator-queues.ts:102-108`, subject card when `d.card_id`);
  - `mergecheck:<card>:<deskId>` (`operator-queues.ts:129-135`).
  A card's `conflict_unresolved` escalation is blocking, so the question clock also opens a row for it. The report
  then shows **two lines for one owner item**: the pass's "Left it for you" line and the question row with
  `with_owner` / `passed_on:*`.
- So part B is partly on development. The remaining gap is the card-subject case.

### Design (B, server)

Store the Desk item on the row instead of guessing it from the subject:

1. Migration `apps/server/migrations/3072_operator_log_desk_item.sql`. Take the next free number at build time, because
   other cards may add 3072.
   ```sql
   ALTER TABLE ceo_operator_log ADD COLUMN IF NOT EXISTS desk_item_id uuid NULL;
   CREATE INDEX IF NOT EXISTS ceo_operator_log_desk_item ON ceo_operator_log (org_id, desk_item_id) WHERE desk_item_id IS NOT NULL;
   ```
2. `operator-log.ts`:
   - `NewLogRow` gains `deskItemId?: string`.
   - `insertRow` writes it.
   - `updateRow` keeps it: `desk_item_id = COALESCE($n, desk_item_id)`.
3. `operator.ts`: add a helper:
   ```ts
   const deskItemOf = (f: Found): string | undefined =>
     f.wake?.deskItemId ?? (f.subject.kind === 'desk' ? f.subject.id : undefined);
   ```
   Set `deskItemId: deskItemOf(f)` in every row built from a `Found`: `deferredRow`, `knownRow` and the `base` of
   `carryOut` (line ~660).
4. `question-clock.ts` `openQuestionRow`: insert `desk_item_id = item.id`.
5. `operatorEntriesOfPeriod`: deduplicate on the Desk item. Keep the old `subject_id` match for rows written before the
   migration:
   ```ts
   const reported = new Set(
     all.filter((r) => r.kind !== 'question')
        .flatMap((r) => [r.desk_item_id, r.subject_id])
        .filter(Boolean),
   );
   const list = all.filter((r) => r.kind !== 'question' || !reported.has(String(r.key).slice('question:'.length)));
   ```
6. The shared `OperatorEntry` DTO does not change.

### Spec stability (operator-loop.spec.ts, the test at line 666)

These tests cannot be run in design (E2E suites are not run here), so this is reasoning from the code. The likely flaky
assertion is at line 693:

```ts
const fix = block.locator(`a[href$="/cards/${seeded.ciFix}"]`);
await expect(fix).toHaveCount(1);
```

The CI fix card can have **more than one** "What I did" entry that links to it. Its `draftba:` / spec-task entry
(`operator-queues.ts:176-181`, subject card) appears once the spec task waited longer than `OPERATOR.queueWaitMinutes`.
The previous test advances the clock by more than two hours, so whether that entry exists depends on timing. The test
at line 644 was already fixed for this exact reason (see its comment on lines 653-654).

The fix is in the spec. It is recorded with `aom e2e-change` for the tester: scope the fix-card link to the CI entry, as
lines 655-663 do. The CI entry's `saw` text contains "has failed".

```ts
const fix = entries.filter({ hasText: 'has failed' }).locator(`a[href$="/cards/${seeded.ciFix}"]`);
await expect(fix).toHaveCount(1);
```

Line 732 (`'Left for you'`, count 1) is the other count in the test. After the server change above it cannot double for
the same item. The tester runs the file with `--repeat-each=5` and no retries, and reports the result.

### Tests (B)

`apps/server/test/ceo-operator-queues.test.ts`, which already holds the "lists each Desk item once" test:

- New case: a card-attached `conflict_unresolved` escalation (blocking, `card_id` set, `routed_to='manager'`).
  1. Run `operatorStep` so the pass writes `conflict:<id>` with subject card.
  2. Run `questionClockStep` so the clock writes `question:<id>`.
  3. `operatorEntriesOfPeriod` returns exactly one entry for that item: the `conflict:` one.
- Keep the existing case: an `env:` row hides the question row, and a lone question row is shown.
- A question row alone (no pass row) still gives exactly one entry.

---

## C. Desk: reopen checks the phases feature; the CI-blocked item recommends the fix card (backlogs b41efa45, 4e1f85a1)

### C1 Findings: reopen and the phases feature

- `POST /api/phases/:id/reopen` (`apps/server/src/routes/phases.ts:102`) calls
  `requireUserWithFeature(ctx, req, 'phases')` (`apps/server/src/auth/guards.ts:98`).
- That guard checks the org **resolved from the request** (session or org header), not the org that owns the phase.
  - A user who belongs to two orgs can reopen a phase of an org that has `phases` off while their current org has it
    on.
  - With no resolvable org the guard returns without any check (`if (!orgId) return s`).
- `reopenPhase` (`apps/server/src/commands/phases.ts:461`) checks only `assertActive(project)`.
- The Desk "Reopen phase" button (`PhaseDeskItem.tsx:149`) uses this route.

### C1 Design

In `reopenPhase`, after `lockPhase`, check the phase's own org:

```ts
const org = await loadOrg(tx, project.org_id);          // apps/server/src/auth/org-context.ts
if (!org || !featureEnabled(org, 'phases'))
  throw new HttpError(403, 'feature_disabled',
    `Phases are not enabled for the organization of ${project.key}: the phase cannot be reopened`);
```

- Reuse `featureEnabled` / `requireFeature` from `org-context.ts`. `requireFeature(org, 'phases')` alone is acceptable
  if its message ("phases is not enabled for this organization") is judged clear enough. The project-key message is
  preferred.
- `reopenEvents` itself stays unchanged.
- The system path `phaseBugEvents` (`phases.ts:~805`, a bug filed after finalize) should **not throw**. When the
  feature is off, skip the reopen and keep the bug joining the phase:
  `if ((opts.reopen ?? true) && phasesOn && [...])`. This way bug filing never breaks because of the feature.
- Web: `PhaseDeskItem` already shows `reopen.error` in its `ErrorBox`, so the reason shows without a web change.
  Hiding the button is not required.

### C1 Tests

`apps/server/test/phases.test.ts`:

1. Turn `phases` off for the project's org (`UPDATE orgs SET features = ...`; follow how the suite seeds features).
   `POST /api/phases/:id/reopen` on a phase in `awaiting_approval` gives 403 `feature_disabled` with the reason. The
   phase status is unchanged and there is no `PhaseReopened` event.
2. With the feature on, the existing reopen test still passes.
3. Cross-org case, if the suite can create a second org: the session's org has `phases` on, the phase's org has it off,
   and the request is refused.

### C2 Findings: the CI-blocked item and the fix card

- The `ci_blocked` item (`apps/server/src/delivery/ci-gate.ts:358-465`) has a static body. Its DTO carries
  `projectId`, `env` and `repos` (`queries/desk.ts:498-503`; schema `packages/shared/src/api/desk.ts:256-258`).
- `CiBlockedActions` shows "Open fix card" only when the live environment status has `ciManual`, which depends on the
  viewer's rights. The item itself never names the fix card.
- Fix cards belong to the open streak of the project and environment: `ci_streaks` (`closed_at IS NULL`) joined with
  `ci_fix_cards` and `cards`. `liveFixCards(db, streakId)` is in `apps/server/src/delivery/ci-streak.ts:17`.

### C2 Design

1. Shared DTO, backwards compatible. Add to the `data` object next to `repos` in `DeskItemDtoSchema`:
   ```ts
   /** `ci_blocked` items: the open fix cards of the failing streak (live; empty or absent: none). */
   fixCards: z.array(z.object({ ref: z.string(), title: z.string(), status: z.string() })).max(10).optional().catch(undefined),
   ```
2. Server (`queries/desk.ts`): add `attachCiFixCards(db, items)` after the DTOs are built, like `attachHolds`.
   - Call it in `listDesk`, `getDeskDto` and the history list.
   - Only for open `ci_blocked` items that have `data.projectId` and `data.env`. One query:
     ```sql
     SELECT s.project_id, s.env, c.ref, c.title, c.status
       FROM ci_streaks s JOIN ci_fix_cards f ON f.streak_id = s.streak_id JOIN cards c ON c.id = f.card_id
      WHERE s.closed_at IS NULL AND c.status NOT IN ('done','cancelled')
        AND (s.project_id, s.env) IN (SELECT * FROM unnest($1::uuid[], $2::text[]))
      ORDER BY f.created_at, c.ref
     ```
   - Set `item.data.fixCards` when the list is non-empty.
3. Web (`apps/web/src/components/desk/CiBlockedBlock.tsx`): when `data.fixCards` has entries, show a line above the
   repositories:
   > **Recommended:** work on the open fix card [GWP-123](/cards/GWP-123) "Fix CI: …" (in build).

   - One link per card, with `data-testid="desk-ci-fix-recommended"`.
   - With none, the block renders as today: the current text, no new line.
   - `CiBlockedActions` stays unchanged.

### C2 Tests

- Server, in the Desk/CI test that already raises a `ci_blocked` item (`apps/server/test/` around `ci-gate` / CI
  streak). If there is none, add `apps/server/test/desk-ci-fix-card.test.ts`.
  1. Raise a hold, so the item and the streak exist. `getDeskDto` has no `fixCards`.
  2. File a fix card (`createCiFixCardIn`). `getDeskDto` shows `fixCards: [{ ref, title, status }]`.
  3. Cancel the card. `fixCards` is absent again.
- Web, `apps/web/src/test/ci-gate-hold.test.tsx`:
  - The block with `fixCards` shows the recommendation with a link to `/cards/<ref>`.
  - Without `fixCards` the output is unchanged.

---

## D. Workstation setup: empty-repository reports only for the asked repositories (backlog 85de6e2c)

### Findings

- The server sends `env.ensure` with `repos: [{ repoId, name, ... }]`, the repositories of the project it asks about
  (`workstation-setup.ts:399-408`).
- The result handler gets the **stored** command payload: `cmd.payload`, read from `runner_commands` in
  `runner-gateway/handlers.ts:837-839`. It can be trusted.
- `applyEnvEnsureResult` (`workstation-setup.ts:430`) takes `report.emptyRepos` from the runner as sent.
  `syncEmptyRepoNotices` then opens a pinned `repo_empty` item in this project for every `repoId` in it, with the
  runner's `name` in the title. The runner can name any repository, including one of another project or org, and can
  close this workstation's other open `repo_empty` items, because those count as "stale".
- The other two sources of `emptyRepoNoticeEvents` are anchored on the server and are fine:
  - `shifts.ts:2101` uses the card's own `repo_id`.
  - `applyInitialCommitResult` uses the stored payload's `repoId`.
- The `emptyReport` mock in `apps/web/src/mocks/env-store.ts` and `packages/shared/src/setup/deploy-api.ts` are about
  deploy scans. They are not related (the graph lead was a name match).

### Design (D)

In `applyEnvEnsureResult`, before the `EnvironmentPrepared` append:

```ts
const askedRepos = new Map(
  (Array.isArray(payload.repos) ? payload.repos : [])
    .filter((r: any) => typeof r?.repoId === 'string')
    .map((r: any) => [r.repoId as string, r as { repoId: string; name: string; workingBranch?: string }]),
);
const reported = report.emptyRepos ?? [];
const refused = reported.filter((e) => !askedRepos.has(e.repoId));
if (refused.length)
  ctx.log.warn({ workstationId, projectId: payload.projectId, repoIds: refused.map((e) => e.repoId) },
    'env.ensure reported empty repositories it was not asked about: ignored');
const empty = reported
  .filter((e) => askedRepos.has(e.repoId))
  .map((e) => ({ repoId: e.repoId, name: askedRepos.get(e.repoId)!.name ?? e.name, branch: e.branch }));
const stored = { ...report, ...(report.emptyRepos ? { emptyRepos: empty } : {}) };
```

- Append `EnvironmentPrepared` with `stored`, not `report`, so a refused entry changes no recorded state.
- Use `empty` for `syncEmptyRepoNotices` and for the `empty.length === 0` check.
- Name: the server's name of the asked repository wins over the runner's text.
- No change to the shared schema. `EnvironmentReportSchema.emptyRepos` stays as is.

### Tests (D)

Extend `apps/server/test/empty-repo.test.ts`, which drives `env.ensure` results:

1. A report whose `emptyRepos` names a repository that the command did not ask about (another project's repo, and a
   random uuid): no `repo_empty` item. The stored `EnvironmentPrepared` report has no such entry. An already open
   `repo_empty` item of an asked repository is not closed by it.
2. A report naming an asked repository: one item, as before (the existing cases stay green).
3. Mixed report (one asked, one not): exactly one item, for the asked repository.

---

## E. Help article devops-and-hygiene: Gemini CLI and Codex as they are now (backlog cb797240)

### Findings

The article (`apps/web/src/help/articles/devops-and-hygiene.md`, last changed 23 December in `b1a0be2ae`) still says:

- "The outer box of the Gemini CLI and Codex has no Docker and cannot add tools to the tool folder yet, so those jobs
  need Claude Code or opencode" (line 42).
- "On the Gemini CLI and Codex release prep is still refused" and "On the Gemini CLI and Codex a scan runs outside any
  box and is refused" (line 42).
- Codex DevOps runs in the inner box, and only outer work waits for the guard-shell check (line 37).

The current behaviour, from `packages/shared/src/models/runtimes.ts:210-283`, `docs/USER-GUIDE.md:2455` and table row
`:2467`, after b03a9fb19, 74f02bfe4, f52be2652 and 23eecf9f5:

- **Gemini CLI**, Linux and WSL2 only:
  - DevOps runs in the inner box and, after your yes, the outer box with the guard shell.
  - Docker goes only through the runner's gatekeeper; new tools go only in the DevOps tools folder.
  - Read-only scans run in the inner box, and release prep in the outer box narrowed for it, both with the guard shell.
  - Model calls go through the runner's audited model route.
  - It needs an API key under Model providers, never the login.
  - It has no web search in the box.
- **Codex:** DevOps is refused in **every** box (`CODEX_DEVOPS_TOOL_FORM_REFUSED`, applied at
  `runtimes.ts:432`).
  - The reason: Codex 0.163 sends its commands as JavaScript to its own exec tool, which the audited model route
    cannot read, so no command could be recorded or checked.
  - The refusal says to use Claude Code, opencode or the Gemini CLI.
  - Even after that is solved, Codex's outer box, scans and release prep stay refused until the guard-shell proof has
    passed.
  - Codex in its own sandbox (macOS, `sandbox: native`) cannot run DevOps.

### Design (E)

Edit only the Gemini/Codex sentences, and keep the rest of the article (Claude Code, gateway, Bedrock, Vertex AI,
opencode) unchanged:

- **Line 37:**
  - Replace the runtime list with: "and, on Linux and WSL2, **opencode** and the **Gemini CLI** in the runner's own
    sandbox (inner box, and after your yes the outer box with the guard shell)".
  - Replace the Codex sentence with: "DevOps on **Codex** is refused for now, in every box: Codex sends its commands
    as JavaScript to its own exec tool, which the runner's audited model route cannot read, so the runner could not
    record or check each command. Pick Claude Code, opencode or the Gemini CLI for the DevOps engineer."
  - Keep "The Gemini CLI uses an API key under Model providers for DevOps, never your login: without one, the request
    waits with that reason".
- **Line 41:** keep the Codex-own-sandbox bullet, and add that Codex in the runner's sandbox is refused too, with the
  tool-form reason. Add: "even once that is solved, its outer box, scans and release prep wait for the check that every
  command Codex starts goes through the guard shell."
- **Line 42:**
  - Turn "opencode" into "opencode and the Gemini CLI" for: Docker through the gatekeeper, the tools folder, release
    prep in the narrowed outer box, and read-only scans in the inner box with the guard shell.
  - Remove the sentences saying the Gemini/Codex outer box has no Docker and tools, that release prep is refused, and
    that scans are refused.
  - Add the Gemini differences: Linux and WSL2 only, an API key, no web search in its box, model calls through the
    audited route.
  - Keep "What the person must do": add the key under Model providers, and pick another runtime for Codex.
- No statement may remain that says Gemini DevOps cannot do Docker, tools, scans or release prep, or that Codex DevOps
  runs its inner box.
- What's new: the 2026-12-23 entry `2026-12-23-devops-on-gemini-and-codex.md` is now outdated ("Still on Claude
  Code: release prep, read-only repository scans …"; Codex inner box runs).
  - The card asks for an entry only if the docs rules require it, and none were found (CLAUDE.md and docs have no such
    rule).
  - **Optional:** a new dated entry `2026-12-24-devops-gemini-full-codex-paused.md` with
    `help: /help/devops-and-hygiene#devops-engineer`. Do not rewrite a dated entry.

### Test (E)

- `apps/web/src/test/help.test.tsx` checks the front matter, headings and anchors, and that every link resolves. It
  must stay green.
- Proofread the new text against `RUNTIME_GUARANTEES` in `packages/shared/src/models/runtimes.ts` and
  `docs/USER-GUIDE.md:2455,2467`.

---

## Risks

- **A:** `DeskItemUpdated` is limited to 280 characters for the title. The titles here are short.
  - A Codex or Gemini merge into `conflict-attempts.ts` from other open cards is not expected (CARD 78c is runner
    only).
- **B:** Migration number collisions with parallel cards. Take the next free number at build time; duplicates of a
  number are tolerated, as 3070 and 3071 show.
  - Every `NewLogRow` builder must carry `deskItemId`. Missing one only weakens the dedup back to today's behaviour.
- **C:** Adding `fixCards` to the DTO is additive. Old web builds ignore it (`.catch(undefined)` on bad data).
  - The reopen refusal changes behaviour only where the feature is off.
- **D:** A runner that has not been updated is unaffected, since it reports only asked repos.
- **E:** Text only.
- **Size:** about 300 to 400 changed lines across apps/server, packages/shared and apps/web, plus a migration and tests.
  Recorded as large.

## Acceptance criteria map

| AC | Where |
| --- | --- |
| Each part has its own commit and test, or a card comment | A, B, C (two commits are fine: C1 and C2), D, E as separate commits. B's server part is a new commit. The spec part goes to the tester (`aom e2e-change`). Note on the card that `4d4bec50b` already covers the `env:` case of B. |
| A: no second request or Desk item; one open item per repository | A.1 guard; A.2-A.4 subject key and raise-or-update; tests in `housekeeping.test.ts` |
| B: one line per owner item, also from the question clock; spec stable | B steps 1-5, test in `ceo-operator-queues.test.ts`; spec change at line 693 by the tester, run with `--repeat-each=5` |
| C: reopen refused without the feature, works with it | C1 in `reopenPhase`; tests in `phases.test.ts` |
| C: the CI-blocked item names and links the open fix card, current text otherwise | C2 `attachCiFixCards` + `CiBlockedBlock` line; server and web tests |
| D: report for a repository that was not asked is refused and changes nothing | D filter before the append; tests in `empty-repo.test.ts` |
| E: the article matches the current behaviour | E edits; `help.test.tsx` |
| Backlog items released | done by the card's finalize |
| Typecheck, lint and unit suites | `pnpm -w typecheck`, `pnpm -w lint`, vitest for apps/server, apps/web and packages/shared |
