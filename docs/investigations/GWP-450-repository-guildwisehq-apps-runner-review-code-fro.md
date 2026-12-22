# GWP-450: "could not read the pull request description" in every benchmark review

## Question

Every review in the offline review benchmark logs
`pr review <id>: could not read the pull request description: Cannot read properties of undefined (reading 'run')`
(63 of 63 on 2026-12-20, development at ac5cca35 and the GWP-392 branch). Which object is undefined, why, how should
the benchmark get the description without a git host call, and does the live PR review path have the same fault?

## Findings

### The undefined object: `forgeEnv.exec`

The chain, at base `ce7f97ae`:

1. `apps/runner/src/review/benchmark/run.ts:101-116` (`runBenchmarkInner`) builds `PrReviewCommands` with
   `forgeEnv: {} as ForgeEnv`. The cast hides that `ForgeEnv.exec` (an `Executor`) is required.
2. The benchmark payload (`run.ts:128-148`) has no `prBody` and no `workItem`.
3. `runPrReview` (`apps/runner/src/review/run.ts:376-385`) therefore calls `deps.intent(payload)`.
4. The `intent` closure in `PrReviewCommands.start` (`pr-review-commands.ts:199-209`) finds the staged clone (remote url
   `https://github.com/bench-local/<opaque>.git`) and calls `forgeForUrl({}, url)`.
5. `forgeForUrl` (`forge/index.ts:56-68`) does not look at the env: the url parses as GitHub, so it returns
   `new GitHubForge({})`, which has `changeIntent`.
6. `GitHubForge.changeIntent` -> `this.gh(...)` -> `this.env.exec.run(...)` (`forge/github.ts:109`). `exec` is
   undefined, so reading `.run` throws a `TypeError`.
7. `run.ts:382-385` catches it, logs the line and goes on with `prBody: unavailable`. The prompt says
   "Pull request description: not available" and "Linked card or issue: missing".

Why it was undefined: the GWP-392 design (section 4.2 of its report) assumed "in the benchmark, `forgeEnv: {}` gives
'unavailable'", and the comment at `pr-review-commands.ts:200` says the same. That is false: `forgeForUrl` builds a forge
from the url alone, and an empty env only fails when the forge first runs `gh`. So the offline benchmark actually tries
a git host call (it would run `gh pr view` if `exec` were there), which the benchmark must never do. `heads` never
reaches the forge in the benchmark only because every benchmark payload is a replay.

### Where the benchmark's description should come from

The benchmark case holds the intent itself:

- `benchmarks/review-defects/cases/<id>/card.md` (title, `## Description`, `## Acceptance criteria`), already loaded
  into `BenchSet.cards` by `loadSet` and written into the staged head commit message (`stage.ts:69`).
- From set 1.1 (GWP-393), an optional `pr.md` per case: the pull request body.
- The payload schema already has the field for it: `PrReviewRunPayload.prBody` is documented as "used instead of
  fetching it (benchmark and offline use only)" (`packages/shared/src/review/pr-review.ts:296`), and `workItem` takes a
  card. The GWP-392 design deferred "passing card.md as workItem" to GWP-393.

**GWP-393 already does this** (branch `guildwise/gwp-393-pr-review-upgrade-2-3-benchmark-set-1-1`, stage Test, same
group). It adds `intentPayload(setRoot, entry, prompt)` to `benchmark/run.ts`, built on
`benchmarks/review-defects/src/intent.ts` (`intentOf`, `parseCard`):

- current prompt: `prBody: intent.prBody ?? ''` (pr.md, empty for set-1.0 cases) and
  `workItem: { source: 'card', title, description, criteria }` from card.md;
- `--prompt baseline` (the pinned pre-intent prompt): `{}`, nothing.

With 393 the current-prompt benchmark never calls `deps.intent`, so the line disappears there and the card description
reaches the prompt. Its benchmark test already asserts the exact prompt per case, including the intent blocks.
What 393 does **not** fix: the baseline prompt still sends no `prBody`, so it still reaches `forgeForUrl({})` and
logs the same `TypeError` for every baseline review, and `{} as ForgeEnv` stays a trap for any future benchmark payload
without `prBody`.

### Live path (Runner -> PrReviewCommands)

Checked by reading; it does not have the fault:

- `runner.ts:1034-1054` sets `this.forgeEnv = { exec: this.exec, fetch, statusTokens, tokens, ssh, ghBin? }`.
- `runner.ts:1142-1159` builds `PrReviewCommands` with `forgeEnv: this.forgeEnv` and `scope: (plan) => this.scopeFor(plan)`.
- `start` uses `scope.forgeEnv`. `actorScope` (`forge/app-actor.ts:93-99` without an app, `121-124` with one) returns
  `base` or `{ ...base, app }`: `exec` is always there.
- `RunnerHost.startOne` (`host.ts`) only constructs the `Runner`; it does not touch the forge env.

So the live intent closure runs `gh pr view <n> --repo <owner/name> --json body,closingIssuesReferences`. But nothing
proves it: no test reaches `GitHubForge.changeIntent` or the `intent` closure of `PrReviewCommands` (the
`pr-review-run.test.ts` intent tests inject `deps.intent` directly; the commands test passes `forgeEnv: {} as never`).
The server does not send `prBody` for live runs (`apps/server/src/commands/pr-review-rounds.ts:222-293` sends only
`workItem`), so the live description always comes from the forge.

### Prompt fingerprint

- The template fingerprint (`benchmark/fingerprint.ts`, `promptFingerprint()` over `PROMPT_HASH_INPUT`) does **not**
  change with this card: `PROMPT_HASH_INPUT` already has a present `prBody` block and this card changes no template.
- The per-case prompt (`start.json` `messageSha256`) **does** change against the 2026-12-20 run for every case: it
  now holds the case's PR body block (empty description for set-1.0 cases) and the card from card.md instead of
  "not available" / "missing". That change arrives with GWP-393's `intentPayload`; this card keeps it and makes it the
  only source. Benchmark results from before 393 + 450 are not comparable per case to results after. Say this on the
  card at handoff from build.

## Options

| | Option | For | Against |
|---|---|---|---|
| A | 450 adds its own `prBody` from `set.cards` in `benchmark/run.ts` | Independent of 393 | Duplicates and conflicts with 393's `intentPayload` (same lines of `run.ts`); a second, different mapping of card.md (prBody vs workItem). |
| B | Catch the `TypeError` in the closure | Small | Forbidden by the card; hides the false `{}` env. |
| C | **Depend on 393 for the case data; 450 removes the fake env: `forgeEnv: ForgeEnv \| null`, the benchmark passes `null`, no forge is ever built without one; tests for the benchmark, live and failure paths** | Fixes the cause (the cast that lied about a required dependency); the offline benchmark cannot reach a forge by construction; no duplicate intent mapping | Waits for 393 to merge (in Test now, same group and builder) |

## Recommendation: option C, after GWP-393

Block GWP-450 on GWP-393 (recorded as a dependency). Build on development after 393 has merged.

### Design

**1. `apps/runner/src/review/pr-review-commands.ts`**

- `PrReviewCommandsEnv.forgeEnv: ForgeEnv | null`, doc: "null: this run has no git host (the review benchmark): heads
  come from replay commits and the description from the payload; nothing is read from a host."
- Move the intent closure out of `start` into an exported function so it can be tested on its own and is the one
  thing `start` passes:

```ts
/** The pull request description and closing issue, read from the git host with the run's forge env. */
export function forgeIntent(
  forgeEnv: ForgeEnv,
  findRepo: PrReviewCommandsEnv['findRepo'],
): (p: PrReviewRunPayload) => Promise<FetchedIntent> {
  return async (p) => {
    const repo = await findRepo(p.remoteUrlNormalized);
    const hit = repo ? forgeForUrl(forgeEnv, repo.remoteUrl) : null;
    if (!hit?.forge.changeIntent) return { prBody: { state: 'unavailable' }, issue: null };
    const got = await hit.forge.changeIntent(hit.repo, String(p.prNumber));
    return {
      prBody: got.body.trim() ? { state: 'present', text: got.body } : { state: 'empty' },
      issue: got.issue,
    };
  };
}
```

- In `start`: `...(e.forgeEnv ? { intent: forgeIntent(e.forgeEnv, e.findRepo) } : {})` (no `intent` dep at all without
  a forge env). In `heads`, a non-replay payload with `e.forgeEnv === null` throws
  `new Error('this run has no git host: only a replay can be reviewed')` before `forgeForUrl`.
- Delete the false comment "the benchmark's empty forge env reads as not available".
- `FetchedIntent` is exported from `./run.ts` already; import the type.

**2. `apps/runner/src/review/benchmark/run.ts`** (post-393)

- `forgeEnv: null` instead of `{} as ForgeEnv`; drop the `ForgeEnv` import.
- Keep 393's `intentPayload` as the only description source. Current prompt: always `prBody` (pr.md or `''`) and the
  card `workItem`. Baseline: nothing; with no forge env there is no `intent` dep, so the run reads "unavailable"
  silently, which the baseline renderer never shows (correct: the pre-intent reviewer never saw it).

**3. `apps/runner/src/review/run.ts`** (`runPrReview`, step 3b)

- Keep the catch and its exact line for real read failures
  (`could not read the pull request description: <reason>`).
- Add one line when the description is empty, so the "no description" case is stated:
  `pr review <id>: the pull request has no description` (from the payload or the forge, `state === 'empty'`).
- No other change: no broader try/catch, no prompt text change.

**4. No change** to `runner.ts`, `host.ts`, `post.ts`, markers, the server, shared or web. Live wiring stays
`forgeEnv: this.forgeEnv` (type-compatible with `ForgeEnv | null`). Test stubs that pass `forgeEnv: {} as never`
(`pr-review-run.test.ts:423`, `pr-review-cancel.test.ts`, `post-as-devops-ops.test.ts`) should pass `null` where they do
not need a forge; the `pr-review-run.test.ts:437` comment then becomes "no git host here".

### Tests (all unit, apps/runner, vitest)

1. **Benchmark path, the one that failed** (`test/review-benchmark-run.test.ts`): pass
   `log: (l) => logs.push(l)` to the existing `runBenchmark` call. Assert no line contains
   `could not read the pull request description` and none contains `TypeError`/`reading 'run'`. Assert that the prompt
   of a case whose card has a description (e.g. `cross-01`, "unknown SKU returns 404") contains that description text.
   On `ce7f97ae` the log assertion fails (one line per review). If a cheaper second run is needed for the baseline prompt,
   run one case (`loadSet(SET_ROOT, { caseIds: ['cross-01'] })`, `samples: 1`, `prompt: 'baseline'`) and assert the
   same log check; that is the path that still fails on 393 without this card.
2. **No forge without a forge env**: build `PrReviewCommands` the way `runBenchmarkInner` does (`forgeEnv: null`) and
   run a non-replay payload: it fails with "no git host" and `forgeForUrl`/`GitHubForge` is never reached
   (`vi.spyOn` on the forge module or a `GitHubForge.prototype.changeIntent` spy).
3. **Live path** (new `test/pr-review-intent-forge.test.ts`, or in `pr-review-run.test.ts`):
   - `forgeIntent` with a `ForgeEnv` built like Runner's (`exec` = a `FakeExec` as in `pr-replay-runner.test.ts:22-29`,
     `tokens: new MemoryTokenStore()`, `fetch`, `processEnv: {}`) and passed through `actorScope(env, null, undefined)`
     like `scopeFor` does. The fake answers `gh pr view 7 --repo acme/toy --json body,closingIssuesReferences` with
     `{"body":"Adds the thing.","closingIssuesReferences":[]}`. Expect `{ state: 'present', text: 'Adds the thing.' }`.
     Also cover a same-repo closing issue (`gh issue view`) -> `issue` set.
   - One full `PrReviewCommands.run` with that forge env and `scope`, a scripted adapter, a non-offline payload, a
     reviewer token in `MemoryReviewerTokenStore`, and a local host/clone pair (the benchmark's `stageCase` or a tiny
     git fixture with `refs/pull/7/head`; `findRepo` returns the clone with a `https://github.com/acme/toy.git` remote
     url, as the benchmark does). The fake also answers `--json headRefOid,baseRefOid`. Assert the prompt contains
     "Adds the thing." and no log line contains "could not read". If the full run proves impractical, the `forgeIntent`
     unit test plus a check that `start` passes `forgeIntent(e.forgeEnv, …)` (spy) is the minimum.
4. **Negative**: the fake answers `body: ""` -> the review completes, the prompt says the description is empty, one
   log line "has no description". The fake exits 1 (`gh pr view failed`) -> the review completes, exactly one
   `could not read the pull request description: gh pr view failed: …` line, no `TypeError`.
5. Run the whole apps/runner suite, including review-benchmark-run/-cli/-classify/-compare/-keep-alive.

### Acceptance criteria mapping

| AC | Where |
|---|---|
| Undefined object and reason named | This report, "Findings"; the builder repeats it in the build handoff. |
| No "could not read…" line in a default-set run | 393's `intentPayload` gives every current-prompt payload a `prBody`; this card removes the forge from the benchmark (`forgeEnv: null`), so baseline runs cannot log it either. Test 1. Manual run (below). |
| Description reaches the benchmark prompt | 393's `workItem`/`prBody`; test 1 asserts the card description in the cross-01 prompt. |
| Test of the failing benchmark path, fails before the fix | Tests 1 and 2 (`PrReviewCommands` built as `runBenchmarkInner` builds it). |
| Live path reads the description into the prompt | `forgeIntent` + test 3. |
| Empty description / forge failure: run finishes, one clear reason, no TypeError | `run.ts` empty-description line + existing catch; test 4. |
| Existing runner tests pass | Test 5. |

### Manual check (owner or tester, needs a model)

`pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 1 --yes --out <dir>`,
then `grep -c "could not read the pull request description"` on the log: expect 0. `meta.prompt` hashes equal the
393 run's; per-case `start.json` `messageSha256` differ from 2026-12-20 (see "Prompt fingerprint").

### Risks

- **Order**: 393 must merge first; it rewrites the same lines of `benchmark/run.ts` and its tests. If 393 were dropped,
  fall back to option A inside this card: in `runBenchmarkInner` pass `prBody` from `parseCard(set.cards.get(id)).description`
  (prefer moving `parseCard` from 393 rather than writing a second parser) and keep the rest of the design.
- GWP-426 also edits `benchmark/run.ts`/`cli.ts`: expect a textual merge, no semantic clash.
- `GitHubForge.gh` calls `assertLimit('api', …)` and `privateGhFor(host)`: in tests with no repo limit or private gh
  configured these pass through; check before relying on it.
- The new "has no description" line appears once per set-1.0 case in benchmark logs (those cases have no pr.md). That
  is true and intended; it is not the "could not read" line.
