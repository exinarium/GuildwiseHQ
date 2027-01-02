# Five backlog bugs before the 2.0 release: design

Base: `5c516527d` (origin `development`). Repository: GuildwiseHQ only.

## The question

Repair five backlog bugs, one commit and one test each:

| Repair | Backlog | Subject |
|---|---|---|
| R1 | dbd3e70c | 'Review on GitHub' cards hide test-deploy cards in the server-stage selection; a review nobody takes waits for ever |
| R2 | 3b884332 | A CEO shift on a project reads only the organization vault |
| R3 | dbce0307 | 'Reset to defaults' is refused (409) after the owner took back the working-branch choice |
| R4 | 7d7c18c6 | `alignDevopsRuntime` moves DevOps to a runtime DevOps may not use |
| R5 | c978480c | The benchmark secret scan does not know the `mcpOAuth` tokens in the Claude credentials file |

## Main finding: R1, R2 and R3 are already on `development`

I checked each repair against the base before designing it. Three of the five are already merged and tested:

| Repair | Commit on the base | What it does | Test on the base |
|---|---|---|---|
| R1 | `ab19a12ef` "Select server-stage cards by action before the limit, and end a PR review stage that no reviewer took within 2 hours" | `dueServerStageCards(db, action, limit)` (`apps/server/src/commands/server-stage-due.ts`) filters on the stage action in the `WHERE` clause with a jsonb containment test on `workflow_versions.definition`, **before** `LIMIT`. `prReviewStagePass` asks for `'pr_review'` (batch 50) and `testDeployPass` for `'test_deploy'`. A `queued` review request that no reviewer started within `PR_REVIEW_STAGE_REVIEWER_WAIT_MS` (2 hours, counted from the later of "card entered the stage" and "review requested") ends the stage `not_posted` with `NO_REVIEWER_READY_TEXT` on the thread. A started review is never timed out there; it has its own limit (`PR_REVIEW_TIMEOUT_MS`). No migration. | `apps/server/test/server-stage-starvation.test.ts`: both directions (60 older review cards + 1 test-deploy card, and the mirror case), the 2-hour not-posted ending, a running review is not timed out, the wait counts from stage entry |
| R2 | `4df279526` "Let CEO shifts read the project's own vault alongside the organization vault" | `buildCeoShiftStart` (`apps/server/src/ceo/pass.ts:141`) spreads `shiftVaults(ctx, agent, projectId)`, the GWP-465 read set, into the shift start. There is no CEO vault list any more. The runner's `shiftVaultsOf` mounts the list. | `apps/server/test/ceo-shift-vaults.test.ts` (project with its own local vault: both vaults; project with no vault: the organization vault only; no project: none) and `apps/runner/test/card-vaults.test.ts` |
| R3 | `af39b228a` "Let a confirmed CEO policy reset confirm the delegations the defaults restore", kept by `46013d6e1` and `6ef86c76d` | `resetCeoPolicy` (`apps/server/src/ceo/commands.ts:254`) calls `updateCeoPolicy` with `confirmDelegation: opts.confirmDelegation !== false`. The reset's own confirmation counts as the delegation confirmation. The route sends `false` only when the body says so. The web (`useResetCeoPolicy`) posts `{ confirmDelegation: true }` after the single "Reset the policy to the defaults?" dialog. A plain `PUT /api/ceo/policy` still needs `confirmDelegation`. | `apps/server/test/ceo-policy-reset.test.ts` (11 cases, including "after a take-back, a reset with no body restores the defaults and confirms the working branch" and "a plain policy update that adds a delegation still needs the confirmation") |

What this means:

- The builder must **not** re-implement R1, R2 or R3, and must not add empty commits for them. The builder only runs their three test files on the card branch, and names the base commits and tests in the handoff as the evidence for those acceptance criteria.
- **Acceptance-criterion deviation (stated on purpose):** "five commits, one per repair" cannot be met as written, because three of the repairs landed earlier under other commits. The card delivers **two** commits (R4, R5). R1–R3 are met by `ab19a12ef`, `4df279526` and `af39b228a`. The R1 timeout decision the card asked the architect to record is the one already in the code: **2 hours** without a reviewer starting (`PR_REVIEW_STAGE_REVIEWER_WAIT_MS`). It sits next to the existing list wait (`PR_REVIEW_STAGE_LIST_WAIT_MS`, 30 minutes). No new setting is needed.
- Commit messages: the repository's commit history uses plain descriptive subjects with no internal tracker ids. The earlier R1–R3 commits follow that too. Keep the subjects plain, and put the backlog-id ↔ commit mapping in the handoff note (R4 → 7d7c18c6, R5 → c978480c, and R1–R3 → the base commits above).

The remaining design covers R4 and R5. Both are still open on the base.

---

## R4: `alignDevopsRuntime` prefers a runtime the shared DevOps rule accepts (backlog 7d7c18c6)

### Findings

`apps/server/src/commands/devops.ts:213`:

```ts
const available = runtimes.filter((r) => r.available);
if (available.length === 0) return;
for (const a of list) {
  if (available.some((r) => r.id === a.runtime)) continue;
  const next = available.find((r) => r.id !== 'mock') ?? available[0];
  ...AgentChanged { runtime: next.id, ...(next.id === 'mock' ? { model: 'mock' } : {}) }
}
```

It runs on every `hello` and `runtimes.report` (`apps/server/src/runner-gateway/handlers.ts:1287, 1451`). It takes the first available runtime that is not the mock and asks no rule about DevOps.

The shared rule as it stands today (`packages/shared/src/models/runtimes.ts`):

- `devopsRuntimeProblem(runtime, env)` returns null for Claude Code, the mock and every runtime that is not listed. For the listed runtimes it refuses one with `devopsBox: false` (none at the moment: since GWP-509/GWP-576, Codex, Gemini and opencode all have `devopsBox: true`). It also refuses Codex when `env.harness === false`. The server cannot know `harness` (the runner reports no such fact), so the server calls it with `env = {}`. The runner refuses that Codex case at shift start (`runner.ts:5070`) with `runtime_role_refused:`, and the GWP-562 refusal path then closes the request with the reason.
- `directRuntimeRoleProblem({ isDevops: true })` **always** refuses the model-only runtime `direct-model` (`DIRECT_RUNTIME`, `packages/shared/src/models/direct.ts`). It is a different function, because `runtimeRoleRefusal` does not list `direct-model` in `RUNTIME_GUARANTEES`. The hire and move paths apply it (`apps/server/src/commands/agents.ts:324`). `alignDevopsRuntime` does not.

So the concrete bug today is this: when the DevOps runtime is missing or unavailable, for example Claude Code with an expired sign-in or a usage limit (`available: false`), and `direct-model` is the first available non-mock runtime in the report, DevOps is moved onto `direct-model`, where it can never run. The same loop would also pick any future runtime whose `devopsBox` is false.

### Options

| Option | Pros | Cons |
|---|---|---|
| A. Call `devopsRuntimeProblem` in `alignDevopsRuntime` | Smallest change | Misses `direct-model`, the only runtime that is refused on the server today, so the fix would do nothing in practice |
| B. Call `devopsRuntimeProblem` and `directRuntimeRoleProblem` side by side in `apps/server` | Covers both | Puts the "which runtimes DevOps may have" combination in apps/server, which the constraint forbids |
| **C. One shared helper `devopsHomeRuntimeProblem(runtime, env)` in `packages/shared`, used by `alignDevopsRuntime`** | One source of truth, covers `direct-model` and every `devopsRuntimeProblem` refusal, can be tested in shared | A small new export |

**Recommendation: C.**

### Design

**`packages/shared/src/models/runtimes.ts`** (next to `devopsRuntimeProblem`/`directRuntimeRoleProblem`; import `DIRECT_RUNTIME` from `./direct.ts`, which does not import `runtimes.ts`, so there is no cycle):

```ts
/**
 * Why the DevOps engineer cannot have `runtime` as its home runtime, or null when it can: the model-only runtime never
 * (no shell, no files), any other runtime by `devopsRuntimeProblem`. The server passes no environment (it does not know
 * whether Codex runs in the runner's sandbox); the runner's shift-start check still refuses that case.
 */
export function devopsHomeRuntimeProblem(runtime: string, env: RuntimeEnvironment = {}): string | null {
  if (runtime === DIRECT_RUNTIME) return directRuntimeRoleProblem({ roleKey: 'devops', isDevops: true });
  return devopsRuntimeProblem(runtime, env);
}
```

(Use the literal `'devops'`, as `runtimes.ts` already does in `isDevopsRole`. Do not import `DEVOPS_ROLE_KEY` from `orgs/`, which would add a cross-module import to `models/`. `models/index.ts` already re-exports `runtimes.ts`, so the helper is exported with no further change.)

**`apps/server/src/commands/devops.ts` `alignDevopsRuntime`:**

```ts
const available = runtimes.filter((r) => r.available);
if (available.length === 0) return;
const accepted = (id: string) => devopsHomeRuntimeProblem(id) === null;
const fits = available.filter((r) => accepted(r.id));
for (const a of list) {
  const here = available.some((r) => r.id === a.runtime);
  // stays: its runtime is here and DevOps may use it; or nothing here is accepted (no move between refused runtimes)
  if (here && (accepted(a.runtime) || fits.length === 0)) continue;
  // prefer an accepted runtime (not the mock first); with none accepted, today's choice (the refusal then surfaces)
  const pool = fits.length ? fits : available;
  const next = pool.find((r) => r.id !== 'mock') ?? pool[0];
  if (!next || next.id === a.runtime) continue;
  ...the same AgentChanged append as today
}
```

Update the doc comment of `alignDevopsRuntime`. Also update the `devopsHireEvent` comment ("re-points it to an available runtime") to say "an available runtime DevOps may use".

**Decided behaviour (record of the architect's choice):**

1. If an accepted runtime is available, DevOps goes to it. Among accepted runtimes the existing preference stays: not the mock first, then the mock.
2. An agent whose current runtime is available **and** accepted stays where it is, exactly as today.
3. An agent whose current runtime is available but **refused**, for example one an earlier run of this bug put on `direct-model`, moves to an accepted runtime when there is one. This repairs the state the bug itself created. Hire and move already refuse `direct-model` for DevOps, so the owner cannot have chosen it on purpose.
4. **Fallback when no available runtime is accepted:** today's behaviour. An agent whose runtime is missing moves to the first available non-mock runtime. An agent whose runtime is present stays. This keeps the existing refusal visible: the DevOps shift is offered and refused at the runner (`runtime_role_refused`), and GWP-562 closes the request with "DevOps on X cannot do …: switch the workstation's DevOps runtime …". Leaving the agent on a missing runtime would instead make its requests wait silently.
5. The model change stays as today (`model: 'mock'` only when moving to the mock). The runtime-specific model on a move is a separate, pre-existing gap (see Risks).

### Tests (R4 commit)

- `packages/shared/test/devops-guarantees.test.ts` (or a new `devops-home-runtime.test.ts`): `devopsHomeRuntimeProblem` returns `DIRECT_RUNTIME_ROLE_TEXT` for `direct-model`; null for `claude-code`, `mock`, `gemini`, `opencode`, `codex`; and for `codex` with `{ harness: false }` the same text as `devopsRuntimeProblem`.
- `apps/server/test/devops-runtime-align.test.ts` (new; set up like `devops-runtime-refused.test.ts`: `createWorld`, `connectRunner`, then `r.send('runtimes.report', { runtimes: [...] })` and `until(...)` on `SELECT runtime FROM agents WHERE is_devops AND workstation_id=$1`):
  - **AC R4-1**: report `[mock available:false, claude-code available:false, direct-model available:true, gemini available:true]` → the DevOps agent ends on `gemini`, not `direct-model`.
  - **AC R4-2 (fallback)**: report `[mock false, claude-code false, direct-model true]` → the agent moves to `direct-model` (documented fallback), and `devopsHomeRuntimeProblem('direct-model')` is the refusal text, so the runner-side refusal still surfaces. A second report that adds `gemini` available → the agent moves on to `gemini` (behaviour 3).
  - **Regression**: an agent on an available accepted runtime (for example `gemini` in the report with `claude-code` also available) is not moved. An empty or all-unavailable report changes nothing.
  - Runtime capability arrays: use the shape the fake runner uses (`{ id, version: '1', available, capabilities: [...] }`).

---

## R5: the `mcpOAuth` tokens are known values in the benchmark secret scan (backlog c978480c)

### Findings

- The scan (`apps/runner/src/maintenance/secret-scan.ts`) withholds a file that contains any known value (or its base64/base64url form) and masks the live console tail with `maskKnown`. The values come from `BenchmarkDeps.secretValues`, which is wired in `runner.ts:3100` to `ClaudeAccountRegistry.signInValues()` (`apps/runner/src/adapters/claude-accounts.ts:576`). They are read at start and again at the end of the run (`benchmark.ts:377, 488`).
- `signInValues()` adds each account's configured token or key, plus `loginTokens(readCredentials(canonicalFile))`, which is **only** `claudeAiOauth.accessToken/refreshToken` (`claude-auth.ts:127`). The `mcpOAuth` map in the same file (`CredentialsDoc.mcpOAuth: Record<string, OauthEntry>`, entries with `accessToken`, `refreshToken` and `expiresAt`) is never read for values.
- `mcpAuthOf` (`claude-auth.ts:264`) checks one server key and returns only a signed-in state. By design it never returns a token value, so it cannot supply needles. What can be reused is its reading of the file: `readCredentials` plus the same entry shape and checks (`isObj`, non-empty string tokens). Changing `mcpAuthOf` to return values would break its "never returns a token" contract.

### Design

**`apps/runner/src/adapters/claude-auth.ts`**: add a sibling of `loginTokens`:

```ts
/** The access and refresh token of every MCP sign-in (`mcpOAuth`, any server), non-empty strings only. Never logged. */
export function mcpTokens(doc: CredentialsDoc | null): string[] {
  const m: unknown = doc?.mcpOAuth;
  if (!isObj(m)) return [];
  const out: string[] = [];
  for (const e of Object.values(m)) {
    if (!isObj(e)) continue;
    for (const v of [e.accessToken, e.refreshToken]) if (typeof v === 'string' && v.length > 0) out.push(v);
  }
  return out;
}
```

**`apps/runner/src/adapters/claude-accounts.ts` `signInValues()`**: read the file once and add both:

```ts
const f = a.canonicalFile();
if (f) {
  const doc = readCredentials(f);
  for (const v of [...loginTokens(doc), ...mcpTokens(doc)]) out.add(v);
}
```

Login tokens first, so the existing exact-order assertions in `claude-accounts.test.ts` still hold. Update the method's comment and the class header ("…and the access and refresh token of the model login and of every MCP sign-in in its credentials file"). Update the `BenchmarkDeps.secretValues` comment in `benchmark.ts` the same way. No change to `secret-scan.ts` or `redact.ts`: the values go through the existing `needles`/`maskKnown` path. Hits are reported as names only (`withheld` list, `secret-scan.txt`, `WITHHELD_TEXT`), as for the other known values. `readCredentials` already returns null for a missing, unreadable or malformed file, and `signInValues` already swallows errors, so nothing new can throw or log.

Out of scope: `clientSecret` and other fields of an MCP entry. The card names access and refresh tokens only. A follow-up can add a dynamic-registration client secret if Claude Code stores one there.

### Tests (R5 commit)

- `apps/runner/test/claude-accounts.test.ts`:
  - `signInValues()` includes the `mcpOAuth` access and refresh tokens of the main file and of a config-dir account's file, for two servers (keys like `plugin:atlassian:atlassian|ab12`), and keeps the login tokens.
  - Malformed shapes add nothing and never throw: `{"mcpOAuth":"x"}`, `{"mcpOAuth":[]}`, `{"mcpOAuth":{"k":"x"}}`, `{"mcpOAuth":{"k":{"accessToken":5,"refreshToken":""}}}`.
  - A file without `mcpOAuth` gives the same result as today (the existing cases stay green unchanged).
- `apps/runner/test/maintenance-benchmark.test.ts`, block "review benchmark: the Claude sign-in tokens on disk":
  - Add fixture `MCP_ACCESS`/`MCP_REFRESH`, built like `ACCESS`/`REFRESH` so they match no secret shape, and add their forms to `ALL`, so every `assertNoLeak()` also checks them.
  - Add a `doc` variant with `mcpOAuth: { 'plugin:x:y|abc': { accessToken: MCP_ACCESS, refreshToken: MCP_REFRESH, expiresAt: 1 } }`.
  - **AC R5-1**: a sample with `MCP_ACCESS` (and one with the base64 form of `MCP_REFRESH`) is withheld (`withheld: 2` with the stdout leak), is not copied, and the live tail shows `***`.
  - **AC R5-2**: `assertNoLeak()` (logs, notes, live and end status, saved jobs, the output and the copy) holds for the MCP tokens. Also extend the "fixture tokens match no secret shape" test to the MCP values. The existing "no credentials file or a malformed one" case covers a missing or unreadable file. Add a case with creds holding `claudeAiOauth` only, to show the scan behaves as before.

---

## Acceptance criteria → design

| Criterion | Where it is met |
|---|---|
| Five commits, one per repair, naming the backlog item | **Deviation:** R1–R3 are already on `development` (`ab19a12ef`, `4df279526`, `af39b228a`). This card adds two commits (R4, R5). Backlog ids go in the handoff mapping, and commit subjects stay plain (repository convention) |
| R1 both directions; SQL filter before LIMIT; not-posted ending | `ab19a12ef` + `server-stage-starvation.test.ts`; wait = 2 h (`PR_REVIEW_STAGE_REVIEWER_WAIT_MS`). The builder re-runs the test file |
| R2 both vaults / org-only regression | `4df279526` + `ceo-shift-vaults.test.ts`. The builder re-runs it |
| R3 one-step reset / plain update still needs confirmation | `af39b228a` + `ceo-policy-reset.test.ts`. The builder re-runs it |
| R4 accepted runtime preferred | `devopsHomeRuntimeProblem` + `alignDevopsRuntime`; `devops-runtime-align.test.ts` case 1 |
| R4 fallback documented, refusal still reported | Behaviour 4 above; test case 2 + shared unit test |
| R5 hit on an mcpOAuth token | `mcpTokens` + `signInValues`; benchmark test |
| R5 no leak; missing or malformed file harmless | `assertNoLeak` extended; claude-accounts malformed-shape tests |
| All suites, typecheck, lint | The builder runs the shared, runner and server suites (the server suites need the test Postgres the helpers use), web unchanged, `pnpm typecheck`, `pnpm lint` |

## Risks and notes

- **Callers checked.** `alignDevopsRuntime` has two callers (hello, runtimes.report) with the same input. `signInValues` has one caller (the benchmark deps in `runner.ts`). `loginTokens` is used only by `signInValues`. `mcpAuthOf` is not changed.
- **Server cannot see `harness`.** Codex in its own sandbox (macOS) passes the server-side check and is refused at the runner. That is unchanged and intended (the GWP-509 design). R4 does not try to guess it.
- **Pre-existing, out of scope (follow-ups, not in this card):** (a) `alignDevopsRuntime` treats a temporarily unavailable Claude Code (expired sign-in, usage limit) like a missing one and moves DevOps for good; (b) a move to a CLI runtime keeps the previous runtime's model id. Neither changes with this card. I put them on the backlog as a suggestion.
- No migration. No web change. No E2E spec change.
