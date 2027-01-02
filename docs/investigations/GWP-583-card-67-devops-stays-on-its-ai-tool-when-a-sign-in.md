# GWP-583: DevOps keeps its AI tool when a sign-in expires, and the /api/v1 body limit in the API docs

Two parts, one commit each: part 1 changes `alignDevopsRuntime` (apps/server), part 2 adds the body limit to
`docs/api/README.md`.

## Question

1. `alignDevopsRuntime` moves the DevOps engineer to another runtime when its own runtime is reported unavailable, for any
   reason, and never moves it back. When the cause is an expired sign-in or a usage limit, that is wrong. A move also
   carries the old model name to a runtime that does not know it. How can the server tell a paused runtime from a
   removed one, and which model should a move set?
2. What request body size does `/api/v1` accept on the app and on Guildwise Cloud, and what does a client get when a
   body is too large?

## Findings

### Part 1: the server already knows why a runtime is unavailable

The planning note says the runtime report has no reason field. That is not quite right. `RuntimeInfoSchema`
(`packages/shared/src/protocol/runner.ts:267`) carries the reason, and every current adapter fills it in:

| Field | Meaning | Who reports it |
| --- | --- | --- |
| `auth: 'expired'` | sign-in no longer works; "such a runtime is also reported `available: false`" | claude-code (when the monitors are on), codex, gemini, opencode (no provider key) |
| `usage: 'limited'` + `limitedUntil` | the model usage limit was hit; also reported `available: false` | claude-code, codex, gemini |
| `accounts[]` (`login: ok/expired/none`, `usage: ok/limited`) | per account; `available` is false only when no account is usable | claude-code, codex, gemini |
| `version: 'unknown'` | `--version` failed: the binary is missing or does not run | every CLI adapter (claude-code also uses `'blocked'` in mock/test mode) |
| runtime absent from the list | codex, gemini and opencode are registered only when their binary is found | runner adapter registry |

`hello` (`handlers.ts:1454`) and `runtimes.report` (`handlers.ts:1290`) both pass the whole `RuntimeInfo[]` to
`alignDevopsRuntime`. The function only declares `{ id; available }`, so it ignores the reason. The notices already read
these fields in the same handlers (`syncClaudeAuthNotice`, `syncClaudeUsageNotice`, `queries/setup-hub.ts:115`), so no
runner change and no new protocol field are needed. `queries/usage-limit.ts` (`activeUsageLimit`) reads the same stored
report and adds nothing for this decision.

Ambiguity to watch: gemini, opencode and codex report `auth: 'expired'` **also when the binary does not run** (their
`down()`/`unavailable()` helpers spread `auth` with `version: 'unknown'`). So `auth` alone cannot mean "paused". The
`version` field tells the two apart: a real version means the tool runs.

### Part 1: the model on a move

`alignDevopsRuntime` (`devops.ts:245`) sets `model = next.id === 'mock' ? 'mock' : String(a.model)`. It writes only
`runtime` to `AgentChanged` (plus `model: 'mock'` for the mock). Moving from gemini to claude-code keeps
`gemini-3.5-flash`. Moving from mock to claude-code keeps `mock`, which is what happens in
`devops-runtime-refused.test.ts:294` today.

What the code base already has for this:

- `isKnownChoice({runtime, model}, providers, extras)` (`packages/shared/src/models/choices.ts:229`): is this model valid
  on that runtime, using what the workstation reports.
- `findModelOption` (same file:188): the option and its `tier` (small, medium, large).
- `modelChoicesFor([runtime], providers, extras)` (same file:141): the runtime's options, built-ins merged with what the
  runner reports (gemini extras, opencode list, Claude Code backends, direct providers).
- `byTier` (`apps/server/src/sessions/board-state.ts:67`, private): the option closest to a wanted tier.
- `AgentChangesSchema` (`packages/shared/src/events/agent.ts:8`) accepts `model` and `effort` (nullable).
- The DevOps role default is `claude-code / sonnet / medium` (`roles/builtin.ts:602`), which is the "medium" tier.

### Part 2: the limits are as the card says

- App: `bodyLimit: 2 * 1024 * 1024` (`apps/server/src/app.ts:473`), with no route-level override under `/api/v1`
  (`apps/server/src/public-api` sets none). An oversized body gets Fastify's 413. The app error handler
  (`app.ts:540-574`) turns it into the usual JSON error: status 413, `{"error":{"code":"bad_request","message":"Request
  body is too large"}}`.
- Guildwise Cloud: on `origin/development` of the Guildwise-Cloud repository, `deploy/nginx/sites-available/guildwisehq.com`
  has `location ^~ /api/v1/ { client_max_body_size 1m; ... }`. Its `deploy/nginx/README.md` section "/api/v1 limits"
  (commits 87793e6 and c03a6e1, GWP-581) says: at most 1 MiB, refused with 413 before nginx connects to the app. The
  compose Caddy profile (`deploy/Caddyfile`) has the same 1 MiB. That nginx location has no JSON `error_page` for 413, so
  the client gets nginx's own plain HTML 413 page. Both figures match the card. (The Guildwise-Cloud working copy on this
  machine is on an older branch without the `/api/v1/` location. Read it from `origin/development`.)
- `docs/BLOG-API.md:39` already says "Body | 2 MB | 413" for the blog part of `/api/v1`. That is consistent with the
  app's limit.
- Nothing builds `docs/api` (no script or guide build reads it; one test only names it in a describe title). Test plan
  step 7 does not apply.
- R2.3 (optional): the OpenAPI `info.description` lives in `packages/shared/src/public-api/openapi.ts:342`, not in
  `openapi-docs.ts`. Changing it means regenerating `docs/api/openapi.json` and touching product code in the docs commit.
  **Recommendation: skip R2.3.** The guide is the place for this text, and the docs commit stays docs only.

## Options (part 1)

| Option | What | Verdict |
| --- | --- | --- |
| A. Read the reason from the report the function already receives | a small pure predicate on `RuntimeInfo` | **chosen**: no protocol or runner change; the same data the notices use |
| B. Look up `activeUsageLimit` and the stored notices in the DB | a second source, and it covers only usage | rejected: more queries, and auth is not there |
| C. Never move on `available: false`, only when the runtime is absent | simplest | rejected: a binary that no longer runs (`version: 'unknown'`) or an older runner would never move, which breaks R1.2 and three existing tests |
| D. Add a `reason` field to the protocol | explicit | rejected: the fields already exist; a runner change is out of scope |

Model on a move: keep the old model when `isKnownChoice` accepts it on the new runtime (R1.3 allows that). Otherwise
pick the new runtime's option closest to the old model's tier, defaulting to medium (the DevOps role default). For
claude-code that gives `sonnet`, for gemini `gemini-3.5-flash`, for codex `gpt-6.1-sol`, for the mock `mock`.

## Design

### 1. `apps/server/src/commands/devops.ts`

**a) The predicate** (exported, pure, next to `alignDevopsRuntime`):

```ts
/** `version` values a runner reports when the runtime's binary does not run (missing, broken) or is blocked. */
const NOT_RUNNING = new Set(['unknown', 'blocked']);

/**
 * The runtime is installed and runs but is paused for a while: its sign-in expired or its usage limit was hit (on the
 * main account or on every account). A runtime the report lacks, whose binary does not run, or that is unavailable for
 * any other reason is not paused. A paused runtime never moves the DevOps engineer.
 */
export function runtimePaused(r: AlignRuntime | undefined): boolean {
  if (!r || r.available) return false;
  if (r.version !== undefined && NOT_RUNNING.has(r.version)) return false;
  return (
    r.auth === 'expired' ||
    r.usage === 'limited' ||
    (r.accounts ?? []).some((x) => x.login === 'expired' || x.usage === 'limited')
  );
}
```

`AlignRuntime` is the widened parameter type, so the existing `{ id, available }` callers (the refused test) still compile:

```ts
type AlignRuntime = Pick<RuntimeInfo, 'id' | 'available'> &
  Partial<Pick<RuntimeInfo, 'version' | 'auth' | 'usage' | 'accounts' | 'models' | 'providers' | 'backends'>>;
```

(`RuntimeInfo` is exported from `@aom/shared`. Check the exact `accounts` item type there: Claude accounts use
`login`/`usage`. Codex and gemini `reg.infos()` use the same schema. Read `x.login` defensively if a type differs.)

**b) `alignDevopsRuntime`**: change only the "stays" test and the model:

```ts
export async function alignDevopsRuntime(ctx: Ctx, workstationId: string, runtimes: readonly AlignRuntime[]) {
  // SELECT also a.effort
  ...
  for (const a of list) {
    const mine = runtimes.find((r) => r.id === a.runtime);
    // A paused runtime (sign-in expired, usage limit) counts as here: it comes back, and the engineer waits for it.
    const here = available.some((r) => r.id === a.runtime) || runtimePaused(mine);
    if (here && (accepted(a.runtime) || fits.length === 0)) continue;   // unchanged rule
    const pool = ...; const next = ...;                                   // unchanged
    if (!next || next.id === a.runtime) continue;
    const { model, effort } = devopsModelOn(next, { runtime: a.runtime, model: String(a.model ?? ''), effort: a.effort ?? null });
    const eff = effectiveAgentRow({ runtime: next.id, model, ws_model_override: a.ws_model_override });
    ... changes: { runtime: next.id, ...(model !== a.model ? { model } : {}), ...(effort !== (a.effort ?? null) ? { effort } : {}) }
    ... runtimeReopenEvents(tx, a.id, eff.runtime, eff.model)              // unchanged, now with the new model
  }
}
```

Keep the early `if (available.length === 0) return;`. A paused runtime that DevOps may not use (for example the direct
runtime) still moves when an accepted runtime is available. That keeps the GWP-577 preference (R1.4).

**c) `devopsModelOn`** (exported, pure):

```ts
/** The model (and effort) the DevOps engineer gets on `next`: its own when `next` knows it, else the option of `next`
 *  closest to its model's size (medium when unknown, the DevOps role default), else its own (nothing to choose from). */
export function devopsModelOn(next: AlignRuntime, cur: { runtime: string; model: string; effort: string | null }) {
  const extras: RuntimeExtras = {
    ...(next.backends ? { backends: next.backends } : {}),
    ...(next.models ? { models: { [next.id]: next.models } } : {}),
  };
  if (isKnownChoice({ runtime: next.id, model: cur.model }, next.providers, extras))
    return { model: cur.model, effort: cur.effort };
  const options = modelChoicesFor([next.id], next.providers, extras).flatMap((g) => g.models);
  const tier = findModelOption({ runtime: cur.runtime, model: cur.model })?.tier ?? 'medium';
  const pick = closestByTier(options, tier) ?? options[0];
  if (!pick) return { model: cur.model, effort: cur.effort };
  const lv = pick.effortLevels;
  const effort = cur.effort && lv.includes(cur.effort) ? cur.effort : lv.includes('medium') ? 'medium' : (lv[0] ?? null);
  return { model: pick.id, effort };
}
```

Notes:
- `isKnownChoice` with `providers` undefined accepts any well-formed direct model. With an opencode list unknown it
  accepts any `provider/model`. That is fine: it is the same rule the pickers use.
- For claude-code, `modelChoicesFor` lists the built-ins before the backend groups, and the sort is stable, so `sonnet`
  wins over a same-tier backend model.
- The mock: `MODEL_CHOICES.mock` is `[mock]`, so the old `next.id === 'mock' ? 'mock'` special case falls out of the
  general rule. Remove the special case in both places (the `model` variable and the `changes` spread).

**d) Move `byTier`** from `apps/server/src/sessions/board-state.ts` to `packages/shared/src/models/choices.ts` as an
exported `closestByTier` (same body). Import it in `board-state.ts`, with no behaviour change, so the two places share it
instead of copying it. Do not export `TIER_ORDER` unless needed.

**e) Doc comments**: update the JSDoc of `alignDevopsRuntime` (paused runtimes stay; a move sets a fitting model) and
the sentence in `devopsHireEvent`'s JSDoc if it reads differently.

Nothing else changes: `runtimeReopenEvents`, `agents.ts`'s `devopsRuntimeReopen`, the handlers, `devopsHomeRuntimeProblem`
and the shared DevOps rule stay as they are (R1.4). The handlers need no change: they already pass the full report.

### 2. Tests (`apps/server/test/devops-runtime-align.test.ts`)

Extend the file with a second `describe` that uses the same world, runner and helpers. Add one helper that returns
`AgentChanged` payload `changes` (not only `runtime`), so the model can be asserted. The existing `noMove(report,
marker, markerId)` pattern proves "no move": messages on one connection are processed in order, so if the only
`AgentChanged` between them is the marker's, the first report changed neither runtime nor model.

Set the starting state with SQL, as `devops-runtime-refused.test.ts` does
(`UPDATE agents SET runtime=..., model=..., effort=... WHERE id=$1`).

1. **Expired sign-in stays** (AC1): engineer on `claude-code`/`opus`. Report
   `[{claude-code, available:false, auth:'expired'}, gemini available]`. Then marker `[gemini available]` (claude-code
   absent). Expect the only change between them to be the marker's move to gemini. Variant to add: gemini/codex style
   with `accounts: [{ login:'expired', ... }]` only, no top-level `auth`.
2. **Usage limit stays** (AC2): same, with `usage:'limited', limitedUntil:<future ISO>`.
3. **Tool removed moves with a fitting model** (AC3): engineer on `gemini`/`gemini-3.5-flash`/effort null. Report
   `[claude-code available]` (gemini absent). Expect runtime `claude-code`, model `sonnet` in the agents row **and** in
   the `AgentChanged` changes, `model !== 'gemini-3.5-flash'`. Also add a case where the runtime is present with
   `available:false, version:'unknown', auth:'expired'` (binary gone): it moves too.
4. **Model kept when valid**: a move where the old model is valid on the new runtime (for example via a reported
   gemini extra id, or mock to mock) keeps it. Optional, but it covers the "may be kept" branch of R1.3.
5. **Comes back** (test plan 4, optional): after case 1, report `claude-code` available again: no `AgentChanged`
   (use the `noMove` pattern).
6. **Reopen still happens on a real move**: already covered by `devops-runtime-refused.test.ts:290` ("the system path").
   Extend that test to assert the model is no longer `mock` after the move (it moves from mock to `both`). This guards
   the regression that the reopen now uses the new model.
7. **Pure unit tests** for `runtimePaused` (absent, available, `version:'unknown'` + expired, `'blocked'`, auth expired,
   usage limited, accounts only, no reason) and `devopsModelOn` (known kept, gemini to claude-code gives sonnet,
   claude opus to gemini gives a large gemini model, to mock gives mock, empty options keep the old model, effort
   rules). These can sit in the same test file without the world, or in a new `devops-runtime-model.test.ts`.

Existing tests that must stay green (AC4): every case in `devops-runtime-align.test.ts` reports `available:false` with
no reason, so those runtimes are not paused and behave as before. `devops-runtime-refused.test.ts` passes
`{id, available}` only. Also run `board-state` tests after moving `byTier` (`grep -rln "defaultModelFor"
apps/server/test`).

Run: `pnpm --filter @aom/server exec vitest run devops-runtime board-state`, then the apps/server suite as the brief
allows. Then `pnpm --filter @aom/server typecheck`, `pnpm --filter @aom/shared typecheck` and `pnpm lint`.

### 3. Docs (`docs/api/README.md`), second commit

Add to "Paging, rate limits and retries", or as a new short section "Request size" right after it. Suggested text:

> ## Request size
>
> A request body may be at most **2 MiB** on a self-hosted Guildwise HQ, and **1 MiB** on Guildwise Cloud. The app
> answers a larger body with 413 and the usual JSON error (`{"error": {"code": "bad_request", ...}}`). On Guildwise
> Cloud the cloud edge refuses a body over 1 MiB before it reaches the app, with a plain HTTP 413 page (HTML, not the
> JSON error). Handle a 413 by its status code and do not expect a JSON body. The largest valid request (a card with
> every text field full) is well under 1 MiB.

Optionally, for the same reason, add one line that the edge's per-address flood guard can also answer a plain 429
(Guildwise-Cloud README, "/api/v1 limits"). The card does not require it. Do not change `openapi.json` or `openapi.ts`
(R2.3 skipped, see above).

## Acceptance criteria to design

| Criterion | Where |
| --- | --- |
| Expired sign-in: runtime and model unchanged, test | `runtimePaused` (auth / accounts login) in the "stays" test; tests 1 and 7 |
| Usage limit: unchanged, test | `runtimePaused` (usage / accounts usage); tests 2 and 7 |
| Tool removed: moves to an accepted runtime with a model valid there, test checks both | absent or `version:'unknown'` is not paused; `devopsModelOn`; tests 3, 6 and 7 |
| Existing align tests and the server suite pass | reason-less reports behave as before; `{id, available}` callers still compile |
| Docs: 2 MiB app, 1 MiB Cloud | `docs/api/README.md` "Request size" |
| Docs: plain 413 at the cloud edge | same section |
| Two commits (server, docs) on development | commit 1: devops.ts, choices.ts, board-state.ts, tests; commit 2: docs/api/README.md |
| typecheck and lint | `@aom/server`, `@aom/shared`, `biome check` |

## Risks

- **Paused forever**: a runtime whose login is never renewed keeps the engineer on it, and DevOps requests are refused
  for that runtime until the owner signs in again. The constraint asks for exactly this. The existing sign-in and usage
  notices tell the owner. The case "a newer version is installed but the login is also expired" stays paused too, which
  is the conservative choice.
- **Older runners** that send no `auth`/`usage` keep the old behaviour (move on `available:false`). The server cannot
  tell the cause there, and moving is what R1.2 and the existing tests expect for a tool that does not run. This is a
  deliberate reading of the "unclear cause" constraint: the unclear case it means (expired sign-in reported as missing)
  does not occur with runners that report `auth`.
- **Overlap with GWP-576** (DevOps on gemini and codex, held at design, waiting for GWP-566): it changes the runtime
  guarantees in `packages/shared/src/models/runtimes.ts`, not `alignDevopsRuntime`. No dependency is needed. Whichever
  lands second may need a trivial merge of the JSDoc only.
- **Effort**: setting `effort` to null for a model without effort levels (gemini, haiku) is valid (`AgentChangesSchema`
  allows null), and the agents projector already applies it.
