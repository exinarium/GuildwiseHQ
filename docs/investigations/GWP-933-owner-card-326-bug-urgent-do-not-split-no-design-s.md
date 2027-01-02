# Asking the DevOps engineer to look at a failed "Start the project" step (and the fixed name "Atlas")

Base: `release/guildwise2.0` at 24a4b163b. Out of scope: why the repository step failed (owner card 325).

## 1. Question

1. Why does **Ask Atlas to look** on a failed Start-the-project step answer 500, and what is needed so that the DevOps request works, is not opened twice, is refused cleanly without a DevOps engineer, gives the engineer a useful brief, and leaves old events and older runners working?
2. Where is the name "Atlas" fixed in user-visible text, and how does each screen learn the real name of the DevOps engineer?

## 2. Findings

### 2.1 The 500

- `apps/server/src/routes/bootstrap.ts:80-115` calls `createDevOpsRequestIn` with `context.requestKind: 'bootstrap'`, `jobId` and `step`, hidden behind `as never`.
- `packages/shared/src/events/devops.ts:58`: `requestKind: z.enum(['run', 'recipe', 'run_scan', 'deploy_scan'])`. The event store checks `DevOpsRequested` against that, so the append throws a ZodError, which surfaces as a 500. (`jobId` and `step` would have been removed silently, because `z.object` drops unknown keys.)
- No 'bootstrap' event was ever stored, because every attempt threw. No data needs migrating.
- `createDevOpsRequestIn` already refuses with `conflict('no_devops_agent')` (409) when no active DevOps engineer is on the workstation. The route does not ask for the organization's own engineer (`strictOrg`), and it has no duplicate check.
- `withAppendTx` takes the global append advisory lock (`APPEND_LOCK_ID`) before the callback runs. Projections are applied in the same transaction (`projections/devops.ts` inserts `devops_requests` with `context` jsonb). A check for an open request followed by a create inside **one** `withAppendTx` is therefore safe against parallel presses. No new lock or index is needed.
- The `devops_requests.context` jsonb already supports queries by kind. `setup-proposals.ts:openScan` uses the same pattern: `context->>'requestKind'`, with status in the open set.
- `CreateDevOpsRequestSchema` (`packages/shared/src/api/devops.ts:115`, the public `POST /api/devops/requests`) reuses `DevOpsRequestContextSchema`. Once 'bootstrap' is in the enum, a user could file a bootstrap-kind request through that route and bypass the job, step and duplicate checks. That route must refuse the kind.

### 2.2 Readers of `requestKind`

| Reader | Today | Needed for 'bootstrap' |
|---|---|---|
| `runner-gateway/brief.ts:1891` `buildDevopsShiftStart` | only scan kinds are special | new `bootstrap` brief section (see 3.4) |
| `runner-gateway/brief.ts:1619` `withRequestContext` | project, card, repository, desk item, errorText lines | add "Start the project" job and step lines (older runners see these) |
| `commands/devops-refusal.ts:26` `refusedWorkOf` | if-chain, default "this DevOps request" | explicit: `'looking at a failed Start the project step'` |
| `commands/devops-refusal.ts:46` `refusedWorkKind` | scan → 'scan', else 'box' | explicit: 'box' (it may repair) |
| `commands/devops.ts:678` `notNeededRefusal` | scans refused | explicit: `null`, so the engineer may close it as no longer needed (for example when the step passed after Try again) |
| `commands/devops.ts:1670` | passes the kind to `notNeededRefusal` | no change |
| `ceo/actions.ts:1046-1051` `--again` | generic equality | no change: bootstrap requests are never `origin: 'ceo'`, so the earlier guard at 1040 rejects them. Cover it in the table test. |
| `commands/setup-proposals.ts:238,340` | `KINDS` = the scan kinds only | no change: 'bootstrap' stays out of scans and setup proposals. Test that `scanBriefFor` returns undefined for it. |
| `delivery/rpc.ts:155,205` | setup-propose needs a scan kind; recipe needs 'recipe' | no change: a bootstrap shift is refused there, which is what we want ("start nothing else"). Test it. |
| `commands/runs.ts:2034` | only 'run' | no change: a bootstrap shift cannot drive a run environment |
| web, runner | no reader of `requestKind` (grep) | none |

### 2.3 Runner compatibility (R5)

- The runner never receives `context` or `requestKind`. A DevOps shift carries `devops: DevopsShiftSchema` (`packages/shared/src/devops/index.ts:232`), and its `summary` is composed on the server by `withRequestContext`.
- `DevopsShiftSchema` is a plain (non-strict) `z.object`, so an older runner silently drops an unknown `bootstrap` field and runs an ordinary DevOps request from the summary. The shift then ends the normal way (`devops-done`, `devops-failed`, `devops-not-needed`, reaper or timeout), or through a runtime refusal, which `refusedWorkOf` reports with a readable text. Nothing can get stuck because of the kind.
- `apps/runner/src/policy/held.ts` `JOB_KEY_FIELDS.devops` is an allowlist. `apps/runner/test/quiet-approvals.test.ts:1069-1077` fails when a `DevopsShiftSchema` field is neither listed nor bookkeeping. **A new `bootstrap` field must be added to `JOB_KEY_FIELDS.devops`** (it defines the job, so it belongs in the key, not in bookkeeping).

### 2.4 "Atlas" in user-visible text (full inventory, non-test sources)

`\bAtlas\b` (case-sensitive) separates these from "Atlassian" and from identifiers such as `useAskAtlas` and `askAtlasSummary`.

| # | File:line | Text today | Becomes |
|---|---|---|---|
| 1 | packages/shared/src/bootstrap/words.ts:19 | `askAtlas: 'Ask Atlas to look'` | `askDevops(name)` → "Ask Forge to look" / "Ask the DevOps engineer to look" |
| 2 | …/words.ts:20 | `askAtlasToast: 'Atlas is looking. You will get a Desk note.'` | `devopsLooking(name)` → "Forge is looking. You will get a Desk note." (now a lasting state line, no toast) |
| 3-10 | …/words.ts:153,158,173,193,198,203,208,216,227,268 | "…ask Atlas to look." / "Ask Atlas to look, or try again." | `failureText(..., devops)`: `ask ${devops} to look` / `Ask ${devops} to look` |
| 11 | …/words.ts:242 | "Atlas can look at why; …" | `${cap(devops)} can look at why; …` |
| 12 | …/words.ts:272 (comment) | "Atlas's Desk note" | "the DevOps engineer's Desk note" |
| 13 | apps/web/src/components/crew/words.ts:18 | `DEVOPS_NAME = 'Atlas'` | removed; fallback `DEVOPS_FALLBACK` ("the DevOps engineer") |
| 14 | apps/web/src/components/crew/CrewPicker.tsx:23 (comment), 24, 60 | "…5 agents and Atlas" | "…5 agents and Forge" / "…and the DevOps engineer" |
| 15 | apps/web/src/pages/new-project/words.ts:49 `W_TOOLS_HINT` | "…Atlas asks you on the Desk." | `(computer, devops)` → "…Forge asks you on the Desk." |
| 16 | …/new-project/words.ts:53 `W_RUNS_DETAIL` | "…Atlas will offer two or three places…" | `(devops)` → "…Forge will offer…" |
| 17 | …/new-project/bring-in-words.ts:10 `B_PICKER_LEAD` | "Atlas reads it on {computer}…" | `(computer, devops)` |
| 18 | …/bring-in-words.ts:22 `B_WAITING` | "Atlas is reading {repo}" | `(repo, devops)` |
| 19 | …/bring-in-words.ts:28 `B_NOT_RECOGNISED` | "Atlas did not recognise…" | `(devops)` |
| 20 | …/bring-in-words.ts:34 `B_FAILED` | "Atlas could not read {repo}" | `(repo, devops)` |
| 21 | …/bring-in-words.ts:49 `failureLine` offline | "Atlas reads the repository there…" | extra `devops` parameter |
| 22 | apps/web/src/pages/SettingsTools.tsx:46 `failureWords` | "…ask Atlas to look." | `failureWords(t, devops)` |
| 23 | apps/web/src/components/bootstrap/BootstrapStepList.tsx:184,197 | uses #1, #2 | uses the new words and `job.devopsName` |
| 24 | apps/web/src/help/page-help-content.ts:645 | control "Ask Atlas to look" | "Ask the DevOps engineer to look" (text: the button names your DevOps engineer) |
| 25 | apps/web/src/help/articles/projects.md:59 | "**Ask Atlas to look**" | "**Ask the DevOps engineer to look** (the button shows your DevOps engineer's name)" |
| 26 | apps/web/src/help/articles/bring-in-existing-code.md:3,12,18,24,26,30 | "Atlas reads…", "Atlas, the DevOps engineer on your computer,…", heading "When Atlas does not recognise it" | "The DevOps engineer reads…", "When the DevOps engineer does not recognise it" (**keep the `{#not-recognised}` anchor**) |
| 27 | apps/server/src/assistant/pack/index.md:159, topics/bring-in-existing-code.md:2-7 | generated from #26 | regenerate: `pnpm --filter @aom/server assistant:pack` (do not hand-edit; `assistant:pack --check` must pass) |
| 28 | apps/web/src/whats-new/entries/2026-12-17-bring-in-existing-code.md:7 | "Atlas reads it on your computer…" | "The DevOps engineer reads it…" (shown in the app's What's new, so it is user-visible) |
| 29b | packages/shared/src/bootstrap/words.ts:231 `failureText` case `created_not_added` (came in with the base after the first build) | "…If it happens again, ask Atlas to look." | `ask ${devops} to look` |
| 30 | docs/USER-GUIDE.md:675, 699, 711 | "**Ask Atlas to look**", "Atlas, the DevOps engineer on your computer, reads it", "**Atlas could not read**" | "**Ask … to look** (the button names your DevOps engineer)", "The DevOps engineer on your computer reads it", "**… could not read**" |
| 29 | packages/shared/src/crews/index.ts:59 `CREW_ROLE_LINES.devops.name: 'Atlas'` | no reader (grep) | remove the field |
| — | apps/server/src/commands/devops.ts:81 `DEVOPS_NAMES` | hiring list | **stays** (allowed exception) |
| — | apps/server/src/routes/bootstrap.ts, apps/web/src/api/queries/bootstrap.ts | identifiers and the `/ask-atlas` path | may stay (R9) |
| — | whats-new 2026-10-13, 2026-10-14; help workstations-and-installer.md, intake-and-outbox.md; shared prompt/chat.ts, integrations/registry.ts, forge/index.ts, external/index.ts, roles/builtin.ts; runner cli.ts, forge/, external/jira.ts | "Atlassian" only | no change |

Builder: run the grep again after rebasing, and put this table (updated) in the PR description (AC 12).

## 3. Design

### 3.1 Shared schema (`packages/shared/src/events/devops.ts`)

```ts
/** The kinds of DevOps request the server files itself; each reader handles every one (Record<DevOpsRequestKind, ...>). */
export const DEVOPS_REQUEST_KINDS = ['run', 'recipe', 'run_scan', 'deploy_scan', 'bootstrap'] as const;
export type DevOpsRequestKind = (typeof DEVOPS_REQUEST_KINDS)[number];

export const DevOpsRequestContextSchema = z.object({
  ...existing fields...,
  requestKind: z.enum(DEVOPS_REQUEST_KINDS).optional(),
  /** A `bootstrap` request ("Ask ... to look" on a failed Start-the-project step): the job and its step. */
  jobId: z.uuid().optional(),
  step: BootstrapStepKeySchema.optional(),   // if it creates an import cycle: z.string().max(40)
}).superRefine((c, ctx) => {
  if (c.requestKind === 'bootstrap' && (!c.jobId || !c.step))
    ctx.addIssue({ code: 'custom', message: 'a bootstrap request names its jobId and step' });
});
```

- The new fields are optional and the rule applies only to 'bootstrap', so old events of the four kinds, and events without a context, still parse (R5).
- Nothing calls `.extend` or `.pick` on this schema (checked), so the refinement is safe in zod 4.
- Export both names from the package index, like the rest of `events/devops.ts`.

### 3.2 Route (`apps/server/src/routes/bootstrap.ts`)

Register one handler on two paths: `…/steps/:step/ask-atlas` (old) and `…/steps/:step/ask-devops` (alias). The web app calls the alias.

```ts
const askDevops = async (req, reply) => {
  const w = await who(req);
  const job = await own(w, req.params.id);
  const step = await one(ctx.pool, 'SELECT state, error_code FROM bootstrap_steps WHERE job_id=$1 AND step=$2', [...]);
  if (!step || step.state !== 'failed') throw conflict('not_failed', 'this step has not failed');
  const project = await one(ctx.pool, 'SELECT name FROM projects WHERE id=$1', [job.project_id]);
  const out = await withAppendTx(ctx.pool, async (tx) => {
    // R6: the append lock serialises this check with every other press (two tabs, double click)
    const open = await openBootstrapRequest(tx, job.id, req.params.step);   // context->>'requestKind'='bootstrap' AND ->>'jobId' AND ->>'step' AND status IN DEVOPS_REQUEST_OPEN
    if (open) return { requestId: open.id, existing: true };
    const { requestId } = await createDevOpsRequestIn(ctx, tx, {
      workstationId: job.workstation_id, orgId: w.orgId, strictOrg: true,   // R7: only the org's own engineer; none → 409 no_devops_agent
      summary: askDevopsSummary(projectName, req.params.step, step.error_code),
      requestedBy: { kind: 'user', id: w.userId, name: w.user.displayName },
      origin: 'workstation',
      context: { projectId, workstationId, requestKind: 'bootstrap', jobId: job.id, step: req.params.step },
    });                                                                           // no cast: the compiler checks it
    return { requestId, existing: false };
  });
  return reply.code(out.existing ? 200 : 202).send({ ok: true, ...out });
};
```

- Put `openBootstrapRequest(db, jobId, step)` in `apps/server/src/bootstrap/` (for example `devops-help.ts`). The DTO (3.3) uses it too.
- No DevOps engineer: `createDevOpsRequestIn` throws 409 `no_devops_agent` before it appends anything, so no request is created. A workstation that is not active gives 404. Either way, never a 500.
- Public `POST /api/devops/requests` (`createDevOpsRequest` in `commands/devops.ts`): refuse `context.requestKind === 'bootstrap'` with `badRequest('bootstrap requests are asked from the Start the project page')`. Alternatively refine `CreateDevOpsRequestSchema`. Either way, add a test.

### 3.3 Job DTO and open/finished state (R4, R7)

`packages/shared/src/bootstrap/api.ts`:

```ts
// BootstrapJobDtoSchema
/** The organization's active DevOps engineer on the job's computer; null: none (the ask button is not shown). */
devopsName: z.string().nullable().optional(),
// BootstrapStepDtoSchema
/** The step failed, the computer has a DevOps engineer and no request for this step is open. */
canAskDevops: z.boolean().optional(),
/** The latest DevOps request for this step: open, or finished after the step's latest failure. */
devopsHelp: z.object({ requestId: z.uuid(), state: z.enum(['open', 'finished', 'stopped']), text: z.string() }).optional(),
```

`apps/server/src/bootstrap/dto.ts` `jobDto`:

- `devopsAgentOn(db, job.workstation_id, job.org_id, { strict: true })`. Extend its SELECT with `a.name`; the change is additive and existing callers ignore it. This gives `devopsName`.
- One query for the latest bootstrap request per step of the job (`DISTINCT ON (context->>'step') … ORDER BY context->>'step', created_at DESC`).
- Per step:
  - The request is open (`DEVOPS_REQUEST_OPEN`): `devopsHelp = { state: 'open', text: BOOTSTRAP_WORDS.devopsLooking(name) }`. Show this whatever the step state is.
  - The request is `done` and was created at or after the step's `error_at`: `state 'finished'`, text `devopsFinished(name)`.
  - The request is `failed` or `cancelled` under the same condition: `state 'stopped'`, text `devopsStopped(name)`.
  - An older finished request, from before a later failure, is not shown.
- `canAskDevops = state === 'failed' && devopsName !== null && devopsHelp?.state !== 'open'`.
- `failureText(code, facts, spec, computer, devopsNameOr(devopsName))`.

Shared words (`packages/shared/src/bootstrap/words.ts`). Put the fallback helper where web and shared can both import it, for example next to `CREW_ROLE_LINES` in `packages/shared/src/crews/index.ts`:

```ts
export const DEVOPS_FALLBACK = 'the DevOps engineer';
export const devopsNameOr = (name?: string | null) => (name && name.trim()) || DEVOPS_FALLBACK;
export const sentenceStart = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
// BOOTSTRAP_WORDS
askDevops: (name: string) => `Ask ${name} to look`,
devopsLooking: (name: string) => `${sentenceStart(name)} is looking. You will get a Desk note.`,
devopsFinished: (name: string) => `${sentenceStart(name)} has finished looking. Try again.`,
devopsStopped: (name: string) => `${sentenceStart(name)} could not finish. Try again, or ask again.`,
// askAtlasSummary → askDevopsSummary (the Desk note / request summary)
`Setting up ${project}: the step "${step}" failed (${code}). Please look at why and repair this computer if you can; start nothing else.`
```

Web (`BootstrapStepList.tsx`, `api/queries/bootstrap.ts`):

- `useAskDevops(jobId)`: renaming it is optional. It posts to `/ask-devops` and, on success and on error, invalidates `bootstrapKey(jobId)` and `OPEN_BOOTSTRAP_KEY`. The page already polls every 5 s while the job is failed, so the state moves from open to finished without a reload.
- Render the ask button only when `s.canAskDevops`, with the label `BOOTSTRAP_WORDS.askDevops(devopsNameOr(job.devopsName))`. Disable it while the mutation is pending, as a UI guard on top of the server guard.
- Render `s.devopsHelp.text` under the callout (`data-testid="bootstrap-devops-help-<key>"`, `data-state`). Remove the local `toast` state; the DTO is the source of truth.
- Try again stays as it is (`canRetry`). Retry works whatever state the request is in.

### 3.4 DevOps brief (R3)

- `packages/shared/src/devops/index.ts` `DevopsShiftSchema`: add the optional field below. Also add `'bootstrap'` to `JOB_KEY_FIELDS.devops` in `apps/runner/src/policy/held.ts` (see 2.3).

  ```ts
  /** A `bootstrap` request: the failed Start-the-project step DevOps looks at (look and repair this computer only). */
  bootstrap: z.object({
    projectName: z.string(), projectKey: z.string(), jobId: z.uuid(),
    step: z.string().max(40), stepTitle: z.string().max(300), attempt: z.number().int().optional(),
    errorCode: z.string().max(80), errorTitle: z.string().max(500).optional(), exitCode: z.number().int().optional(),
  }).optional(),
  ```
- `runner-gateway/brief.ts`: add `bootstrapBriefFor(ctx, req)`, which reads `bootstrap_jobs` with `id = context.jobId AND org_id = req.org_id AND workstation_id = req.workstation_id`, then the step row and the project.
  - It fills the field only for `requestKind === 'bootstrap'`; if the job is gone it returns undefined and the summary still carries the facts.
  - `errorTitle` comes from `failureText(...).title`. Do not send free text: the runner never stores any (see the existing test "never stores a free-text error").
- `withRequestContext`: for a bootstrap context, add the lines `Start the project: job <jobId>, step <step>` (and the error code) to the context block, so an older runner that drops the field still sees the facts.
- `packages/shared/src/prompt/devops.ts`:
  - Add `renderBootstrapSection(b)` and call it from the DevOps prompt, in the same place `renderRunSection` is used. It gives the project (name and key), job id, step title and key, attempt, error code, error title and exit code.
  - When `devops.bootstrap` is set, add these boundary lines in `renderDevopsInstructions`:
    - "This request is about one failed step of Start the project on this computer. Find out why it failed and repair what is broken on this computer, within your granted access."
    - "Start nothing else: no runs or test copies, no deploys, no scans or setup proposals, and no work on any card. Do not retry the step yourself: the person presses Try again on the page."
    - "If the step has passed or nothing needs fixing, close with `aom devops-not-needed`. Otherwise end with `aom devops-done`, saying what was wrong and what you changed, so the person knows whether Try again should work now."
  - Add a new snapshot case `packages/shared/test/__snapshots__/devops-instructions/bootstrap.md`. The existing snapshots must stay unchanged, because the field is absent there.
- Enforcement beyond the prompt is already on the server: setup-propose and recipe RPCs refuse a non-matching kind (`delivery/rpc.ts`), and run RPCs need kind 'run' (`runs.ts:2034`). Tests should pin this for 'bootstrap'.

### 3.5 Readers (R2): make the kinds exhaustive

Replace the if-chains with `Record<DevOpsRequestKind, …>` tables. The compiler then forces each kind to be handled:

```ts
const WORK_OF: Record<DevOpsRequestKind, string> = { run: 'setting up a run', recipe: 'a run recipe', run_scan: 'a read-only scan',
  deploy_scan: 'a read-only scan', bootstrap: 'looking at a failed Start the project step' };
const WORK_KIND: Record<DevOpsRequestKind, DevopsWork> = { run: 'box', recipe: 'box', run_scan: 'scan', deploy_scan: 'scan', bootstrap: 'box' };
const NOT_NEEDED_LABEL: Record<DevOpsRequestKind, string | null> = { run_scan: 'scan', deploy_scan: 'scan', run: null, recipe: null, bootstrap: null };
```

- Keep the current order of precedence: hygiene, origin 'conflict' and env come first, exactly as today.
- An unknown string (a future kind) falls back to today's default. Read the kind through a small guard `asRequestKind(x): DevOpsRequestKind | undefined`.
- For `ceo/actions.ts`, `setup-proposals.ts`, `rpc.ts` and `runs.ts`, no code change is needed (see 2.2). The table test covers them.

### 3.6 Other screens with the DevOps name (R8)

- Web hook in `apps/web/src/api/queries/agents.ts`:
  ```ts
  /** The active DevOps engineer's name on this computer, undefined while loading or when there is none. */
  export function useDevopsName(workstationId?: string): string | undefined  // useAgents(); find(a => a.isDevops && a.status === 'active' && a.workstationId === workstationId)?.name
  ```
  - It uses the same filter and the same query key as `CrewHireDialog.tsx:58`, so the cache is shared. `/api/agents` is open to every org member.
- `PlanView.tsx`: `useDevopsName(local.runsOn.workstationId ?? draft.computer?.id)`. Pass it as `devopsName` to `CrewPicker` and into `W_TOOLS_HINT` and `W_RUNS_DETAIL`.
- `CrewPicker.tsx`: `devopsNameOr(devopsName)` instead of `DEVOPS_NAME`.
- `BringIn.tsx`: `useDevopsName(computer?.id)` on the picker and `useDevopsName(i.workstationId)` on the waiting and failed views. Pass it into every `B_*` function listed in 2.4.
- `SettingsTools.tsx`: per computer panel, `useDevopsName(c.workstationId)`. This is a hook inside a map, so call it in a small panel component. Pass it into `failureWords(t, devops)`.
- Every word function takes the name already resolved (`devopsNameOr(...)`) and uses `sentenceStart` at the start of a sentence.

### 3.7 Guard test (AC 11)

New `packages/shared/test/no-fixed-devops-name.test.ts` (node environment):

- It walks `apps/web/src`, `packages/shared/src` and `apps/server/src` (`.ts`, `.tsx` and `.md`; skipping `test/`, `*.test.*` and `__snapshots__`). It fails on any `/\bAtlas\b/` match.
- The word boundary and case let through "Atlassian", `askAtlasSummary`, `useAskAtlas` and the path `/ask-atlas`.
- The only allowlisted hit is the `'Atlas',` entry of `DEVOPS_NAMES` in `apps/server/src/commands/devops.ts`, matched by file and line text, not by line number.
- The failure message names the file and line, and says to use the DevOps engineer's own name or "the DevOps engineer".
- Add a self-check that the allowlisted line still exists, so the allowlist cannot go stale silently.

## 4. Options compared

| Topic | Chosen | Rejected, and why |
|---|---|---|
| Duplicate guard | Check for an open request inside `withAppendTx` (global append lock) | A unique partial index on jsonb: needs a migration and the projection must translate the violation. A `problem_key`: it has environment-question withdraw semantics. |
| Second press | 200 with the existing `requestId` (`existing: true`) | 409: harder for the UI, and the press is not an error |
| Name on the bootstrap page | Server DTO `devopsName` (the same lookup the route uses) | Web `useAgents`: the button visibility must match the server rule exactly |
| Name on plan, bring-in and tools pages | Web `useDevopsName` over the existing agents query | New DTO fields on three APIs: more surface for text only |
| Brief | Typed `bootstrap` field and prompt section, plus context lines in the summary | Summary text only: no snapshot-tested boundary, and it is fenced as org text, so it cannot carry instructions |
| Older runner | Rely on the non-strict schema (the field is dropped) and the normal ending paths | A runner-side kind switch: the runner never sees `requestKind` |

## 5. Risks

- **Held-key allowlist**: without adding `bootstrap` to `JOB_KEY_FIELDS.devops`, `quiet-approvals.test.ts` fails. Approvals would also ignore the step when matching a remembered yes.
- **Import cycle**: `events/devops.ts` → `bootstrap/steps.ts`. `steps.ts` imports only zod today; if a cycle appears, use `z.string().max(40)`.
- **DTO cost**: `GET /api/bootstrap-jobs` (Home) now runs two extra small queries per open job. That is acceptable, since there are few open jobs.
- **Help anchors**: renaming the heading in `bring-in-existing-code.md` must keep `{#not-recognised}`. Links and page help point at it.
- **Server DB tests**: use a run id of your own, `AOM_TEST_RUN_ID=gwp933$RANDOM npx vitest run <files>` (ledger, GWP-592), or parallel sandboxes clash on database names.
- **The existing web test** `bootstrap-setup.test.tsx:126-127,306` asserts the Atlas texts. Update it to the new words and to the Forge fixture.

## 6. Acceptance criteria → design

| AC | Where |
|---|---|
| 1. Ask returns success; the request with kind 'bootstrap', jobId and step is stored and can be read back | 3.1, 3.2; server test via the real route, then `SELECT context FROM devops_requests` / `GET /api/devops/requests/:id` |
| 2. Schema accepts it, no cast, server type-checks | 3.1, 3.2; `pnpm -r typecheck` |
| 3. Every reader handles 'bootstrap' | 3.5 Records; table test over `DEVOPS_REQUEST_KINDS` (refusedWorkOf, refusedWorkKind, notNeededRefusal, scanBriefFor → undefined, rpc setup-propose/recipe refused, runs env → null, --again) |
| 4. Brief names project, job, step and error code; look and repair only, start nothing else | 3.4; shared snapshot `bootstrap.md` plus a server test on `buildDevopsShiftStart` |
| 5. Finished request: page shows it, step can be tried again | 3.3; server test (complete the request, then the DTO `devopsHelp.state === 'finished'`, retry 200); web test with three states |
| 6. Two presses give one open request | 3.2; a sequential second press (200, same id) and `Promise.all` of two presses (one row) |
| 7. No DevOps engineer: no button, 4xx, no request | 3.2 (`strictOrg`, 409), 3.3 (`canAskDevops` false); server and web tests |
| 8. Old events load; an older runner neither crashes nor gets stuck | 3.1 (optional fields, rule only for 'bootstrap'); shared test that parses stored-shape events of the four kinds without the fields. Runner test: an old runner meets the new field (and an unknown extra field), `DevopsShiftSchema` parses it and the instructions render. |
| 9. Forge on the start page, crew picker, bring-in and tools, never Atlas | 3.3, 3.6; web tests with an agents fixture named Forge |
| 10. Help, page help and assistant pack say "the DevOps engineer" | 2.4 rows 24-28; regenerate the pack; the guard test covers it |
| 11. Guard test | 3.7 |
| 12. PR description lists every Atlas text | table 2.4 |

## 7. Tests to add or extend (builder)

- `apps/server/test/bootstrap.test.ts` covers test-plan items 1-5, including the alias path and "no engineer". For that case, retire the agent or use a workstation without one.
  - Also: the public `POST /api/devops/requests` with kind 'bootstrap' → 400.
  - Also: `buildDevopsShiftStart` for a bootstrap request contains the `bootstrap` field.
- `packages/shared/test/`: schema tests (item 6), the `bootstrap.md` snapshot (item 7), kind tables (item 8) and the guard (item 13).
- `apps/runner/test/quiet-approvals.test.ts`: keeps passing once `bootstrap` is listed. Add a devops test for item 9 (render with the `bootstrap` field, and with an unknown extra field).
- `apps/web/src/test/bootstrap-setup.test.tsx`, `crew-picker.test.tsx`, `bring-in-existing-code.test.tsx` and `settings-tools.test.tsx` cover items 10-12: Forge fixture, no-engineer fixture and the three request states.
- E2E specs: builders do not edit them; the change is recorded for the tester (`aom e2e-change`).
  - `e2e/tests/toolbox.spec.ts:502` and `e2e/tests/bring-in-existing-code.spec.ts:24,187,406,432,443,451,563` assert the literal "Atlas" texts. They must assert the name of the DevOps engineer the fixture computer really has, or "the DevOps engineer" when it has none. The first hiring name is still "Atlas", so the words may read the same there. Build the expected text from the shared word functions, not from literals.
  - `e2e/tests/hygiene.spec.ts:193` checks a real agent name in an artifact: no change.
