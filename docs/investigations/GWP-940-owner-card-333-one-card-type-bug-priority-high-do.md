# A failed test copy blames Docker and fills the board (design)

Base branch: `release/guildwise2.0` (base commit e592b3b62). Display-only fix: how a test copy starts, the Docker
modes and the Docker policy do not change.

## The question

After a test copy (run environment) fails, the person sees:

1. A Docker line that blames Docker even when the project uses none. Example: `Docker: not allowed: the project switch
   "Branch code may use Docker" is off (change it in: ...); the computer has no Docker (Docker mode "none") (change it
   in: \`guildwise-runner-uat setup --docker <mode>\` on the computer)`.
2. One board entry per try. Eight tries of coffee-corner@main give eight panels, and the board scrolls off the screen.
3. A DevOps routine clean-up report that says `no Docker daemon was found on this computer` on a computer that was set
   up without Docker on purpose.

## Findings

### F1. The Docker line is shown whenever the runner reported a decision

- `packages/shared/src/runs/docker.ts` `runDockerLine(d, cmd)` returns a line whenever `d` (the `docker` field of the
  DTO) exists. The runner reports `docker` for every environment (`dockerOf(env)` in
  `apps/runner/src/runs/manager.ts:235`, sent in every `run.status`). So every panel of a runner newer than that field
  shows the line, whether or not anything uses Docker.
- `RunPanel.tsx:119-124` builds the line and a help line; `RunPanel.tsx:419-431` renders it (`data-testid="run-docker"`).
- `runDockerPlaces().docker_none` is `` `${cmd('setup --docker <mode>')}` on the computer``. The `<mode>` placeholder is
  part of the sub-command, so it shows even when the computer's own command is known.
- Nothing in `RunEnvironmentDto` says whether the run's plan uses Docker:
  - `run_environments` stores `plan_id`/`plan_version` only for a replay of a saved plan. A **test plan** (Test these
    steps, and the new-project starter copy in `apps/server/src/bootstrap/engine.ts:265`, which is the coffee-corner
    case) gets a fresh `planId` that is never stored (`startRunIn`, `runs.ts:680-690`, inserts `plan_id = null`). A
    DevOps run has no plan until `aom run ready` (`applyRunPlanSaved`, `runs.ts:1421`).
  - The web only sees `servicesStatus[].sandbox === 'docker'` for services that did run with Docker.
- The runner decides refusals in `checkDocker(env, cmd, flagged)` (`manager.ts:1458`, called for a plan step at l.1017,
  an `aom run step` at l.1870 and a service at l.2301). The refusal is a thrown text. The server can only see it inside
  free text (`last_error` / the DevOps summary), so "failed because of Docker" cannot be read reliably today.
- Existing pieces to reuse: `RunServiceSchema.docker` (plan flag, `plan.ts:67`), `normalizePlanDocker`
  (`templates.ts:729`), and the runner's private `isDockerCommand` (`manager.ts:231`). There is a second docker-command
  check in `packages/shared/src/testing/suite-batches.ts`, which is not touched here.
- The runner also uses `runDockerLine` / `runDockerOffText` in the text it gives the DevOps agent (`info`, l.1397, and
  the refusal, l.1463). For an agent, a setup command is useful and correct.

### F2. Why the board fills up

- `RunList` (`RunPanel.tsx:525`) renders one `RunPanel` per environment. It has no grouping.
- `listRuns` (`apps/server/src/commands/runs.ts:208`, live mode, used by every web list) returns live runs plus
  **failed manual runs that are not dismissed and are less than 14 days old**, ordered by `created_at DESC LIMIT 100`.
- `retryRun` (`runs.ts:272`) already dismisses the old run, so a Try again *from a RunPanel* does not add an entry. The
  eight entries come from the other ways to start the same thing again, which never dismiss the failed one:
  - the new-project starter copy (`bootstrap/engine.ts:265`) and its step attempts,
  - Test these steps (`RunTestPanel` → `testRunPlan`, `run-plans.ts:403`), also used by RunStepsCard and ScanReview,
  - Run a branch (`RunBranchDialog` → `useStartRun`),
  - the copy-address Try again (`routes/copy-addresses.ts:55`, which goes through `retryRun`).
- Because `retryRun` dismisses the old try, a retried try can no longer be reached. Point 3 ("the old try is still
  reachable through the group's older tries") asks for the opposite.
- A retry of a try (origin `try`/`try_keep`) starts with origin `branch` (`retryRun` calls `startRun` without
  `testPlan`). So `origin` must not be part of the grouping key, or the first try and its retries would form two
  groups.
- `run_environments.branch_key` (sha1 of the sorted `repoId:branch` list) already exists on the server.
- No web list asks for `live=false`, so stopped runs never reach a list. The ended runs in lists are `failed` (manual,
  or a stop time-out).

### F3. The clean-up report text

- The DevOps routine clean-up (hygiene) shift calls `hygieneContainers` (`apps/runner/src/shifts/supervisor.ts:6776`).
  When `dockerGate()` is null it returns `{ skipped: this.deps.dockerUnavailable?.() ?? ... }`.
- `dockerUnavailable` is `Runner.dockerUnavailableReason()` (`apps/runner/src/runner.ts:6168`). When the ceiling is on
  and `daemonSocket(policy)` is null, it returns `'no Docker daemon was found on this computer'`. `daemonSocket` returns
  null for Docker mode `none` (`policy/docker-env.ts:58-66`), so a computer set up without Docker on purpose gets the
  daemon text.
- The summary is built at `supervisor.ts:6741`: `Containers: removed 0, 0 listed on the Desk (no Docker daemon was
  found on this computer).` The server ignores a skipped scan (`commands/hygiene.ts:1056`).
- The same reason also reaches the DevOps guard (`devops/guard.ts:2455`), the outside-run decision
  (`supervisor.ts:3307`) and the Development environment "Docker daemon" check (`runner.ts:4677`).
- With a mode that expects a daemon (`rootless`/`shared`/`host`) and the daemon down, `daemonSocket` still returns a
  path. The scan then fails with `container scan failed: <connect error>`. With `shared` and no `dockerHost`, the
  daemon text is used.

## Options compared

### Where "does this run need Docker" comes from

| Option | Covers test plans / starter copy | Covers DevOps runs | Refusals | Cost |
|---|---|---|---|---|
| A. Web reads the saved plan (`useRunPlanOverview`) | no (test plans are not saved) | only after ready | no | small, wrong for the reported case |
| B. Server joins `run_plans` by `plan_id` in `ENV_SQL` | no | after ready | no | small, wrong for the reported case |
| C. Server stores the Docker parts of the plan at start and at plan save; runner reports a refusal as a field | yes | yes (after ready; refusal at once) | yes, structured | one migration, one optional `run.status` field |
| D. Runner reports every Docker part in `run.status` | yes | yes | yes | runner protocol grows; an older runner says nothing |

**Recommendation: C.** It is exact for the reported case (starter and test plans, where the server holds the plan at
start). DevOps runs are covered once the plan is saved. A refusal is structured, so no text matching is needed. An
older runner degrades safely: no refusal field, and the plan parts still come from the server.

### Grouping and Try again

| Option | Notes |
|---|---|
| G1. Server returns groups | changes the list API and every caller; too wide |
| G2. **Client groups in `RunList`** by a pure shared helper; server keeps the old tries (stop dismissing on retry) and gets one batch dismiss | one place, all five screens get it, a reload keeps a dismissed group gone |

**Recommendation: G2.**

### How the rules fit together

Requirement 3/AC6 ("a live run is its own entry, never folded into a group") and requirement 4/AC8 ("Try again
replaces the failed entry; the number of entries does not grow") only fit together one way:

- Each live run is always a top-level entry with its full panel.
- The ended tries of the same key are **attached to the newest live run of that key**. They appear under its panel as
  "Tried N times · Show the earlier tries". They are not a separate entry next to it.
- With no live run of the key, the ended tries form one entry: the newest ended run, plus the count and the earlier
  tries.

So a Try again turns "failed (Tried 3 times)" into "starting (Tried 4 times)" in the same place, and then into
"failed (Tried 4 times)". The live run is never hidden or folded.

## Design

### 1. Shared: `packages/shared/src/runs/docker.ts`

Keep `runDockerLine`, `runDockerOffText`, `runDockerPlaces` and `runDockerAccess` exactly as they are. The runner's
agent text stays correct and unchanged. Add:

```ts
export const RunDockerPartSchema = z.object({ kind: z.enum(['step', 'service']), name: z.string().min(1).max(120) });
export type RunDockerPart = z.infer<typeof RunDockerPartSchema>;

const DOCKER_CMDS = new Set(['docker', 'docker-compose', 'podman', 'podman-compose']);
const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
/** Moved here from the runner (manager.ts) so the server and the runner agree. */
export function isDockerCommand(cmd: readonly string[]): boolean {
  const b = base(cmd[0] ?? '');
  return DOCKER_CMDS.has(b) || (b === 'docker' && cmd[1] === 'compose');
}

/** The steps and services of a plan that use Docker, by their plain name (label, else name). At most 40. */
export function planDockerParts(plan: Pick<RunPlan, 'setup' | 'services'>): RunDockerPart[] { ... }
// step: isDockerCommand(st.cmd); service: sv.docker || isDockerCommand(sv.cmd)

export type RunDockerNotice = {
  tone: 'muted' | 'warning';
  text: string; // plain words, never a command, never '<...>'
  action: { kind: 'project' | 'computer'; label: string } | null;
};

/**
 * The run panel's Docker line, or null when Docker does not matter for this run (nothing uses it and nothing was
 * refused).
 */
export function runDockerNotice(i: {
  docker: RunDockerAccess | null;
  use: readonly RunDockerPart[];       // dto.dockerUse ∪ services with sandbox 'docker'
  refused: RunDockerPart | null;       // dto.dockerRefused
  computer: string;                    // workstationName
}): RunDockerNotice | null
```

Rules for `runDockerNotice`:

- `use` is empty and `refused` is null → `null`. This is AC1: no line at all, not grey, not collapsed.
- The part named is `refused ?? use[0]`, worded `the service "web"` or `the step "Start the database"`. When more parts
  use Docker, add ` and N more`.
- `docker?.allowed` and nothing refused → muted: `Docker: the service "db" runs with Docker, outside the private
  space.`, no action.
- Not allowed (or `docker` is null while something was refused) → warning: `<Part> needs Docker, but <reason>.` The
  action comes from the first known reason, in the order project → ceiling → docker_none → setup → unknown:

| reason | text | action |
|---|---|---|
| project | Docker is off for this project | `project`: Turn on "Branch code may use Docker" in the project settings |
| ceiling | Docker is not allowed on {computer} | `computer`: Allow Docker on {computer} |
| docker_none | {computer} was set up without Docker | `computer`: Set up Docker on {computer} |
| setup | {computer} has not finished setup | `computer`: Finish setting up {computer} |
| unknown / none given | Docker is switched off on {computer} | `computer`: Open {computer} |

- Exactly one action. Fixing it makes the next try show the next reason, if there is one.
- The word lists live in this file next to `WHAT`, so the runner and the web do not drift apart.

### 2. Shared DTO and status (`packages/shared/src/runs/types.ts`)

- `RunStatusSchema`: `dockerRefused: RunDockerPartSchema.optional()`. An older server strips it.
- `RunEnvironmentDtoSchema`:
  - `dockerUse: z.array(RunDockerPartSchema).max(40).default([])`
  - `dockerRefused: RunDockerPartSchema.nullable().default(null)`
- New `DismissRunsRequestSchema = z.object({ ids: z.array(z.uuid()).min(1).max(100) })`.
- Export the new items from the shared index, as `runDockerLine` is exported today.

### 3. Runner (`apps/runner/src/runs/manager.ts`, `runs/state.ts`)

- Import `isDockerCommand` from `@aom/shared` and delete the private copy (l.226-232). `usedDocker`, `launchKind`
  (l.1520) and the checks (l.1610) keep their behaviour.
- `checkDocker(env, cmd, flagged, part: RunDockerPart)`: just before the throw, set `env.dockerRefused = part` (first
  refusal wins) and `this.save(env)`. Callers: l.1017 `{ kind: 'step', name: st.label ?? st.name }`, l.1870
  `{ kind: 'step', name: p.name }`, l.2301 `{ kind: 'service', name: def.label ?? def.name }`.
- `EnvState` gets `dockerRefused?: RunDockerPart`. `status()` (≈l.1240) adds
  `...(env.dockerRefused ? { dockerRefused: env.dockerRefused } : {})`.
- Leave `info()` and the refusal text untouched. They are agent-facing and keep the runner command.

### 4. Server

- Migration `apps/server/migrations/<next>_run_env_docker_use.sql` (the latest now is 3086; take the next free number
  at build time):
  `ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS docker_use jsonb, ADD COLUMN IF NOT EXISTS docker_refused jsonb;`
- `startRunIn` (`runs.ts` ≈l.711): when `replay` is set, store `docker_use = planDockerParts(replay.plan)` in the
  INSERT.
- `applyRunPlanSaved` (l.1421): set `docker_use = planDockerParts(plan)`.
- `applyRunStatus` (l.1259 area): `docker_refused = COALESCE(docker_refused, $n::jsonb)` from `msg.dockerRefused`.
- `toDto`: `dockerUse` (parse with `safeParse`, default `[]`) and `dockerRefused`.
- `retryRun`: **stop setting `dismissed_at`** on the old run. It stays in the list and the web attaches it to the new
  try. Update the server test `runs-visible.test.ts` "Try again starts the same selection anew and dismisses the failed
  one": the old one is kept, undismissed, with the same `branch_key` and workstation.
- `listRuns`: order live runs first so that ended tries can never push a live run out of `LIMIT 100`:
  `ORDER BY (e.state NOT IN ('stopped','failed')) DESC, e.created_at DESC, e.id`. The web sorts the entries itself.
- New `dismissRuns(ctx, user, ids)` plus the route `POST /api/runs/dismiss` with body `DismissRunsRequestSchema`:
  - one `withAppendTx`; `loadEnv(tx, user.id, id, true)` and `mayManage` for each id;
  - any id that is not `failed`/`stopped` → `conflict('still_running')`, and nothing is dismissed;
  - then `UPDATE ... SET dismissed_at = COALESCE(dismissed_at, $2) WHERE id = ANY($1)`, and `runChanged` for each id.
  - The server only dismisses the ids it is sent. The client sends only the ended members of one group (AC: only that
    group; a live run is never dismissed).

### 5. Web

`apps/web/src/api/queries/runs.ts`: add `useDismissRuns()`, which posts `{ ids }` to `/runs/dismiss` and invalidates
`['runs']`. `useRetryRun` and `useRestartRun` do not change.

New pure helper `apps/web/src/components/runs/runGroups.ts`, unit-tested:

```ts
export const runGroupKey = (e: RunEnvironmentDto) =>
  [e.workstationId, e.purpose, e.cardId ?? '',
   e.sources.map((s) => `${s.repoId}:${s.branch}`).sort().join('|')].join('#');

export type RunEntry = { env: RunEnvironmentDto; older: RunEnvironmentDto[] }; // older: ended, newest first

export function groupRuns(envs: RunEnvironmentDto[]): RunEntry[]
```

How `groupRuns` works:

- Split by key.
- Each live run (`isLiveRunState`) is an entry with `older: []`.
- The ended runs of the key go into the `older` of the newest live run of that key. With no live run of the key, the
  newest ended run is the entry and the rest are its `older`.
- Sort the entries by `env.createdAt` descending.
- Use `origin` for display only, never in the key (see F2).
- Sources are compared by `repoId:branch`, so "coffee-corner@main" on another computer, or as another purpose or card,
  is a separate group (AC7).

`RunPanel.tsx`:

- Remove the old Docker line code: `RUNNER_COMMAND_OFF`, `dockerLine`, `dockerHelp`, the `useWorkstationCli` call if
  nothing else uses it, and the `runDockerLine` import.
- Replace it with `runDockerNotice({ docker: env.docker, use: [...env.dockerUse, ...servicesStatus.filter(s =>
  s.sandbox === 'docker').map(s => ({ kind: 'service', name: s.name }))] (deduped), refused: env.dockerRefused,
  computer: env.workstationName })`.
- Render it only when it is not null. Keep `data-testid="run-docker"`, with muted or warning tone and the action as a
  `<Link data-testid="run-docker-action">`:
  - project → `/p/${env.projectKey}/environments#run-technical`. Add `id="run-technical"` on the technical-details
    Disclosure in `YourAppCard.tsx` (≈l.74). Check that `ProjectEnvironments.tsx:138` scrolls to, and opens, an anchor
    that is not in its list, or add it there. If that cannot be done, use the existing `#start-steps`.
  - computer → `/settings/computers?open=${env.workstationId}#computer-${env.workstationId}`, the same form the Desk
    uses.
- New optional prop `older?: RunEnvironmentDto[]`. When it is not empty:
  - The title shows `<Badge data-testid="run-tries">Tried {older.length + 1} times</Badge>`.
  - The head's Dismiss (when `env.canDismiss`) calls `useDismissRuns` with `[env.id, ...older ids with canDismiss]`.
  - Below the content, a `Disclosure` (from `ui.tsx`, already used by TestCopiesCard): "Show the {n} earlier tries"
    (`data-testid="run-older"`). It contains a compact list, one row per try (`data-testid="run-older-item"`): state
    badge, "Failed 3 min ago", and the first line of `failureReason ?? lastError`, clamped to 2 lines with
    `[overflow-wrap:anywhere]`. A "Details" toggle renders that try's full `RunPanel` in place, one open at a time.
  - Under a live head, the Disclosure also has a "Dismiss the earlier tries" button. It sends only the `older` ids, so
    the live run itself can never be dismissed.
- `RunList`: `groupRuns(envs).map((g) => <RunPanel key={g.env.id} env={g.env} older={g.older} showProject=... />)`.

`TestCopiesCard.tsx`:

- The "Failed" chip counts only entries whose head is failed: `groupRuns(all).filter((g) => g.env.state ===
  'failed')`. An old failed try under a healthy new one no longer turns the chip red.
- The "Show the N environments" summary counts entries, not rows.

Board, CardDetail (CardRuns), WorkstationCard and TestCopiesCard all go through `RunList`, so they need no other
change. `RunTestPanel` shows only its own latest `envId`, so it already replaces the failed try in place. Its older
tries show up grouped on the Board and the other lists.

Mobile: the title row already uses `flex-wrap`. The badge and the older rows must wrap (`min-w-0`, no fixed widths).
At 375 px, one grouped entry replaces eight panels. Dark theme: use the existing tokens only (`text-muted`,
`text-warning`, `Badge` tones, `bg-sunken`).

### 6. DevOps clean-up report (runner)

- `runner.ts` `dockerUnavailableReason()`: after the ceiling check, when `policy.docker === 'none'`, return
  `'this computer was set up without Docker (Docker mode "none")'` and not the daemon text. This wording is true in
  every place that uses it: the guard, the outside-run decision and the environment check. It never says a daemon is
  missing. Keep `'no Docker daemon was found on this computer'` for a mode that expects a daemon but has no socket.
- Add a new dep `dockerSetUpWithout?: () => boolean` to `Supervisor` (runner.ts passes
  `() => this.authority.policy().docker === 'none'`). In `hygieneContainers`, when there is no gate and
  `dockerSetUpWithout()` is true, return `undefined`. The report then has no containers section and no Docker sentence
  (summary = `run.summary`, l.6741). The server already accepts a missing `containers`.
- Ceiling off stays as it is: "Docker is off on this computer (the limit ...)". It is not a daemon complaint.
- A mode that expects a daemon stays as it is: the daemon text, or `container scan failed: ...` when the socket does
  not answer. Optional: have the scan failure say "the Docker daemon at <socket> is not running" by reusing the
  `pingDockerDaemon` cause. Not required.

## Acceptance criteria → design → test

| AC | Design | Test (builder writes) |
|---|---|---|
| 1 no line without Docker | `runDockerNotice` returns null for empty use and no refusal | shared `run-docker.test.ts`: Astro case `{docker:{allowed:false,off:['project','docker_none']}, use:[], refused:null}` → null; web `RunPanel` test: failed env, `dockerUse: []` → `queryByTestId('run-docker')` is null |
| 2 names the part, one action, right link | notice text plus action table; RunPanel link | shared: service part with `off:['project']` → text contains `the service "db"` and `action.kind === 'project'`; `docker_none` → `computer`; refused step → line shown. web: link `href` is `/p/KEY/environments#run-technical` or `/settings/computers?open=<id>#computer-<id>` |
| 3 no placeholder | the notice never uses `runDockerPlaces` | shared: for every known reason and an unknown one, the text does not match `/<[^>]+>/` or `` /`/ ``; web: `run-docker` text does not contain `<mode>` or `setup --` |
| 4 eight tries → one entry, Tried 8 times, seven older | `groupRuns` + RunPanel `older` | web: 8 failed `coffee-corner@main` envs with the same ws and purpose → one `run-<id>` of the newest, `run-tries` says "Tried 8 times", open `run-older` → 7 `run-older-item` |
| 5 Dismiss removes the group and stays gone | `useDismissRuns` + `POST /api/runs/dismiss` + `dismissed_at` | web: the click posts all 8 ids; server test: `dismissRuns` sets `dismissed_at` on all of them, `listRuns` no longer returns them, a live id in the batch → 409 and nothing dismissed, another branch's run is untouched |
| 6 live run is its own entry | `groupRuns` rule | web: 3 failed + 1 live, same key → live panel rendered in full with `Tried 4 times`, the live id has its own `run-<id>`, no Dismiss on it; `groupRuns` unit |
| 7 different branch/purpose/computer not grouped | key | `groupRuns` unit: vary each of branch, purpose, workstation, card → separate entries |
| 8 Try again does not grow the list | retry keeps the old run; grouping attaches it | web: list [failed A] → after the retry the list is [live B, failed A] → one entry; server test updated (old run kept, undismissed) |
| 9 clean-up report | `dockerUnavailableReason` + `dockerSetUpWithout` | runner supervisor test (with the hygiene shift helpers): mode none → report `containers` undefined and summary without "Docker daemon"; mode that expects Docker, no gate → summary contains `no Docker daemon was found on this computer`; a unit test for `dockerUnavailableReason` (or extract it as a pure function taking the policy) |
| 10 375/1280, light/dark | wrap classes and tokens | manual / UAT (tester); the component test checks only one entry renders |
| 11 tests pass | — | `packages/shared/test/run-docker.test.ts` (existing cases for `runDockerLine` stay green, since it does not change), `apps/web/src/test/runs-ui.test.tsx` |

## Risks and traps

- **Existing web unit tests** in `apps/web/src/test/runs-ui.test.tsx` l.160-220 assert the old line (`Docker:
  allowed`, the `setup --ceiling-docker on` command, `run-docker-help`, `<mode>`). The builder rewrites them to the new
  rules. Those envs have no `dockerUse`, so they would now show no line; give them `dockerUse` where a line is
  expected.
- **E2E spec** `e2e/tests/runner-command.spec.ts` (the test "AC1/AC2/AC4: the Docker line of a test copy names the
  setup command ...", ≈l.364-411) asserts the runner command inside `run-docker`. This goes away by design. It is
  recorded for the tester (`aom e2e-change`); the builder must not edit it.
- **`run-docker` test id clash**: `RunSettingsTechnical.tsx:207` also uses `data-testid="run-docker"` (the project
  switch). They are on different pages, so leave it alone.
- **`retryRun` no longer dismisses.** The copy-address Try again (`routes/copy-addresses.ts`) goes through it too, so
  the starter's old try now stays in lists (grouped) for up to 14 days. This is intended. The `LIMIT 100` ordering
  change keeps live runs in the list.
- **The runner protocol** gets one optional field. Older runners send no `dockerRefused`, and then the plan parts
  alone decide. Older servers strip the field.
- **DevOps runs before `aom run ready`**: `dockerUse` is empty until the plan is saved. A refusal still shows the line
  at once through `dockerRefused`. A DevOps run that fails without a plan and without a refusal shows no line. That is
  correct, because Docker was not the cause.
- **Do not key by `origin`**: a retry of a try starts with origin `branch`.
- **Not in scope but related**: `apps/web/src/pages/project/ProjectWhereItRuns.tsx` lists runs as rows of its own (not
  `RunList`). If it also grows with tries, apply `groupRuns` heads there in the same way, or leave a backlog
  suggestion.
- **Tests not to run**: the builder runs unit suites only (shared, web, runner and the server tests the project runs
  as unit tests). The E2E specs are left for the tester.
