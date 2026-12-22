# GWP-474: core CI on development is red (41 runner tests, 4 server tests)

Base commit: `fbadafd62` (origin `development`, the commit of Actions run 51119808569).

## Question

Why do 41 runner tests and 4 server tests fail in CI, and what is the smallest correct fix for each group, without
weakening an assertion, without touching the GWP-462 sign-in check, and keeping the GWP-473 (option o2) decision?

## How the findings were checked

- Group 1 was reproduced locally without a Claude sign-in: `HOME` pointed at an empty folder, and
  `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` were unset. The 10 named files gave
  **exactly 36 failures**, the same count as CI. The same run with only a fake `CLAUDE_CODE_OAUTH_TOKEN` added gave
  **2 failures, 102 passes**. The 2 that are left have a cause of their own (see 1b).
- Group 2 was reproduced with `vitest run test/generated-scripts.test.ts`: **5 failed, 36 passed**, all with
  `AOM: the companion postgres is not running after it was started`. The generated UAT script was then run by hand
  against the test's fake docker and against a patched copy of it (see 2).
- Group 3 was checked by reading the code. The server suite needs Postgres 18, which this sandbox does not have. The
  verdicts follow from the shared role rule (`packages/shared/src/models/runtimes.ts`) and agree with the GWP-473 ledger
  entry, which named two of the four failures.

## Findings

### 1a. 34 runner failures: no Claude sign-in in CI (test problem; the product is right)

`ClaudeCodeAdapter.assertClaudeSignIn` (`apps/runner/src/adapters/claude-code.ts:865`, GWP-462) refuses a plain Claude
model on the main account unless `account.mainHoldsCredential()` finds positive evidence of a sign-in
(`apps/runner/src/adapters/claude-accounts.ts:238`). The evidence it accepts is one of these:

1. a configured token or key (`mainCredential()` with `authMode` `oauth` or `api_key`);
2. `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in `ctx.env ?? process.env`;
3. `apiKeyHelper` in `<home>/.claude/settings.json`;
4. `claudeAiOauth` in `<home>/.claude/.credentials.json` (on macOS, `oauthAccount` in `<home>/.claude.json`).

The tests build the adapter without an `accounts` registry. The adapter then builds its own registry with
`home: host.home ?? homedir()` and no `env`, so it reads `process.env`. A developer machine passes because the real
home holds a login. A CI runner has none of the four, so `start()` (line 1728) and `startChat()` (line 2752) throw
`claude_not_signed_in`.

| File | Failures | Path that throws |
|---|---|---|
| claude-ipc-url | 3 | `start` |
| claude-session-settings | 7 | `start` / `startChat` |
| claude-skills | 1 | `start` |
| claude-subagents | 6 | `start` / `startChat` |
| claude-usage-limit | 3 | `start` (adapter tests) |
| claude-usage-limit | 1 | **real `Runner`**: times out after 30 s, message `STACK_TRACE_ERROR`, not `claude_not_signed_in` |
| gate-fixes-adapter | 1 | `start` |
| session-policy-golden | 9 | `start` / `startChat` |
| session-turn | 1 | `startChat` (through the harness) |
| start-failure | 2 | `start` / `startChat` |

**The one with another message.** `claude-usage-limit.test.ts`, "reports the runtime limited with the time, probes once
the time has passed, and reports it available again", fails with a test timeout. Its cause is still the missing
sign-in. The test starts a real `Runner`, and `runner.ts:1167` builds the registry with `homedir()` and the real
environment. `refreshMainPresence()` (runner.ts:2480/3125) marks main `none`, so `claude-code` is never reported
`available`. The wait for `'resumed report'` therefore never ends. With the fake env token the test passes.

### 1b. 2 runner failures in workstation-override.test.ts: GWP-444 lifted the CEO on a backend (stale test)

- Line 18: "without the switch ... the CEO is refused" expects `backendRoleProblem(ceo)` to match `/Claude login/`. It
  gets `null` (`TypeError: .toMatch() expects to receive a string, but got object`).
- Line 33: "refuses when the switch names another backend or model" expects a refusal for the CEO with
  `override {bedrock, qwen3-coder}` and model `gateway:qwen3-coder`. It gets `null`.

Cause: `bc6a9a6f8` ("The CEO on every runtime ...", GWP-444) emptied `HARNESS_REFUSED_ROLES`, so
`backendRoleRefusal` no longer refuses the CEO on Bedrock, Vertex or a gateway. That was an intended product change
(GWP-449 matrix, ledger cc823e66). The test describes the rule from before GWP-444. The switch logic in
`backendRoleProblem` (`claude-backend.ts:31`) is still correct: it returns `null` only when the switch names exactly
the backend and model that were started, and otherwise falls through to the shared rule. The only built-in role the
shared rule still refuses on a backend is **DevOps on a backend other than `gateway`** (`DEVOPS_BOX_BACKENDS =
['gateway']`).

### 2. 5 runner failures in generated-scripts.test.ts: verdict (a), the fake docker is out of date; the UAT script is right

GWP-466 (`36e0244c7`, `00e57d66d`, `1ae7eb9f8`) added a companion step to the "this computer" scripts
(`packages/shared/src/delivery/setup-compile.ts:867-953`):

```bash
svc_running() {
  local id
  id="$({ dc --profile '*' ps -q "$1" 2>/dev/null || dc ps -q "$1" 2>/dev/null; } | head -n 1)" || id=
  [ -n "$id" ] || return 1
  [ "$(docker inspect --format '{{.State.Running}}' "$id" 2>/dev/null)" = true ]
}
find_missing_companions()   # every `dc config --services` entry except the rebuilt units, when not svc_running
# after the health check:
dc up -d --no-build --no-deps "${missing_cs[@]}" ; svc_running "$s" || die "the companion $s is not running after it was started"
```

The test's fake docker (`apps/runner/test/fixtures/fake-docker.sh`) was not changed in GWP-466. Answers it gives today:

| Call | Real docker | Fake today |
|---|---|---|
| `compose ... config --services` | the stack's services | `postgres app mailpit` (+ `video-worker`) |
| `compose ... --profile '*' ps -q postgres` | container id | `cid-pg` (`--profile` is already stripped) |
| `compose ... ps -q mailpit` | container id (running stack) | **nothing** |
| `inspect --format '{{.State.Running}}' <id>` | `true` | **the content of `state-local/running`, e.g. `aom-uat-app`** (the catch-all `*)` branch meant for `.Config.Image`) |

Evidence: running the fake by hand prints `aom-uat-app` for `inspect --format '{{.State.Running}}' cid-pg`. Running the
generated `scripts/uat.sh` (the test's `uatEnv()`) against the unchanged fake ends with exit 1, the UAT rollback, and
`AOM: the companion postgres is not running after it was started`. Its `up.log` shows the extra calls:

```
up -d --build --no-deps app
up -d --no-build --no-deps postgres mailpit      <- companions wrongly seen as stopped
up -d --no-build --no-deps app                   <- rollback
```

The same script against a patched copy of the fake (`inspect --format {{.State.Running}}` answers `true` for a running
container, and `ps -q mailpit` gives `cid-mailpit`) exits **0**. Its `up.log` holds exactly `up -d --build --no-deps app`
and the output says `no companion needed starting`. With `mailpit` marked stopped, the script calls
`up -d --no-build --no-deps mailpit` as designed. The calls the script makes are the right ones for real Docker:
`{{.State.Running}}` prints `true`/`false`, and `--profile '*'` turns on every profile (Compose v2). **The UAT deploy
was not at risk from this.** Nothing in the generator needs to change.

### 3. 4 server failures: GWP-441/442/444 lifted the roles (stale tests; GWP-473 o2 applies)

`runtimeRoleRefusal` (`packages/shared/src/models/runtimes.ts:216`) now refuses only these, when the server does not know
the harness:

- DevOps on Codex and Gemini (`devopsBox: false`);
- **any role with `edit` and an empty write scope (`writableGlobs: []`)**: "this role may write only certain paths
  and needs writes limited to certain paths; the <runtime> cannot provide it ...". This holds on Codex, Gemini CLI and
  opencode alike (lines 269-273). The built-in business roles (`BUSINESS_PERMISSIONS`) and any custom role with that
  shape are refused.

The tester, the writer and the architect (path-limited) and the shell-less roles all pass. The four failing tests
expect a refusal for the **tester**:

| Test | Line | Expects | Gets now |
|---|---|---|---|
| ceo-authority "checks a Codex choice against the role of the agents on the card" | 182-187 | tester: `refused`, `/cannot run on Codex/`, override `null` | `executed` |
| ceo-authority "applies the same role check to the Gemini CLI and opencode ..." | 192-203 | tester on gemini/opencode: `refused`, `cannot run on Gemini CLI` / `cannot run on opencode` | `executed` |
| codex-runtime "moves an existing agent to codex only when the role allows it" | 96-116 | PATCH tester to codex: 400 `runtime_not_for_role` | 200 |
| org-provider-keys "refuses a tester (browser), a writer ... on Codex ..." | 1043-1056 | hire tester on codex/gemini/opencode: 400 `runtime_not_for_role` | 201 |

The server message comes from `actions6.ts:214`: `` `${a.name} cannot run on ${guard.short}: ${problem}` ``. The
hiring and move paths throw `runtime_not_for_role` (`apps/server/src/commands/agents.ts:223`). A custom role with
`allowedTools: ['read','edit','shell']` and `writableGlobs: []` gets exactly these refusals on all three runtimes.
Custom roles are published in server tests with `designer(w).publish('roles', roleInput(key, stages, over))`
(`apps/server/test/helpers/designer.ts`), and hired by `roleKey` through `POST /api/agents` (as in
org-designer.test.ts:332).

## Options for group 1 (the fake sign-in)

| Option | Effect | Verdict |
|---|---|---|
| A. A global vitest setup that puts a token in `process.env` | Every spawned fake `claude` and every session env gets the variable; the token-scrub and env assertions can change; it hides the refusal suite-wide | rejected |
| B. Pass `host.home` = a temp home with `.claude/.credentials.json` | `realHome()` feeds the sandbox read/write lists, grant lines, nuget paths and the golden policies (about 20 uses), so goldens and policies change | rejected |
| C. Put `authMode: 'oauth', oauthToken` in each test's config | Sessions get `CLAUDE_CODE_OAUTH_TOKEN` and the credential mode changes; policy and settings goldens can differ | rejected for the adapter tests |
| **D. Hand the adapter an `accounts` registry built the way the adapter builds its own, plus the registry's `env` test hook holding a fake token** | Only `mainHoldsCredential()` reads `ctx.env` (claude-accounts.ts:241). Sessions, credential copies, `realHome()` and policies stay unchanged. The adapter reads `host.accounts` only at construction (claude-code.ts:838) | **chosen** |

For the one real-`Runner` test (claude-usage-limit, line 402), D is not possible: `runner.ts:1167` builds the registry
itself with `homedir()` and no `env` hook. That test already sets `AOM_CLAUDE_SMOKE` and restores it in `finally`. It
should set `process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-signed-in'` the same way and restore it. This is proven: the
reproduction with that variable passed the test. The fake `claude` of this test ignores the variable. (An alternative
is `authMode: 'oauth', oauthToken` in that test's `runtimes['claude-code']` config. It has not been tried, so use the
env variable.)

## Design

### Group 1: runner tests (test code only)

**New helper in `apps/runner/test/helpers.ts`:**

```ts
import { homedir } from 'node:os';
import { ClaudeAccountRegistry } from '../src/adapters/claude-accounts.ts';

/**
 * The adapter host of a signed-in workstation. GWP-462 refuses a plain Claude start when the workstation has no Claude
 * sign-in, and CI has none. This builds the registry exactly as ClaudeCodeAdapter does when none is handed in (same home,
 * root, monitors, clock, zone and main credential). Its `env` test hook holds a fake token, which only the sign-in
 * presence check reads. No session, credential copy or process ever sees it.
 */
export function signedIn<H extends { home?: string; auth?: ClaudeAuthMonitor; usage?: ClaudeUsageMonitor;
  now?: () => Date; zone?: string; credentials?: () => Partial<ClaudeConfig> }>(
  cfg: ClaudeConfig, paths: RunnerPaths | undefined, host: H = {} as H,
): H & { accounts: ClaudeAccountRegistry } {
  return {
    ...host,
    accounts: new ClaudeAccountRegistry({
      home: host.home ?? homedir(),
      ...(paths ? { root: paths.root } : {}),
      accounts: () => [],
      mainCredential: () => ({ ...cfg, ...(host.credentials?.() ?? {}) }) as never, // = adapter.live
      ...(host.auth ? { mainAuth: host.auth } : {}),
      ...(host.usage ? { mainUsage: host.usage } : {}),
      ...(host.now ? { now: host.now } : {}),
      ...(host.zone ? { zone: host.zone } : {}),
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'test-signed-in' },
    }),
  };
}
```

(Fit the type imports to what the adapter's constructor signature uses; the names above are a sketch.)

**Use it at each adapter construction in the 9 files** (13 sites: claude-ipc-url 1, claude-session-settings 1,
claude-skills 1, claude-subagents 1, claude-usage-limit 3, gate-fixes-adapter 2, session-policy-golden 1,
session-turn 1, start-failure 2):

```ts
new ClaudeCodeAdapter(cfg, paths, signedIn(cfg, paths, { usage, now: () => clock, zone: 'UTC', usageProbe }))
```

Every option the test passed before stays in the host object. Only `accounts` is added. Where a test passes no host,
use `signedIn(cfg, paths)`. Do not pass `host.home` where it was not passed before.

**Real-Runner test** (claude-usage-limit.test.ts:402): set and restore `CLAUDE_CODE_OAUTH_TOKEN` next to
`AOM_CLAUDE_SMOKE`, as described above. Add a one-line comment that CI has no Claude sign-in.

**workstation-override.test.ts (1b):** rewrite the two stale assertions to the current rule. Assert the same number of
refusals, on DevOps on a backend the box cannot carry:

```ts
const ceo = { roleKey: 'ceo', model: 'gateway:qwen3-coder' };
const devopsBedrock = { roleKey: 'devops', isDevops: true, model: 'bedrock:qwen3-coder' };
it('without the switch, the shared role rule decides: the CEO runs on a backend (GWP-444), DevOps only where its box carries the backend', () => {
  expect(backendRoleProblem(ceo)).toBeNull();
  expect(backendRoleProblem(devops)).toBeNull();            // gateway: in the box
  expect(backendRoleProblem(devopsBedrock)).toMatch(/bedrock/);   // refused, guarantee-named
});
it('lets them run when the switch chose exactly that backend and model', ...)   // unchanged; add devopsBedrock with {bedrock, qwen3-coder} -> null
it('refuses when the switch names another backend or model than the one started', () => {
  expect(backendRoleProblem({ ...devopsBedrock, workstationOverride: { backend: 'bedrock', model: 'other' } })).not.toBeNull();
  expect(backendRoleProblem({ ...devopsBedrock, workstationOverride: { backend: 'gateway', model: 'qwen3-coder' } })).not.toBeNull();
});
```

Check the exact refusal text with `devopsGuaranteeProblem` before choosing the regex (it names the backend, `bedrock`).

**Keep the refusal covered (AC4):** the "Claude sign-in guard" tests in workstation-override.test.ts already assert
`claude_not_signed_in` on a registry with `env: {}` and an empty temp home. They pass in CI, so leave them as they are.
**Add** one start-level test, so the refusal on the real start path is covered too. Suggested place: start-failure.test.ts.
Build the adapter with a registry over an empty `tmp()` home, `env: {}` and `platform: 'linux'` (no sign-in), and a fake
`claude` that writes a marker file. Then
`await expect(adapter.start(start)).rejects.toThrow(/^claude_not_signed_in:/)`, and check that the marker file does not
exist (refused before spawning). Do the same for `startChat`.

### Group 2: generated-scripts (fixture only; no generator change)

Extend `apps/runner/test/fixtures/fake-docker.sh` so it matches a running stack:

1. In the compose `ps` branch: `mailpit) [ -f "$S/stopped-mailpit" ] || echo cid-mailpit ;;` (postgres stays
   `cid-pg`; `app` stays tied to `$S/running`).
2. In the top-level `inspect` branch, **before** `*Labels*`:
   `*State.Running*) case "${!#}" in cid-pg) echo true ;; cid-mailpit) [ -f "$S/stopped-mailpit" ] && echo false || echo true ;; cid-app) [ -f "$S/running" ] && echo true || echo false ;; *) echo false ;; esac ;;`
3. In the compose `up` branch: for every service named after the options, `rm -f "$S/stopped-<svc>"`. Do **not**
   rewrite `$S/running` (the app's image) when every target is a companion (`postgres`/`mailpit`): today every `up`
   overwrites it.

All 41 tests in the file must then pass **with no assertion changed**. The checks that today's tests make stay as they
are: exactly one `up` line, the override file, the backups, the tags and the rollback paths.

**Add one test** in the "generated UAT script, against a fake docker" describe. It covers the companion start end to end,
which nothing in the runner suite covers today. Touch `state-local/stopped-mailpit`, run `uat()`, and expect: exit 0;
`up.log` equal to `['up -d --build --no-deps app', 'up -d --no-build --no-deps mailpit']` (check the exact text against
the run); output containing `started companion mailpit`; no rollback in the output. Optionally add a second test where
the companion stays down: make the fake's `up` keep it stopped through a flag file, then expect a non-zero exit, the
`the companion mailpit is not running after it was started` message and the rollback.

### Group 3: server tests (test code only; GWP-473 o2)

Add a shared custom role for these tests. Write it inline in each file or as a small export in
`apps/server/test/helpers/designer.ts`:

```ts
// a custom role with edit and no write path: no harness runtime can limit its writes, so Codex, Gemini CLI and opencode refuse it
export const emptyScopeRole = (key: string) =>
  roleInput(key, [['support', 'triage']], {
    department: 'delivery',
    permissions: { allowedTools: ['read', 'edit', 'shell'], deniedShellPatterns: [], writableGlobs: [],
      mayCommit: false, browser: false, riskTiers: ['small', 'large'], repoIds: null },
  });
```

Publish it once per file (`await designer(w).publish('roles', emptyScopeRole('<unique key>'))` in `beforeAll`) and
hire agents with that `roleKey`. If `delivery` needs a workflow for the stage, use the department that works and check
that `roleInput`'s default (`support`) can be hired, as org-designer.test.ts does.

- **ceo-authority.test.ts, Codex test (174-188):** keep the "nobody works the card" refusal. Then put a custom-role
  agent on the card: expect `refused`, `/cannot run on Codex/` and `model_override` `null` (the same assertions as now).
  Then put the tester on the card: expect `executed` (GWP-442 lifted). Do the refusal first, because the override is
  only `null` before an executed raise. Use a new idempotency key for the extra call.
- **ceo-authority.test.ts, Gemini/opencode test (190-216):** custom-role agent on the card: for gemini and opencode,
  expect `refused` and `cannot run on Gemini CLI` / `cannot run on opencode` (the same assertions). Then add the tester:
  for each runtime, expect `executed` with its own key. Keep the builder and Bedrock part unchanged.
- **codex-runtime.test.ts (96-116):** the move of the tester to codex is now accepted: expect 200. Add the refusal with
  a custom-role agent hired on `claude-code`/`sonnet` and PATCHed to `{runtime:'codex', model:'gpt-6-sol'}`: expect 400
  and `runtime_not_for_role` (the same assertions). Retitle the test (for example "moves a tester to codex (GWP-442);
  refuses a role whose writes no harness can limit").
- **org-provider-keys.test.ts (1043-1073):** the tester on codex/gemini/opencode: expect 201. The custom role on each of
  the three runtimes: expect 400 and `runtime_not_for_role` (the same assertions). Keep the builder, architect and writer
  parts unchanged. Retitle the test to match.

`apps/server/src/commands/org-provider-keys.ts` and the shared rule are unchanged.

### No product code changes

Production code is not touched: `claude-code.ts`, `claude-accounts.ts`, `runtimes.ts`, `setup-compile.ts` and the CI
workflow stay as they are.

## Acceptance criteria mapping

| AC | How |
|---|---|
| Runner tests, Server tests (Postgres 18) and the 3 Desktop app jobs green on the card branch, run linked | After the build, CI is started on the pushed card branch (`ci.yml` has `workflow_dispatch`; it also runs on a PR). The builder cannot push, so it asks the manager or DevOps for the run and links it in the thread. The macOS Desktop job only has to run: none of these changes touch the desktop app. |
| Green on development after merge | `ci.yml` runs on push only for `main`, so a run on `development` after the merge needs a dispatch (`gh workflow run ci.yml --ref development`). |
| No assertion removed, weakened or skipped | Group 1 only adds `accounts`/env. In group 1b the refusal assertions move to DevOps on Bedrock: same matchers, same count. In group 2 the fixture changes and every test assertion stays. In group 3 every refusal assertion stays, on a custom role, and the lifted roles get positive assertions. No `.skip`, `.todo`, `.only` or `if`. |
| GWP-462 check unchanged and still covered | No change in `src/`. The workstation-override sign-in tests stay. A new start-level test refuses before spawning. |
| The 10 group-1 files pass without a real sign-in; other messages listed | The helper does not depend on the machine's home or environment. The failures with other messages are listed in 1a (usage-limit Runner timeout) and 1b (the 2 workstation-override failures). |
| Verdict for generated-scripts with evidence | Verdict (a), see section 2 (fake answers, `up.log` before and after). The new test covers the companion start. |
| Lifted roles accepted; a custom role still refused (o2) | Section 3. |

## Risks and traps

- **Do not run the group-1 check on a machine that is signed in.** To check locally the way CI runs, use
  `env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN HOME=<empty dir> pnpm --filter @aom/runner exec vitest run <files>`.
  This gave exactly the 36 CI failures at the base commit.
- `signedIn` must forward `usage`/`now`/`zone`/`auth` into the registry. If it does not, the adapter's `host.usage` is
  ignored (the registry owns the monitors) and the usage-limit tests fail for a new reason.
- `mainCredential` must stay what the adapter would use (`cfg` merged with `host.credentials()`). A forced
  `{authMode:'oauth'}` would change the session env and break the goldens.
- Fake docker: `"${!#}"` is the last argument (the container id); `inspect` is also called with `--format` for
  `.Config.Image` and `Labels`, so match `*State.Running*` before the catch-all.
- Several tests (`M3`, rollback, worker) rely on `up` rewriting `$S/running`. Only skip that rewrite when every `up`
  target is a companion.
- Server custom roles: role keys are unique per organization, so give each file its own key. Role approval goes through
  the Desk (`designer.publish`).
- Other runner suites may only pass because the developer machine is signed in, but CI showed exactly 41 failures,
  which this design accounts for one by one. The CI run is the authority.
- Not run here: the server suite (needs Postgres 18) and the full runner suite in CI. Both are for the builder and
  tester, in GitHub Actions on the card branch.
