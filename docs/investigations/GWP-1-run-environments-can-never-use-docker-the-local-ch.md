# GWP-1: run environments can never use Docker (the local check reads a policy key that nothing sets)

## Question

A run step such as `docker compose up` is refused on every workstation, even after the owner turns on the project
switch "Branch code may use Docker". Why does this happen, and what is the smallest correct fix? The fix must keep both
switches (project AND workstation), name the switch that is off, and remove the dead policy key.

## Findings

### Root cause

- `apps/runner/src/runner.ts:1049` builds the `RunManager` with
  `localAllowDocker: () => pol.allowDocker && !setupPending(pol)`.
- `apps/runner/src/runs/manager.ts:339` stores `allowDocker: p.allowDocker && (this.deps.localAllowDocker?.() ?? false)`
  on the environment when `run.start` arrives. `checkDocker` (`manager.ts:1161`) refuses every Docker command when the
  value is false.
- `policy.allowDocker` (`apps/runner/src/policy/schema.ts:190-191`, default `false`) is never written. No CLI command,
  setup step, approvals-page action or installer sets it, and the runner's own comment (`runner.ts:1095-1096`) calls it
  "R18-L, set by nothing". The AND is therefore always false, and the project switch can never take effect.

### Who reads the policy key today

| Reader | What it does | Effect of removing the key |
|---|---|---|
| `runner.ts:1051` (`localAllowDocker`) | run environments | the bug: replaced by the new local check |
| `policy/gate.ts:231` (`narrowAccess`, route `direct`) | Docker for chat, release prep and the unboxed DevOps fallback: needs `access.allowDocker && ceiling.docker && policy.allowDocker` | always false in production today; becomes `docker === 'proxy'`, so `direct` never gets Docker. **No change in production behaviour** |
| `policy/gate.ts:275` (env.ensure held detail), `gate.ts:510-520` (devops.task held detail), `beyondCeiling` (`gate.ts:244`) | indirect, through `narrowAccess` | same as above, nothing to change except the comment at `gate.ts:219-223` |
| `window/api.ts:323` row "Containers for shifts" | shows the key on the local approvals page | remove the row (it always said "No") |
| `schema.ts:190-191` | definition | delete |

All the other `allowDocker` hits are **different fields** and must not be touched: the DevOps access object
(`access.allowDocker` in `devops/*`, `chat/chat.ts`, `shifts/supervisor.ts`, `adapters/types.ts`, `aom-cli.ts:2101`,
`window/server.ts:65`, `runner.ts:3694/3853`), the server's `run.start.allowDocker` (`RunStartPayloadSchema`), the
project's `run_settings.allowDocker` (`RunSettingsSchema` in `packages/shared/src/runs/plan.ts:269`) and
`EnvState.allowDocker` (`runs/state.ts:82`).

### The local switch to use

- `policy.ceiling.docker` (`schema.ts:232`, default `true`) is the switch the DevOps Docker gate already uses
  (`runner.ts:1097`, gate-fixes-1 F3). It is set by `setup --ceiling-docker on|off` (`setup/command.ts:46`, setup screen
  row 10a) and by the approvals page ("The most DevOps may get" > "Docker", `window/static/window.js:407`, change action
  `ceiling.set`).
- The workstation's Docker mode is `policy.docker` (`'rootless' | 'host' | 'shared' | 'none'`, `schema.ts:131`, the
  same values as `setup/options.ts` `DockerMode`). With `none`, `applyDockerEnv` removes `DOCKER_HOST`
  (`policy/docker-env.ts:31-32`), so a Docker step cannot reach any daemon. Run steps copy `process.env` when they run
  outside the sandbox (`manager.ts` `baseEnv(false)`), so with the other modes they reach the daemon the policy names.
- "Setup done" is `!setupPending(policy)` (`gate.ts:50`, `policy.setupDone`).

### Sealed policies keep loading

- The seal is an HMAC over `JSON.stringify` of the **raw file object** without `integrity` (`policy/integrity.ts:97-128`).
  It is checked before parsing, so a file that still contains `"allowDocker": false` keeps its valid seal.
- `PolicySchema` is a plain `z.object` (it strips unknown keys; the file header says "unknown fields are dropped"). Once
  the key is gone from the schema, `PolicyStore.read()` parses the old file without error and the key is ignored.
- Every write goes through `PolicySchema.parse` (`store.ts:193, 210`) and then re-seals, so the key is dropped on the
  next write. `devops.sudo` was removed the same way in 1.10.0 (`schema.ts:88-89`). **No migration code is needed**; a
  test proves it.

### The web app does not show a Docker line today

- The line `Docker: allowed … / not allowed` exists only in the runner's `info()` text (`manager.ts:1100`), which the
  DevOps engineer reads through `aom run`.
- `RunEnvironmentDto` (`packages/shared/src/runs/types.ts:250`) carries nothing about Docker. `RunStatusSchema` (the
  runner's `run.status`) carries nothing about it either, and `run_environments` has no column for it. The only Docker
  marks in the web app are the per-service badge "Docker: outside the sandbox" (`RunPanel.tsx:280-288`, from
  `servicesStatus[].sandbox`) and the project-level `AllowDockerHint` (`RunStepsCard.tsx:609`).
- Requirement 3 and acceptance criterion 5 therefore need a small data path: runner → `run.status` → server column →
  DTO → `RunPanel`. Only the runner knows the local side, and Docker access is fixed when `run.start` arrives, so it
  must be reported. The server cannot work it out.

## Options

### Local check

| Option | Verdict |
|---|---|
| A. `ceiling.docker && docker !== 'none' && setupDone`, decided at `run.start` (as today) | **Chosen.** This is the card's rule, it reuses the existing switch, and it keeps today's lifecycle: a change takes effect for the next environment, and also on Restart because the environment keeps its decision |
| B. Option A, plus a check of the local side again at every Docker step | Closing the ceiling would act at once, but the reported line and the decision could then disagree. Not asked for. Left out |
| C. A new local setting just for run environments | Ruled out by the card's constraints |

### The `direct` DevOps route after the key is gone

| Option | Verdict |
|---|---|
| A. `direct` never gets Docker (`docker === 'proxy'` in `narrowAccess`) | **Chosen.** It is exactly today's production behaviour, because the key was always false |
| B. `direct` follows `ceiling.docker` like `proxy` does | This would give chat, release prep and the unboxed fallback the real daemon. It widens access: ruled out |

### Carrying "which switch is off" to the web

| Option | Verdict |
|---|---|
| A. New optional `docker` object on `RunStatus`, stored in a new nullable `run_environments.docker jsonb` column, exposed as `RunEnvironmentDto.docker` | **Chosen.** Explicit, works with older runners (field absent → `null` → no line) and with an older server (unknown field dropped by `z.object`) |
| B. Put the text into `activity` or `lastError` | It gets overwritten, and it is the wrong meaning: ruled out |
| C. Let the server compute it from `run_settings` | The server does not know the local side, and the project switch may change after the start: ruled out |

## Recommendation and design

### 1. Shared: the vocabulary and the words, `packages/shared/src/runs/docker.ts` (new; export from `runs/index.ts`)

One source for the reasons and the sentences, used by the runner (line and refusal) and the web (panel line), so the
words cannot drift apart.

```ts
export const RUN_DOCKER_OFF = ['project', 'ceiling', 'docker_none', 'setup'] as const;
export const RunDockerOffSchema = z.enum(RUN_DOCKER_OFF);
export type RunDockerOff = z.infer<typeof RunDockerOffSchema>;

/** Whether this environment's docker/compose steps may run (outside the sandbox), and if not, every switch that is off. */
export const RunDockerAccessSchema = z.object({
  allowed: z.boolean(),
  off: z.array(RunDockerOffSchema).max(RUN_DOCKER_OFF.length).default([]),
});
export type RunDockerAccess = z.infer<typeof RunDockerAccessSchema>;

/** Where each switch is changed. */
export const RUN_DOCKER_PLACES: Record<RunDockerOff, string> = {
  project: 'Project settings > Run & test > "Branch code may use Docker"',
  ceiling: 'Approvals on this computer > "The most DevOps may get" > "Docker", or `guildwise-runner setup --ceiling-docker on`',
  docker_none: '`guildwise-runner setup --docker <mode>` on the workstation',
  setup: 'finish `guildwise-runner setup` on the workstation',
};
const WHAT: Record<RunDockerOff, string> = {
  project: 'the project switch "Branch code may use Docker" is off',
  ceiling: "the workstation's Docker limit is off",
  docker_none: 'the workstation has no Docker (Docker mode "none")',
  setup: 'the workstation has not finished setup',
};

/** "the project switch … is off (change it in: …); the workstation's Docker limit is off (change it in: …)". */
export function runDockerOffText(off: readonly RunDockerOff[]): string {
  return off.map((k) => `${WHAT[k]} (change it in: ${RUN_DOCKER_PLACES[k]})`).join('; ');
}

/** The environment's Docker line; null when the runner did not say (older runner). */
export function runDockerLine(d: RunDockerAccess | null | undefined): string | null {
  if (!d) return null;
  if (d.allowed) return 'Docker: allowed (docker/compose steps run outside the sandbox)';
  return `Docker: not allowed: ${d.off.length ? runDockerOffText(d.off) : 'reason unknown'}`;
}

/** Decides it: the project switch AND every local condition. Pure, so the four combinations are unit-testable. */
export function runDockerAccess(projectOn: boolean, localOff: readonly RunDockerOff[]): RunDockerAccess {
  const off: RunDockerOff[] = [...(projectOn ? [] : (['project'] as const)), ...localOff.filter((k) => k !== 'project')];
  return { allowed: off.length === 0, off };
}
```

`packages/shared/src/runs/types.ts`:
- `RunStatusSchema`: add `docker: RunDockerAccessSchema.optional()`.
- `RunEnvironmentDtoSchema`: add `docker: RunDockerAccessSchema.nullable().default(null)`, with a doc comment.

### 2. Runner

**`apps/runner/src/runs/docker-local.ts` (new, or a function next to `setupPending` in `policy/gate.ts`)**

```ts
/** The workstation side of a run environment's Docker: empty = allowed here. Same switch as the DevOps gate (ceiling.docker). */
export function localRunDockerOff(p: Pick<Policy, 'ceiling' | 'docker' | 'setupDone'>): RunDockerOff[] {
  const off: RunDockerOff[] = [];
  if (!p.setupDone) off.push('setup');
  if (p.docker === 'none') off.push('docker_none');
  if (!p.ceiling.docker) off.push('ceiling');
  return off;
}
```

**`apps/runner/src/runner.ts:1049`**: replace `localAllowDocker` with
`localDockerOff: () => localRunDockerOff(this.authority.policy())`. Update the comments at `1095-1096` and `3687-3688`
so they no longer mention the legacy key (for example "the run environments use the same ceiling").

**`apps/runner/src/runs/manager.ts`**
- `RunManagerDeps` (line 105-109): replace `localAllowDocker?: () => boolean` with
  `localDockerOff?: () => RunDockerOff[]`. Doc: "the workstation side (ceiling.docker, Docker mode not none, setup
  done); empty = allowed here. Absent: closed (`['ceiling']`); the server's switch can never widen it."
- `startEnv` (line 339): compute `const docker = runDockerAccess(p.allowDocker, this.deps.localDockerOff?.() ?? ['ceiling'])`,
  then set `allowDocker: docker.allowed, dockerOff: docker.off`.
- `runs/state.ts` `EnvState`: add `dockerOff?: RunDockerOff[]`. It is optional, because environments saved by an older
  runner do not have it. Keep `allowDocker` as the decision.
- A small helper `dockerOf(env): RunDockerAccess | undefined` returns `{ allowed: true, off: [] }` when `env.allowDocker`,
  `{ allowed: false, off: env.dockerOff }` when `dockerOff` is set, and otherwise `undefined` (an older saved
  environment, reason unknown).
- `statusOf` (line 930): add `...(dockerOf(env) ? { docker: dockerOf(env) } : {})`.
- `info()` (line 1100): `runDockerLine(dockerOf(env)) ?? 'Docker: not allowed'`.
- `checkDocker` (line 1161):
  ```ts
  if ((isDockerCommand(cmd) || flagged) && !env.allowDocker) {
    const off = env.dockerOff?.length ? env.dockerOff : (['project', 'ceiling'] as const); // unknown: name both places
    throw new Error(`this command uses Docker, which is not allowed here: ${runDockerOffText(off)}. End with \`aom run fail --reason\` if it cannot run without it`);
  }
  ```
  The words "this command uses Docker" stay, because existing tests and the server's replay-failure path match on
  "Docker". This error is also the replay failure reason (`the saved plan failed: …`), so the run panel's failure box
  names the switch too.
- `sandboxKind` (line 1216) is unchanged: Docker steps still run outside the sandbox with `sandbox: 'docker'`, which the
  panel already shows as "Docker: outside the sandbox". Update the header comment at line 106-107.

**`apps/runner/src/policy/schema.ts`**: delete lines 190-191 (`allowDocker`). Optionally add a line to the header
comment saying the R18-L `allowDocker` key was removed and old files still parse because unknown fields are dropped.

**`apps/runner/src/policy/gate.ts:231`**: `allowDocker: access.allowDocker && policy.ceiling.docker && docker === 'proxy'`.
Rewrite the doc comment at 219-223: "`direct` (chat, release prep, the unboxed fallback, which would reach the real
daemon): never Docker". Nothing else in `gate.ts` reads the policy key; lines 275 and 510-520 read the narrowed access.

**`apps/runner/src/window/api.ts:323`**: remove the "Containers for shifts" row.

**Labels (text only, no new control)**: `ceiling.docker` now also opens run-environment Docker steps, which reach the
policy's daemon directly and not through the gatekeeper. So that the owner knows what the tick means, change the text of
`window/static/window.js:407` and `setup/screen.ts:84` to, for example: "Docker (DevOps: only Guildwise's own
containers, through a gatekeeper; run environments: the docker/compose steps of projects that allow Docker)". No test
asserts these strings.

### 3. Server

- Migration `apps/server/migrations/3027_run_env_docker.sql`: `ALTER TABLE run_environments ADD COLUMN docker jsonb;`
  (nullable; take the next free number at build time).
- `apps/server/src/commands/runs.ts` `applyRunStatus` (line 1128-1146): add `docker = COALESCE($10::jsonb, docker)`
  with `msg.docker ? JSON.stringify(msg.docker) : null`. An older runner leaves the column alone.
- `toDto` (line 116): `docker: r.docker ? RunDockerAccessSchema.safeParse(r.docker).data ?? null : null`. `ENV_SQL`
  selects `e.*`, so no change is needed there.

### 4. Web, `apps/web/src/components/runs/RunPanel.tsx`

This component renders both manual and test environments (`RunList`), so it is the place for the line. After the
services list or next to `run-expiry`:

```tsx
{runDockerLine(env.docker) && (
  <p className={env.docker?.allowed ? 'text-xs text-muted' : 'text-xs text-warning'} data-testid="run-docker">
    {runDockerLine(env.docker)}
  </p>
)}
```

Read `env.docker` defensively (`?.`), because the mocks in `apps/web/src/mocks/handlers-run.ts` build partial
environments. `AllowDockerHint` (`RunStepsCard.tsx`) is a project-level hint, not tied to a workstation, and stays as it
is.

### 5. Tests

**New: `apps/runner/test/run-docker-switches.test.ts`**
- Pure function: `localRunDockerOff` × `runDockerAccess` over project {on, off} × ceiling {on, off} with
  `docker: 'rootless'` and `setupDone: true`. Expected: `allowed` only for on/on; `off` equals `['project']`,
  `['ceiling']` and `['project', 'ceiling']` for the other three. Separate cases: Docker mode `none` and `setupDone: false`,
  both refused with both switches on (`off` contains `docker_none` / `setup`).
- Through `RunManager`, with the `setup()` pattern of `runs.test.ts:40`, `localDockerOff: () => off`: the same four
  combinations with step `cmd: ['docker', 'compose', 'up']`.
  - on/on: `r.ok === true`. The step ran (docker may be missing on the machine, so the step itself may fail, as in the
    existing test at `runs.test.ts:462`). To check "outside the sandbox", define it as a service
    (`run.service` with `cmd: ['docker','compose','up']`) and assert `servicesStatus[0].sandbox === 'docker'` in the
    last `run.status`.
  - The three refusals: `r.ok === false`, and the error contains `"Branch code may use Docker"` and/or
    `--ceiling-docker`, matching the switches that are off.
  - The last `run.status` has `docker: { allowed, off }`, and `info` contains the matching line.
- Sealed policy with the old key: write a sealed policy through `PolicyStore` (key present, as in
  `policy-integrity.test.ts`), then add `"allowDocker": true` to the raw body and re-seal it with `seal(key, body)`.
  This simulates an old runner's file. `store.read()` must give `error: null`, `'allowDocker' in policy === false`.
  After `store.update((p) => p)`, the file on disk has no `allowDocker` and still reads as sealed.

**Shared** (`packages/shared`): `runDockerLine` and `runDockerOffText` give the right text for each combination.

**Web** (`apps/web/src/test/runs-ui.test.tsx`): `run-docker` shows "Docker: allowed" for `{allowed: true}`. For each
off set it shows "not allowed" plus the place(s), and nothing when `docker` is null.

**Existing tests that must change, and why.** They set or assert the removed key, so they cannot stay byte-for-byte:
- `test/test-authority.ts:16` (`allowDocker: true`): delete the line. Then `grantedAuthority` no longer opens Docker on
  the `direct` route (production never did). Any harness test that turns red because it expected direct-route Docker
  shows the real production behaviour. List each one in the handoff.
- `test/policy-gate.test.ts:206-215` and `405-440` (the F3 matrix with `legacy`): drop the `legacy` dimension. `proxy`
  stays `server && ceiling` unchanged, and `direct` becomes `false` for every combination.
- `test/quiet-approvals-phase-b.test.ts:21,42`: drop `allowDocker: true` from `policyOf`. The default (direct) call at
  line 42 then expects `false`, or pass `'proxy'` to keep the intent "the ceiling opens it".
- `test/policy-integrity.test.ts` (about 20 lines) uses `allowDocker` only as a sample boolean for seal and tamper
  tests. Swap it for another boolean key with default `false`, such as `installNetworkConfig`. The tests mean the same.
- `test/policy-schema.test.ts:36`: remove the key from the expected defaults.
- `test/runs.test.ts:463,476-491` and `test/runs-p2.test.ts:379`: `localAllowDocker` becomes `localDockerOff`
  (`() => []` for "allowed", `() => ['ceiling']` for "off"). Rename the test title at 476 ("policy.json allowDocker off")
  to the ceiling.

The DevOps Docker gate tests (`gate-fixes-3-*`, `devops-switches.test.ts`), the shared-daemon tests and the start-up
check tests do not read the policy key and must pass unchanged.

**Commands** (unit only): `pnpm --filter @aom/shared test`, `pnpm --filter @aom/runner typecheck` (this catches every
reader of `policy.allowDocker`), `pnpm --filter @aom/runner test`, `pnpm --filter @aom/web test`,
`pnpm --filter @aom/server typecheck`. The server's DB-backed tests for `applyRunStatus` and the migration need
Postgres and are left to the testers.

## Acceptance criteria → design

| Criterion | Where |
|---|---|
| Both on (ceiling at its default, mode not none, setup done): `docker compose up` starts outside the sandbox, flagged | `localRunDockerOff` → `[]`, `runDockerAccess` → allowed; `sandboxKind` 'docker' → badge "Docker: outside the sandbox" (unchanged) |
| Project off, ceiling on: refused, names the project switch and its place | `checkDocker` + `runDockerOffText(['project'])` |
| Project on, ceiling off / mode none / setup pending: refused, names the local reason and its place | `checkDocker` + `['ceiling' \| 'docker_none' \| 'setup']` |
| Both off: names both | `['project', 'ceiling']` |
| Web line: allowed / not allowed + which | `RunStatus.docker` → `run_environments.docker` → `RunEnvironmentDto.docker` → `RunPanel` `run-docker` |
| Test of the 4 combinations plus mode none and setup pending | `run-docker-switches.test.ts` |
| No reader of the old key; a sealed policy with it loads | schema line deleted, `gate.ts:231`, `runner.ts:1051`, `window/api.ts:323`; typecheck proves it; sealed-load test |
| DevOps gate, shared daemon and start-up check unchanged | `dockerGate`, `dockerUnavailableReason`, `testServicesUp`, `policyRecordSharedDocker` and `policy/startup.ts` are not touched; the `proxy` route of `narrowAccess` is unchanged |

## Risks

- **Meaning of the ceiling.** `ceiling.docker` was described as "only Guildwise's own containers, through a gatekeeper".
  After this change it also opens run-environment Docker steps, which reach the daemon directly. This is the owner's
  decision in the card (reuse it, no new setting). The label change above makes it visible. The project switch's
  existing warning ("Docker gives the code full access to the computer") still applies.
- **Default yes.** On a workstation with Docker set up, the project switch alone now decides, because the ceiling
  defaults to yes. This is intended (acceptance criterion 1).
- **Test churn through `grantedAuthority`.** Harness tests that relied on the legacy key on the `direct` route may flip.
  This only shows production behaviour; the builder lists them.
- **Mixed versions.** A new runner with an old server: the `docker` field is dropped and there is no web line, but the
  refusal text is still right. An old runner with a new server: the column stays null and no line is shown.
- **Already-running environments** keep the decision they were started with. A new start (or a restored older
  environment without `dockerOff`) gets the new behaviour or the generic "both places" refusal text.

## Out of scope / follow-ups

- Checking the local side again at every Docker step (option B above).
- A workstation-aware `AllowDockerHint` in the steps card.
