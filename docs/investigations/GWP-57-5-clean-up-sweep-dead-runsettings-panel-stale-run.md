# Clean-up sweep: dead RunSettings panel, stale "Run & test" wording, docker leftovers, deferred-dependency hold text

Status: design, 2026-12-05. Base commit `2ed4e760`.

## The question

Four small, independent leftovers from the Environments page move and the Standard trust profile work:

1. `RunSettings` (the "Run and test" panel) is no longer rendered anywhere, but its file also holds the live
   `RunSettingsTechnical`.
2. Code comments still send readers to "Project settings > Run & test", which no longer exists; one USER-GUIDE
   paragraph names a label the Your app card no longer shows.
3. An E2E spec still sets the removed runner policy key `allowDocker`, and the server refuses a whole run status when a
   newer runner reports a Docker switch-off reason the server does not know.
4. When a tool is deferred in a tools-only `env.ensure`, the hold text says an *accepted* repository "was added after
   the Standard profile was accepted".

Each part can be its own commit. Only parts 3(b) and 4 change behaviour.

## Findings

### Part 1: RunSettings

- `apps/web/src/components/runs/RunSettings.tsx` exports `RunSettings` (lines 83-96, Panel "Run and test" with
  `RunStepsCard` and a "Show technical details" disclosure) and `RunSettingsTechnical` (98-371) with the private
  helpers `Row`, `words`, `toRow`, `fromRow` and `PlanView`. All helpers are used only by `RunSettingsTechnical`.
- Importers (grep of `apps/web/src`): `components/environments/YourAppCard.tsx:2` (`RunSettingsTechnical`) and
  `test/runs-ui.test.tsx:9` (`RunSettings`). Nothing else. `useRunSettings` / `useSaveRunSettings` and `RunStepsCard`
  stay (still used by `RunSettingsTechnical`, `RunBranchDialog`, `YourAppCard`).
- `YourAppCard` already wraps `RunSettingsTechnical` in its own `Disclosure summary="Notes for DevOps (technical
  details)" data-testid="run-technical"`, so the Environments page is unaffected by deleting `RunSettings`.
- The four tests in `describe('run and test settings')` (runs-ui.test.tsx ~600-737) render `<RunSettings>` but only
  assert on `RunSettingsTechnical` content (`run-instructions`, `run-plan-*`, `run-docker`, `run-settings-save`,
  `run-settings-problem`, read-only state). None asserts the panel title or the disclosure. So all four cover live
  behaviour and simply switch to `<RunSettingsTechnical>`; there is no panel-layout-only test to drop. Rendering
  `RunSettingsTechnical` directly also removes the `RunStepsCard` mount (and its unrelated fetches) from these tests.
- E2E: `e2e/tests/run-steps.spec.ts:177` uses `run-technical`, which is YourAppCard's test id; unaffected.

### Part 2: stale wording

`grep -rn "Run & test\|Run and test"` over `apps` and `packages` (TypeScript) finds these comment hits; every one is a
comment, no UI string or identifier:

| File:line | Now points at |
| --- | --- |
| apps/server/src/projections/runs.ts:5 | "Run & test settings" -> run settings (Environments > Your app > Notes for DevOps (technical details)) |
| apps/server/src/commands/cards.ts:280 | "project's Run & test setting" -> integration test setting (Environments > Test copies > Tests that run on a test copy) |
| apps/server/src/commands/integration-tests.ts:22 | "the other Run & test settings" -> "the other Environments page settings" |
| apps/server/src/routes/runs.ts:48 | "the Run & test settings of a project" -> "the run settings of a project (Environments page)" |
| packages/shared/src/workflows/schema.ts:175 | "Project settings > Run & test, integration tests" -> "Environments > Test copies, tests that run on a test copy" |
| packages/shared/src/workflows/variant.ts:264 | same as schema.ts |
| packages/shared/src/workflows/builtin/code-v4.ts:6 | "project's Run & test setting" -> "project's integration test setting (Environments > Test copies)" |
| packages/shared/src/runs/plan.ts:251 | "Project settings > Run & test" -> "Environments > Your app > Notes for DevOps (technical details)" |
| packages/shared/src/cards/fields.ts:139 | "project's Run & test setting" -> "project's integration test setting (Environments > Test copies)" |
| packages/shared/src/events/run.ts:12 | "The Run & test settings of a project" -> "The run settings of a project (Environments > Your app > Notes for DevOps)" |
| packages/shared/src/events/run.ts:89 | "BUILD.md or the Run & test settings" -> "BUILD.md or the run settings" |
| apps/web/src/components/runs/RunStepsCard.tsx:44 | "Project settings > Run and test" -> "Environments > Your app: how to start it" |
| apps/web/src/components/runs/IntegrationTestsSettings.tsx:77 | "Project settings > Run and test > Integration tests" -> "Environments > Test copies > Tests that run on a test copy" |
| apps/web/src/lib/builder.ts:67 | "Project settings > Run & test, integration tests" -> "Environments > Test copies, tests that run on a test copy" |

Notes:
- The card lists "runner: builder.ts". There is no hit in `apps/runner/src`; the `builder.ts` with this wording is
  `apps/web/src/lib/builder.ts:67` (the planner found the same). Fix that one.
- RunSettings.tsx (78, 85, 163) goes away with part 1; its `aria-label="Run and test settings"` moves with
  `RunSettingsTechnical` and is a UI string: **keep it unchanged** (constraint: no UI text change).
- Not in scope, leave as they are: `apps/runner/test/run-docker-switches.test.ts` (asserts the text does NOT say
  "Run & test"), the what's-new entries (dated history), `docs/design/*` (historical designs), the test name
  `describe('run and test settings')` (may be renamed to `'run settings (Notes for DevOps)'`, optional).

USER-GUIDE:
- `docs/USER-GUIDE.md:1427` is the Your app card paragraph. It mixes two disclosures: YourAppCard's
  "Notes for DevOps (technical details)" (run instructions, build guide, stop time, Docker, services, saved plans) and
  the per-step "Show technical details" in `RunStepForm.tsx:653` (a step's real command, settings, stop command), which
  still exists. Rewrite it as:

  > **Notes for DevOps (technical details)** keeps what developers set: free-text run instructions ... the path of an
  > env file on the workstation), and the saved plans of each computer. On every step, **Show technical details** shows
  > its real command, settings and stop command. Put secrets in an env file ...

- `USER-GUIDE.md:1691` and `:2427` ("set it on the Environments page under Show technical details", deploy secrets)
  refer to `pages/ProjectEnvironments.tsx:529` "Show technical details (setup file, scripts, what was found)", which is
  still the label. **Do not change them.**
- `packages/shared/src/release/user-guide.ts` only parses the guide; it does not embed this text. No change.
- `docs/guide/guide.html` is generated from USER-GUIDE.md by `docs/guide/assemble-guide.mjs` (no dependencies). Make
  the same edit in guide.html line ~720 (or run `node docs/guide/assemble-guide.mjs` and keep only that paragraph's
  diff; if it rewrites more or fails on a missing figure, hand-edit the paragraph instead). Do not rebuild the PDF.

### Part 3: Docker leftovers

(a) `e2e/combined/specs/d-quiet.spec.ts:61-62`: the comment and `allowDocker: true` inside `policy.extra`. The runner
policy no longer has this key (Docker reachability is now `policy.ceiling.docker` plus the session mode in
`narrowAccess`, `apps/runner/src/policy/gate.ts:281`). The other `allowDocker` occurrences in that spec (226, 233,
267, 339, 372) are Desk grant `access` data, which is current: keep them. Change:

```ts
      extra: {
        hygiene: 'run',
        // the limit for Desk clicks starts without Docker: the limit is what is tested
        ceiling: { docker: false, mountRoots: [], containerEgress: false },
      },
```

(b) The schema. `packages/shared/src/runs/docker.ts`:

```ts
export const RUN_DOCKER_OFF = ['project', 'ceiling', 'docker_none', 'setup'] as const;
export const RunDockerOffSchema = z.enum(RUN_DOCKER_OFF);
export const RunDockerAccessSchema = z.object({
  allowed: z.boolean(),
  off: z.array(RunDockerOffSchema).max(RUN_DOCKER_OFF.length).default([]),
});
```

`RunStatusSchema.docker` (`packages/shared/src/runs/types.ts:208`) uses it, and `run.status`
(`protocol/runner.ts:2245`, `RunStatusSchema.shape`) and `applyRunStatus` (`apps/server/src/commands/runs.ts:1109`,
`safeParse` then `return` on failure) both reject the whole report on an unknown reason. Two traps: the enum, and the
`.max(RUN_DOCKER_OFF.length)` (a newer runner with a fifth reason sends five entries).

The stored value is written as sent (`docker = COALESCE($10::jsonb, docker)`, runs.ts:1137/1149) and read back with
`RunDockerAccessSchema.safeParse(r.docker).data ?? null` (runs.ts:165), so the same schema must accept it there too, or
the DTO would show `docker: null`. The web parses `RunEnvironmentDtoSchema` (types.ts:298) with the same schema.

Consumers of the reason text: `runDockerOffText` / `runDockerLine` (docker.ts:36-45) index `WHAT[k]` and
`RUN_DOCKER_PLACES[k]`; an unknown key gives `"undefined (change it in: undefined)"`. Callers: web `RunPanel.tsx:345`,
runner `runs/manager.ts:1125, 1191`. The runner only ever produces known reasons (`RunDockerOff[]` in
`runs/state.ts`, `docker-local.ts`), so its typing is unaffected.

### Part 4: deferred-dependency hold

`apps/runner/src/toolchain/ensure.ts:645-666` (`finishReport`, tools-only branch):

```ts
const allowed = deferred.length === 0 ? runs.filter((r) => deps.depsAllowed?.(r.remote) === true) : [];
...
for (const run of runs) {
  if (allowed.includes(run)) continue;
  for (... step ...) { deferred.push(item); deferredDeps[item] = run.name; }
}
```

When any tool is deferred, `allowed` is `[]`, so every repository, accepted or not, lands in `deferredDeps`. The
runner (`runner.ts:3393-3412`) passes `(item) => deferredDeps?.[item]` to `heldEnvEnsure`
(`policy/gate.ts:411-431`), which turns any item with a repository into `depsBeyond(repo)`
(`trust-profile.ts:96`: "this repository was added after the Standard profile was accepted, so its installs still
ask"). Wrong for an accepted repository: it is held only because the tool its install needs is still waiting for a yes.
The GWP-30 tester also flagged this in the ledger.

Which installs run, are held or deferred is right and must not change: the item stays in `deferred` (so the yes
replays it). Only its classification and wording change.

## Options compared

Part 3(b), how to let an unknown reason through:

| Option | Pro | Con |
| --- | --- | --- |
| A. `off` items `z.union([RunDockerOffSchema, z.string().max(100)])`, array cap raised to 16 | Known reasons still match the enum first; unknown kept verbatim; one schema for status, storage and DTO | `z.infer` of `off` widens to `string[]`, so the text helpers must take `string` |
| B. `z.preprocess` that drops unknown reasons | Type stays `RunDockerOff[]` | Not "stored as sent"; a `{allowed:false, off:[]}` then shows "reason unknown"; violates the requirement |
| C. `.catch()` on the docker field (unknown -> drop docker) | Report accepted | Loses the whole docker info; not stored as sent |

Recommendation: **A**. Only the `off` items of the docker field are loosened; `allowed` and every other field of
`RunStatusSchema` stay as they are.

Part 4, where to fix:

| Option | Pro | Con |
| --- | --- | --- |
| A. ensure.ts records accepted-but-waiting items in a new map (item -> deferred tools); gate.ts words them | Fix at the source as the card asks; the gate stays pure; the text names the tool | `runner.ts` needs two small edits (destructure, pass the lookup) |
| B. gate.ts checks the repository against `policy.dependencyInstallRepos` itself | No ensure/runner change | `deferredDeps` still wrong (the card asks to fix it there); the gate does not know which tool is deferred without guessing from `left` |

Recommendation: **A**.

## Design

### Part 1 (refactor, no behaviour change)

- New `apps/web/src/components/runs/RunSettingsTechnical.tsx`: move `Row`, `words`, `toRow`, `fromRow`,
  `RunSettingsTechnical` and `PlanView` from RunSettings.tsx **verbatim** (same JSX, strings, test ids,
  `aria-label="Run and test settings"`). Imports: everything RunSettings.tsx imports except `Disclosure`, `Panel` and
  `RunStepsCard` (check with the linter; Biome flags unused imports). Give it a short header comment, e.g.
  "Your app > Notes for DevOps (technical details): run instructions for the project and each repository, the build
  guides, the stop time and Docker opt-in, the declared services and, read-only, each workstation's saved plan."
- `YourAppCard.tsx:2`: `import { RunSettingsTechnical } from '../runs/RunSettingsTechnical.tsx';`
- Delete `RunSettings.tsx` (`git rm`).
- `runs-ui.test.tsx`: import `RunSettingsTechnical` from the new file; replace the four `<RunSettings ...>` with
  `<RunSettingsTechnical ...>`. No assertion changes needed. If a test then fails because it relied on a route of
  `RunStepsCard`, that is a sign it was covering the panel; tell me in the handoff rather than adding routes.

### Part 2 (comments and docs only)

Apply the table above. Wording is free as long as it names the Environments page place; keep each comment's other
content and line length (Biome / the 120-column style). Then the USER-GUIDE.md:1427 rewrite and the guide.html mirror.

### Part 3

(a) The d-quiet edit above.

(b) `packages/shared/src/runs/docker.ts`:

```ts
/** At most this many reasons in one report (room for reasons a newer runner adds). */
const RUN_DOCKER_OFF_MAX = 16;

/** A reason as reported: a known one, or one a newer runner added (kept as sent and shown with a generic line). */
export const RunDockerOffReportedSchema = z.union([RunDockerOffSchema, z.string().max(100)]);

export const RunDockerAccessSchema = z.object({
  allowed: z.boolean(),
  off: z.array(RunDockerOffReportedSchema).max(RUN_DOCKER_OFF_MAX).default([]),
});
export type RunDockerAccess = z.infer<typeof RunDockerAccessSchema>; // off: string[]

const isKnownOff = (k: string): k is RunDockerOff => (RUN_DOCKER_OFF as readonly string[]).includes(k);

/** One reason's words; a reason this version does not know gets a plain line with the reason as sent. */
function offText(k: string): string {
  if (isKnownOff(k)) return `${WHAT[k]} (change it in: ${RUN_DOCKER_PLACES[k]})`;
  const name = k.trim() || 'unnamed';
  return `Docker is switched off ("${name}", a reason this version does not know yet)`;
}

export function runDockerOffText(off: readonly string[]): string {
  return off.map(offText).join('; ');
}
```

`runDockerLine` keeps its body (it calls `runDockerOffText`). Known reasons produce byte-identical text.
`runDockerAccess(projectOn, localOff: readonly RunDockerOff[])` keeps its parameter type; its result
(`RunDockerOff[]`) is assignable to `string[]`. Keep `RunDockerOff`, `RunDockerOffSchema`, `RUN_DOCKER_PLACES` exported
as they are (the runner uses them). Export `RunDockerOffReportedSchema` only if a test needs it (check
`packages/shared/src/index.ts` / `runs/index.ts` re-exports).

No server code change is needed: `applyRunStatus`, the storage and `runToDto` (runs.ts:165) pick the new schema up.
Run `pnpm -r typecheck` (or the repo's typecheck script) to catch any place that typed `docker.off` as
`RunDockerOff[]`; my grep found none outside the runner's own `dockerOff` state, which stays `RunDockerOff[]`.

### Part 4

`apps/runner/src/toolchain/ensure.ts`:

```ts
export type EnsureReport = EnvironmentReport & {
  deferred?: string[];
  /** A12.4: deferred dependency items of repositories NOT accepted at setup -> the repository name. */
  deferredDeps?: Record<string, string>;
  /** A12.4: deferred dependency items of accepted repositories, held only by a deferred tool -> those tools. */
  waitingOnTools?: Record<string, string[]>;
};
```

In `finishReport`:

```ts
const deferredTools = [...deferred]; // before any dependency item is pushed: only tools so far
const deferredDeps: Record<string, string> = {};
const waitingOnTools: Record<string, string[]> = {};
...
for (const run of runs) {
  if (allowed.includes(run)) continue;
  const accepted = deps.depsAllowed?.(run.remote) === true; // true only when a deferred tool emptied `allowed`
  for (...) {
    const item = ...;
    deferred.push(item);
    if (accepted && deferredTools.length) waitingOnTools[item] = deferredTools;
    else deferredDeps[item] = run.name;
  }
}
...
return {
  ...,
  ...(deps.toolsOnly && deferred.length && Object.keys(deferredDeps).length ? { deferredDeps } : {}),
  ...(deps.toolsOnly && deferred.length && Object.keys(waitingOnTools).length ? { waitingOnTools } : {}),
};
```

`apps/runner/src/policy/trust-profile.ts`, next to `depsBeyond`:

```ts
/** Beyond line for an accepted repository's dependency step that waits only for a deferred tool. */
export const waitsOnToolBeyond = (item: string, tools: readonly string[]): string =>
  `${item} is waiting on the deferred tool${tools.length > 1 ? 's' : ''} ${tools.join(', ')}: the repository's installs are accepted and run once ${tools.length > 1 ? 'they are' : 'it is'} installed`;
```

`apps/runner/src/policy/gate.ts` `heldEnvEnsure`: add a fifth optional parameter
`waitsOn?: (item: string) => readonly string[] | undefined` and check it first:

```ts
left.map((x) => {
  const tools = waitsOn?.(x);
  if (tools?.length) return waitsOnToolBeyond(x, tools);
  const repo = policy.dependencyInstallRepos ? depRepoOf?.(x) : undefined;
  return repo ? depsBeyond(repo) : `${x} is a dependency install or a tool without a checksum: not part of the Standard profile`;
})
```

`withBeyond` already drops these lines outside Standard, so Strict summary, detail and command hash stay identical (the
existing "Strict: ... unchanged by the lookup" test must still pass; add `waitsOn` to it).

`apps/runner/src/runner.ts` `ensureToolsOnly` (~3393-3412): destructure the new field too,
`const { deferredDeps, waitingOnTools, ...report } = await this.ensureEnv(...)`, and pass
`(item) => waitingOnTools?.[item]` as the fifth argument. **Trap:** if it is not destructured it leaks into the
`command.result` payload sent to the server (`result: report` at ~3415).

## Risks

- Part 3(b) widens the TypeScript type of `RunDockerAccess.off` to `string[]`; typecheck all packages. The runtime
  change is only "more accepted". Older runners and known reasons: unchanged texts (existing
  `run-docker-switches.test.ts` asserts them).
- Part 4 touches `runner.ts`, which GWP-66 also edits (elsewhere in the file); a two-line edit, low merge risk.
- Part 1: the moved component must be byte-identical apart from the file; review with `git diff -M`.
- Server tests (`apps/server/test/runs.test.ts`) need the local Postgres test DB (`aom_test` on 5433), like every
  server suite.

## Acceptance criteria mapping

| Criterion | Design |
| --- | --- |
| RunSettings.tsx gone, nothing imports it | Part 1: delete; YourAppCard and the test point at RunSettingsTechnical.tsx. `grep -rn "runs/RunSettings.tsx\|<RunSettings " apps` is empty |
| RunSettingsTechnical in its own file, Your app card unchanged | Part 1: verbatim move; YourAppCard only changes its import |
| runs-ui.test.tsx covers RunSettingsTechnical, web suite passes | Part 1: the four tests render RunSettingsTechnical; `pnpm --filter web test` |
| No "Run & test" comment in the named files; UI strings and ids unchanged | Part 2 table; `grep -rn "Run & test\|Run and test" apps/*/src packages/shared/src` leaves only the moved `aria-label` UI string |
| USER-GUIDE says "Notes for DevOps (technical details)" | Part 2: line 1427 rewrite (+ guide.html); 1691/2427 stay (other, still-valid label); user-guide.ts has no copy |
| d-quiet no longer sets allowDocker, spec passes | Part 3(a); the spec run is for the tester |
| Server test: unknown reason accepted, stored as sent, generic non-empty line | Part 3(b) + new test in `apps/server/test/runs.test.ts`, "what the runner reports": `status(env.id, 'starting', { docker: { allowed: false, off: ['project', 'rootless_only'] } })`; assert `(await envRow(env.id)).docker` equals that object, `GET /api/runs/:id` `environment.docker.off` is `['project', 'rootless_only']`, and `runDockerLine(environment.docker)` contains `rootless_only` and the known project text |
| Known reasons accepted and shown as before | Existing `apps/runner/test/run-docker-switches.test.ts` unchanged and green; new shared test in `packages/shared/test/runs.test.ts` (or a new `run-docker.test.ts`): `runDockerOffText(['zz'])` non-empty, contains `zz`, no `undefined`; `runDockerOffText([''])` non-empty; `RunStatusSchema.safeParse({... docker: {allowed:false, off:['zz']}})` succeeds; known-only text equals the old format |
| Deferred tool + accepted repo: not in deferredDeps, hold names the tool | Part 4; extend `toolchain-ensure.test.ts` "a deferred tool defers every dependency step, even an allowed one": `expect(r.deferredDeps).toBeUndefined()`, `expect(r.waitingOnTools?.['pnpm install']?.some((t) => /pnpm/i.test(t))).toBe(true)`; add in `trust-deps-repos.test.ts` a `heldEnvEnsure(standard with list, env(), ['pnpm install (a)', 'pnpm'], repoOf, (i) => i === 'pnpm install (a)' ? ['pnpm'] : undefined)` case: detail contains `waiting on the deferred tool pnpm`, does not contain `added after the Standard profile was accepted` |
| Repo outside the list keeps the old text | Existing tests "runs the allowed repository, defers the other and names its repository" (`deferredDeps` = `{'pnpm install (web)': 'web'}`) and "Standard with the list: a deferred dependency names its repository" stay green; optionally a two-repo case with a deferred tool where only `app` is accepted: `app` in `waitingOnTools`, `web` in `deferredDeps` |
| Typecheck, lint, unit tests of web, server, runner, shared | Run per package; d-quiet E2E left to the tester |
