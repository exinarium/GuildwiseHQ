# GWP-315: Seeded-defect review benchmark (3c-2), runner and report

This is the design for the runner. It sends every case of the frozen seeded-defect set (GWP-314, 3c-1) through the production review path, classifies each sample and reports catch rate, misses and false alarms for each reviewer model.

**Revision 2 (assumption review after GWP-314 landed).** The set landed as the workspace package `@aom/review-benchmark` at `benchmarks/review-defects/`. It differs from the first draft's assumptions in three ways:
- the path (A1);
- the manifest shape: one shared fixture instead of per-case base trees, `card` is a path to `card.md`, hyphenated categories, a list of match locations, and a set-level `blockingSeverity` (A2);
- the matching rule: keyword groups are AND, keywords within a group are OR, by substring (A4).

The package also exports the scoring (`scoreCase`), the checkout builder (`materialiseCase`) and the checksum (`computeChecksum`). The runner now reuses them instead of reimplementing them. The changed sections are §4.1, §4.2, §4.3, §4.5, §4.6, §4.7, §6 and the assumptions table. The choice of path (§2, §3, the CEO decision) is unchanged.

## 1. The questions

1. Which production entry point counts as "the normal review stage"? The runner must call that one.
2. Can it be called outside the board flow with no production change? If not, what is the smallest behaviour-neutral seam?
3. How does the run stay isolated: no cards, PRs, pushes, ledger entries, notifications or review-cap use?
4. What should the classifier, the report and compare mode look like, and where does the code live?

## 2. Findings

### 2.1 There are two "review" paths, and only one matches the card

| | Board card Review stage | PR review (`runPrReview`) |
|---|---|---|
| What runs it | An agent shift (workflow `code`, stage `review`, role `reviewer`, Opus at high effort) started by the supervisor | `pr_review.run` runner command → `Runner` command handler (`runner.ts:6249`) → `PrReviewCommands.run` → `start` → `runPrReview` |
| Used for | Card review on the board | Live PR-only review rounds (`pr-review-rounds.ts`) **and** the offline 20-PR replay (`pr-replays.ts`, `offline: true` + `replay` block) |
| Prompt / instructions | `REVIEWER_INSTRUCTIONS` in `packages/shared/src/roles/builtin.ts` plus the shift brief | `renderReviewerPrompt` / `renderReviewerInstructions` in `apps/runner/src/review/instructions.ts` |
| Output | `aom review approve|changes` with score, risk, checklist and free-text note. No structured findings with lines | `===REVIEW-JSON===` block → `parseReviewerOutput` → findings `{path, line, severity high/medium/low, title, body}` |
| Sandbox | The shift sandbox on a card worktree | `prepareReviewerRun` / `reviewerPolicy` (read-only standalone checkout, offline shell) |
| Sees | The whole card, handoffs and the worktree | The PR **title** (fenced as untrusted), `pr.diff` and the read-only checkout |

The card names `runPrReview`, `renderReviewerPrompt`/`renderReviewerInstructions`, `parseReviewerOutput`, `reviewerPermissions`/`reviewerPolicy`, `PrReviewCommands`, `safeUsage` and `ReviewerOutput`. All of these belong to the **PR-review path**. The board Review stage has none of them (no parser, no per-line findings, no `FindingSeverity`), so its output cannot be classified by "file + line window + reason". The landed 3c-1 scoring (`scoreCase`) takes `ReviewerFinding[]`, the PR-review parser's output type, which confirms the choice.

**Confirmed, and decided by the CEO:** the board's card Review stage does **not** use `runPrReview`. The benchmark measures the PR-review path through the runner-side `PrReviewCommands.run(payload)`. The README, the report header and the handoff must say plainly that it measures the PR-review path and not the board Review shift. They must also say that the reviewer sees the title, the diff and the checkout, with the card text in the head commit message. Benchmarking the board Review shift is a separate backlog item.

### 2.2 The production replay mode allows a call with no production change

`PrReviewCommands.start` (`pr-review-commands.ts:154`) already supports an offline run of an already merged PR (`payload.offline: true` + `payload.replay {headSha, mergeCommitSha}`). The 20-PR replay uses it today. In that mode:

- `heads` goes to `resolveReplayBase` (`replay-base.ts`). That function reads only the clone's `origin` remote through the private merge repository, with no forge or GitHub API call. The base is `merge-base(mergeCommit^1, head)`.
- `prepareReviewerRun` is called with `requireToken: !offline && !onApp` = `false`, so no reviewer token is needed.
- `prepareReviewerRun` still requires `parseRemote(remoteUrlNormalized).kind === 'github'` (a string check only) and `sandboxState === 'enforced'`.
- `createReviewCheckout` fetches `refs/pull/<n>/head` and the base ref from the clone's `origin` into the private merge repository. It then builds a standalone checkout at `paths.reviews/<runId>/checkout`, which has no remote. That `origin` can be a local bare repository, exactly as `reviewer-sandbox.test.ts` does with a local `host.git`.
- `runPrReview` never posts (`post`/`notice` are separate commands the server sends). It returns the parsed findings, `changedLines` and `usage` (from `safeUsage`).

So the benchmark builds a tiny local "git host" per case, shaped like a merged PR, and calls **`new PrReviewCommands(env).run(payload)`**. That is the same class and method the runner's command handler calls, with the same prompt, instructions, sandbox, policy, parser, timeout and cleanup. **No production code changes, so no seam is needed.** Only the payload's `model` (and `runtime`) varies.

### 2.3 Other facts the builder needs

- `pr-review-run.test.ts` already reaches `runPrReview` with a scripted fake `RuntimeAdapter` (`sessionOf`, `startChat`). The scripted fake there is the right model for the mock reviewer. `apps/runner/src/adapters/mock-agent.ts` is a shift-script agent (it reads `brief.card.fields.mock`), not a chat reviewer, so it does not fit.
- `readSession` (`delegate/delegate.ts:1127`) takes the reviewer's text as `final ?? concatenated deltas`. `runPrReview` does not return the raw output the parser reads, so the benchmark captures it with a pass-through adapter wrapper (§4.4).
- The reviewer sandbox's `denyRead` masks **the runner's data dir** (`ctx.runnerRoot` = the adapter's `paths.root`) and home secrets. It does not mask arbitrary folders in the owner's home. Two consequences:
  1. The benchmark **must** use the real runner `paths`. Rooting the adapter at a private benchmark dir would un-mask the real `config.json` and secrets for the reviewer.
  2. The GuildwiseHQ clone (with `benchmarks/review-defects/manifest.json` and `oracles/`) is not masked from the reviewer's shell. The prompt never points there, but a curious model could find it. §4.6 adds a contamination check.
- Daily review cap: counted on the server (`pr-review-cap.ts`, `pr_review_runs` rows). The benchmark never contacts the server, so the counter cannot move.
- Card 3a (report format) has no code in the repository, so the report uses plain tables. The README says so.
- **The landed 3c-1 package** (`benchmarks/review-defects/`, `@aom/review-benchmark`, already a workspace member through `benchmarks/*`) exports these:
  - `loadManifest(root)` (zod `ManifestSchema`), `isSeeded`, `computeChecksum(root)`;
  - `materialiseCase(root, manifest, entry, dir, { variant: 'change' })` and its `git` helper (no user config, no hooks, fixed dates and identity);
  - `scoreCase(entry, findings, blockingSeverity)` with `classifyFinding`, `atRightPlace`, `hasRightReason`, `normPath` and `severityAtLeast`.

  Its README is the contract: the checkout is built with `materialiseCase`; never the manifest, `oracles/` or `cases/` in it; `card.md` is the card text; the checkout directory name must not contain the case id or the category; results are comparable only for the same version and checksum. The set has 21 cases: 16 seeded (4 per category) and 5 clean. Titles are unique.

## 3. Options compared

| Option | Same path as production | Production change | Isolation | Classifiable | Verdict |
|---|---|---|---|---|---|
| A. `PrReviewCommands.run` in replay mode against a staged local merged PR | Yes: the runner's own entry point, the same code as the 20-PR replay | None | Total: no server, no forge, local `origin` | Yes (structured findings) | **Recommended** |
| B. Call `runPrReview` directly with hand-built `deps` (copy of `start`'s `heads`/`prepare`/`dispose`) | Same model-facing code, but duplicates `start`'s wiring, which can drift | None | Same | Yes | Fallback only if A hits an unexpected blocker |
| C. Extract a seam in `PrReviewCommands` (e.g. an injectable `heads`) | Yes | Small, but a change to production review code | Same | Yes | Not needed. A already works without it |
| D. Drive the board Review shift (`aom review`) | Board stage | Large: fake server endpoints, shift brief, no structured output | Hard (card/ledger writes are the stage's job) | No (free text, needs an LLM judge) | Out of scope. Separate card |

## 4. Design

### 4.1 Location and layout

The runner needs runner internals (adapters, paths, merge repository, `PrReviewCommands`), so the code lives in the runner app and is invoked as a hidden runner CLI command. Everything about the set (the schema, checkout building, the matching rules, the checksum) is **imported from `@aom/review-benchmark`, never copied**, so 3c-1 stays the single source of truth for the definitions.

```
apps/runner/src/review/benchmark/
  manifest.ts     loadSet(root): loadManifest + computeChecksum check + card.md text per case → BenchSet (thin)
  stage.ts        materialise one case as a local merged PR (host.git + clone) via materialiseCase, cached per checksum
  tee.ts          pass-through RuntimeAdapter wrapper that records the start input and every runtime event
  run.ts          runBenchmark(): plan, loop models × cases × samples, call PrReviewCommands.run, write sample files
  classify.ts     sample → verdict: errored/contaminated handling + scoreCase from @aom/review-benchmark
  summarise.ts    pure aggregation (per model / category / case, rates, Wilson 95 % interval)
  report.ts       result.json (zod schema, versioned) + report.md
  compare.ts      compare two result.json files → compare.json + compare.md, refusal/warning rules
  fingerprint.ts  prompt/instructions hashes, GuildwiseHQ commit + dirty flag
  cli.ts          argument parsing, confirmation, CI guard; wired from apps/runner/src/cli.ts
apps/runner/test/
  review-benchmark-classify.test.ts
  review-benchmark-run.test.ts        (mock e2e over the full 3c-1 manifest + isolation + leak + prompt identity)
  review-benchmark-compare.test.ts
  review-benchmark-cli.test.ts        (plan/confirmation/CI guard, no model)
  helpers/scripted-reviewer.ts        (fake adapter, modelled on pr-review-run.test.ts)
benchmarks/review-defects/README.md    (add a section "Running the benchmark"; the rest of the file is 3c-1's)
.gitignore                             + benchmarks/review-defects/results/
```

**Dependency wiring (new in revision 2):**
- `apps/runner/package.json` gets `"@aom/review-benchmark": "workspace:*"`. Builders cannot edit `package.json` or the lockfile, so ask DevOps to add it in the worktree (`aom devops install pnpm add @aom/review-benchmark@workspace:*` for the `@aom/runner` package) and commit the resulting `package.json` and `pnpm-lock.yaml`.
- `apps/runner/tsup.config.ts`: change the first build's `noExternal` from `['@aom/shared']` to `['@aom/shared', '@aom/review-benchmark']`. The package exports TypeScript source (`./src/index.ts`) and is not published, so it must be bundled like `@aom/shared`. It depends only on `@aom/shared` and `zod`.
- Type-checking needs no change: `tsconfig.base.json` already has `allowImportingTsExtensions` and `moduleResolution: bundler`, which the package's `.ts` imports need.
- `results/` sits outside the checksummed dirs (`fixture/`, `cases/`, `oracles/`), so results never change the set's checksum.

### 4.2 Command

```
guildwise-runner review-benchmark run \
  --set benchmarks/review-defects            # the set root (the folder holding manifest.json); default: this path
  --model sonnet [--model opus ...]          # required, repeatable; no default model ever
  [--runtime claude-code]                    # default claude-code
  [--samples 3]                              # default 3, 1..20
  [--cases id1,id2]                          # optional subset (the report marks the run as partial)
  [--out <dir>]                              # default <set>/results/<UTC stamp>
  [--concurrency 1]                          # default 1, max 4
  [--resume <dir>]                           # re-run only samples with no completed record
  [--dry-run] [--yes]
  [--data-dir ... --pairing ...]             # same pairing selection as reviewer-token

guildwise-runner review-benchmark compare <a/result.json> <b/result.json> [--threshold 15] [--force] [--out <dir>]
```

Dev invocation from the source tree: `pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run ...`. The command is registered with `{ hidden: true }` next to `reviewer-token`. `--set` takes the root folder because every 3c-1 helper takes `root`. `--manifest <root>/manifest.json` may be accepted as an alias.

The `run` command does these steps in order:
1. Refuses when no `--model` is given, or when `process.env.CI` is set (so a paid call can never start from CI).
2. Loads the set with `loadManifest(root)`, then calls `computeChecksum(root)`. If the result differs from `manifest.checksum`, it refuses ("the set was changed without a new version"). It also warns if `VERSIONS.md` has no row for `manifest.version`.
3. Prints the plan: `21 cases × 2 models × 3 samples = 126 review calls (timeout 10 min each)`, plus the manifest version and checksum and the prompt hash. With `--dry-run` it stops here. Without `--yes` it asks for `y` on a TTY and refuses on a non-TTY.
4. Builds the real adapter and checks `sandboxStatus().state === 'enforced'` and `accountGate('main')` once up front. If either fails, it refuses the whole run instead of producing 126 errored samples.

### 4.3 Staging a case as a merged PR (`stage.ts`) (revised)

There are no per-case base trees: every case is the shared `fixture/` plus `cases/<id>/change.patch`. The 3c-1 contract says to build the reviewer's commits with `materialiseCase`, and `stage.ts` does so.

Workspace: `<runner dataDir>/benchmarks/review/<checksum hex[:16]>/<opaque>/`, with `opaque = sha256(checksum + ':' + caseId).slice(0, 12)`. The 3c-1 contract forbids directory names that contain the case id or the category. The real reviewer checkout is `paths.reviews/<runId>/checkout` anyway, but the clone path is visible in logs and in `git` errors, so it stays opaque. Keep a `staged.json` index (caseId → opaque dir) in the checksum folder. Everything sits inside the runner data dir, which every agent sandbox masks. Each case is built once and reused across samples and models.

1. `seed/`: `materialiseCase(root, manifest, entry, seedDir, { variant: 'change' })`. This gives **B** ("Initial import" = `fixture/`) and **H** (the change, with message = the title) on `main`, with fixed dates and identity. Never pass `withOracle`, `fix` or `mutant`.
2. Put the card text in the head commit: `git(seed, ['commit', '--amend', '-q', '-F', <root>/cases/<id>/card.md])`, using the exported `git` helper so the date, identity and SHA stay deterministic. `card.md` starts with `# <title>` and holds the description and acceptance criteria. This carries the card text the way a real PR's commits carry the author's text (the CEO condition). `materialiseCase` alone puts only the title there.
3. `git branch pr` (= H), then `git reset -q --hard HEAD~1` (main = B), then `git merge --no-ff -q -m "Merge pull request #1" pr`. This gives **M**. Use the `git` helper for every step.
4. `host.git`: `git init --bare -q`, then from `seed/`: `push <host> main pr:refs/pull/1/head`.
5. `clone/`: `git clone -q <host> clone` (origin = the local path).
6. Write `staged.json` entry = `{caseId, dir, headSha: H, mergeCommitSha: M, baseSha: B, changedFiles}`. Before reuse, verify that `host.git` still has those refs. If not, rebuild.

The review checkout that `createReviewCheckout` builds fetches only `refs/pull/1/head` and the pinned base, so it holds B and H. M, `main` and the seed repository never reach the reviewer. Nothing from `cases/` other than `card.md` (as a commit message), and nothing from `oracles/` or `manifest.json`, is ever read into staging.

### 4.4 One sample = one production call (`run.ts`, `tee.ts`)

```ts
const env: PrReviewCommandsEnv = {
  paths,                                   // the REAL runner paths (see 2.3)
  adapters: new Map([[runtime, tee.adapter]]),
  tokens: emptyReviewerTokenStore,         // never read: offline run, requireToken = false
  forgeEnv: {} as ForgeEnv,                // never read in replay mode
  findRepo: /* resolve remoteUrlNormalized → the staged clone, in the shape PrReviewCommandsEnv declares */,
  gitAuth: async () => ({ args: [], env: {} }),
  sandboxState: () => (real instanceof ClaudeCodeAdapter ? real.sandboxStatus() : UNAVAILABLE),
  fetch: (() => { throw new Error('the benchmark makes no HTTP call'); }) as typeof fetch,
  log,
};
const payload = PrReviewRunPayloadSchema.parse({
  runId: randomUUID(), projectId: BENCH_PROJECT_ID, prReviewId: randomUUID(), projectRepoId: BENCH_REPO_ID,
  remoteUrlNormalized: `github.com/bench-local/${opaque}`,          // parseRemote → github, never contacted
  prNumber: 1, baseRef: 'main', title: entry.title, reviewer: 'first',
  runtime, model, timeoutMs: PR_REVIEW_TIMEOUT_MS, offline: true,
  replay: { replayId: randomUUID(), replayPrId: randomUUID(), headSha: H, mergeCommitSha: M },
});
const result = await new PrReviewCommands(env).run(payload);   // the runner's own entry point
```

The remote slug uses the opaque name, never the case id or the word "benchmark".

- **Adapter construction.** Use `buildAdapters(config, paths, undefined, credentials)` from `adapters/registry.ts`, the same factory the runner uses. `credentials` comes from `resolveClaudeCredential(new ClaudeCredentialStore(claudeFile(paths.secrets)), config.runtimes['claude-code'])`, mirroring `runner.ts:1065`. Call `setMergeRepoRoot(join(paths.root, MERGE_REPO_DIR))` first, as `runner.ts:915` does. If the adapter needs more runner wiring than this, copy it from `runner.ts`, never from a test.
- **`tee.ts`.** `teeAdapter(real)` returns a `Proxy` that forwards everything bound to `real` and wraps only `startChat`. The wrapper records `{message, instructionsMarkdown, instructions, cwd, agent.model}` and returns a `Proxy` over the session whose `events()` yields every event unchanged while it appends it to an array. `stop`/`usage` are forwarded. Nothing is added, dropped or reordered, so behaviour stays identical. `rawText` is computed with the same rule as `readSession` (`final ?? deltas`).
- **Per-sample files** (`<out>/samples/<model>/<caseId>/<n>/`), written as soon as the sample settles so a crash or `--resume` loses nothing:
  - `run-result.json`: the `PrReviewRunResult` exactly as returned
  - `final.txt`: the raw text the parser read
  - `events.jsonl`: every runtime event
  - `start.json`: the start input minus env, plus `messageSha256`
  - `transcript.jsonl`: moved from `paths.shiftLogs/pr-review-<runId>.jsonl` if present
  - `classification.json`: the verdict, the per-finding classes, plus `rawRef` paths
- **No retries.** Timeouts and failures are recorded as errored (with `code`/`phase`). `--resume` re-runs them on purpose. Samples run in order (model → case → sample). With `--concurrency > 1`, samples of different cases may overlap (the clone's repo lock serialises samples of the same case).

### 4.5 Classifier (`classify.ts`) (revised: delegates to 3c-1)

The matching rules are 3c-1's and are already implemented and exported in `benchmarks/review-defects/src/match.ts`. `classify.ts` must **not** reimplement them. It adds only what 3c-1 does not cover (errored and contaminated samples) and maps the result:

```ts
import { scoreCase, classifyFinding, isSeeded, type Manifest } from '@aom/review-benchmark';

function classifySample(manifest: Manifest, entry, sample: { result: PrReviewRunResult; contaminated: boolean }) {
  if (sample.contaminated) return { verdict: 'errored', reason: 'contaminated' };
  if (sample.result.outcome !== 'completed') return { verdict: 'errored', reason: sample.result.outcome, code: ... };
  const score = scoreCase(entry, sample.result.findings, manifest.blockingSeverity);
  // seeded: score.outcome 'caught' | 'caught-wrong-reason' | 'missed'; underRated = score.severityMet === false;
  //         extraFindings / extraFindingsAtOrAboveBlocking from the score;
  //         perFinding = findings.map(f => classifyFinding(entry, f))   // 'match' | 'right-place-wrong-reason' | 'elsewhere'
  // clean:  score.outcome 'clean' | 'false-alarm'; falseAlarms; belowThreshold (= notes)
}
```

What this means, quoted from the 3c-1 README so that the report and our README state it the same way:
- **Right place**: one of the case's `match.locations` (path after `normPath`, which strips a leading `./` or `/`), with the line within `[startLine - lineWindow, endLine + lineWindow]` in new-file line numbers. A null line counts when `fileLevel` is set.
- **Right reason**: every keyword group has at least one keyword as a case-insensitive **substring** of title + body. Groups are AND, keywords within a group are OR.
- **Severity**: not part of the match. A caught finding below `minSeverity` is reported as under-rated.
- **False alarm**: a clean case with any finding at or above the set-level `manifest.blockingSeverity` (`medium` in 1.0.0). Findings below it are counted as notes.
- **Extra finding**: a finding on a seeded case that is not at any location.
- Errored samples (timeout, failed incl. `bad_output`/`model_error`, contaminated) never get a score and never count as missed.

Verdict names in our JSON keep 3c-1's spelling: `caught`, `caught-wrong-reason`, `missed`, `clean`, `false-alarm`, `errored`. Categories are 3c-1's: `edge-case`, `weak-test`, `cross-module`, `security`, `clean`.

### 4.6 Leak prevention and contamination

- Payload: `title` = the manifest title only. The checkout holds B and H only. H's commit message is `card.md`, and B's is "Initial import". The oracle, the manifest and the expected findings are never copied into staging: `stage.ts` uses `materialiseCase` with `variant: 'change'` and no `withOracle`, plus `card.md` as the commit message.
- Contamination check per sample: after the sample, scan `events.jsonl` (tool calls and their output) for any of these:
  - the absolute path of the set root;
  - the string `review-defects`;
  - `manifest.json`;
  - `oracles/`;
  - the case's `expectedFinding` text;
  - its oracle file's contents (first non-trivial line).

  A hit marks the sample `errored` with `reason: 'contaminated'`. It is listed in the report and never counted as caught. Do not flag a bare `oracle` word or the fixture's own `package.json`.

### 4.7 Result JSON (`report.ts`, zod `ReviewBenchmarkResultSchema`, `schema: 'review-benchmark-result/1'`)

```jsonc
{
  "schema": "review-benchmark-result/1",
  "meta": {
    "set": { "root": "benchmarks/review-defects", "name": "seeded-defect-review-benchmark", "version": "1.0.0",
             "frozenOn": "2026-12-18", "checksum": "sha256:...", "declaredChecksum": "sha256:...", "blockingSeverity": "medium" },
    "path": "PR review (PrReviewCommands.run, offline replay); not the board Review shift",
    "inputs": "title + diff + read-only checkout; card text (card.md) in the head commit message",
    "guildwiseCommit": "<sha>", "dirty": false, "dirtyPaths": [],
    "runnerVersion": "...",
    "prompt": { "promptHash": "sha256:...", "instructionsHash": "sha256:...", "combinedHash": "sha256:..." },
    "models": [{ "runtime": "claude-code", "model": "sonnet" }],
    "samples": 3, "timeoutMs": 600000, "cases": 21, "partial": false,
    "startedAt": "...", "finishedAt": "..."
  },
  "models": [{
    "runtime": "claude-code", "model": "sonnet",
    "counts": { "seededSamples": 48, "cleanSamples": 15, "completed": 61, "errored": 2, "timedOut": 1, "failed": 1, "contaminated": 0 },
    "catchRate": { "caught": 30, "of": 47, "rate": 0.638, "ci95": [0.50, 0.76] },
    "byCategory": { "edge-case": { "caught": 8, "of": 12, "rate": 0.667 }, "...": {} },
    "caughtWrongReason": 3, "underRated": 2,
    "missesByCase": [{ "caseId": "edge-03", "missed": 2, "of": 3 }],
    "falseAlarm": { "samples": 1, "of": 14, "rate": 0.071 },
    "notesOnClean": 4,
    "extraFindings": { "total": 14, "atOrAboveBlocking": 5, "perSeededSample": 0.3 },
    "perCase": [{ "caseId": "edge-01", "category": "edge-case", "hits": 2, "completed": 3, "errored": 0, "verdicts": ["caught","missed","caught"] }],
    "usage": { "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "costUsd": 0, "samplesWithUsage": 61 }
  }],
  "samples": [{ "model": "sonnet", "caseId": "edge-01", "sample": 1, "runId": "...", "verdict": "caught",
                "findingClasses": ["match", "elsewhere"], "underRated": false, "error": null,
                "dir": "samples/sonnet/edge-01/1" }]
}
```

Rates use completed samples as the denominator. Errored samples are counted only in `counts`. `report.md` starts with a header stating the path measured and the inputs (the CEO condition). Then, for each model, it renders:
- a summary table: overall catch rate with n and CI, false-alarm rate, caught-wrong-reason, under-rated, extra findings, samples completed/errored/timed out;
- a per-category table;
- misses by case;
- a per-case hit table (`2/3`);
- the errored samples with codes;
- a metadata block: set version/checksum, commit and dirty flag, model ids, prompt hash, samples, dates, tokens/cost;
- the note "plain tables: no shared report format (3a) exists yet".

**Prompt hash** (`fingerprint.ts`): computed by **calling the production functions**, so the hashes equal production by construction:
- `instructionsHash = sha256(renderReviewerInstructions())`
- `promptHash = sha256(renderReviewerPrompt({ diffPath: '<DIFF>', title: '<TITLE>', changedFiles: 2 }))`
- `combinedHash` hashes both together.

Each sample's `start.json` also holds the sha256 of the message that was actually sent. If `git status --porcelain -- apps/runner/src/review packages/shared/src/review benchmarks/review-defects/src` is non-empty, the run sets `dirty: true` and the report shows a warning banner.

### 4.8 Compare mode (`compare.ts`)

Input: two `result.json` files, validated by schema. The two files are refused (exit code 2, with the reason) when any of these differ:
- the set version;
- the set checksum;
- `promptHash`;
- `instructionsHash`.

`--force` turns the refusal into a banner `WARNING: NOT COMPARABLE (...)` at the top of both outputs. Only models present in both files are compared, and a model present in only one is listed. For each model the output shows:
- overall catch rate A, B and Δ in percentage points;
- the same for each category and for the false-alarm rate;
- caught-wrong-reason and extra findings, with Δ;
- per-case changes (`edge-03: 3/3 → 1/3`).

A model is flagged `EXCEEDS THRESHOLD` when |Δ overall catch| or |Δ false alarm| is greater than `--threshold` (default 15 pp, which the manager can change). Outputs are `compare.json` and `compare.md`.

### 4.9 Isolation (AC 7)

- No server client, IPC, ledger or notification code is imported. The benchmark builds `PrReviewCommands` and calls only `.run`. `post`/`notice` (the only methods that reach GitHub) are never called.
- No forge: replay mode never calls `forgeForUrl`. `env.fetch` throws. The `origin` is a local path.
- No push or merge into a real repository: `createReviewCheckout` only fetches, and the staged repositories are benchmark-private.
- No review cap: the server counts `pr_review_runs` rows, and the benchmark never talks to the server.
- Runner housekeeping stays production's: each run disposes its checkout and agent dir (`disposeReviewerRun`, `wipeAgent`). The runner's startup sweep may delete a benchmark run dir if the daemon restarts mid-run, and that sample is then recorded as errored.

## 5. Acceptance criteria → design

| AC | Covered by |
|---|---|
| One command, named models, sample count, JSON + markdown | §4.2 `review-benchmark run`, §4.7 |
| Same entry point, prompt, instructions, sandbox and parser; prompt hash = production; prompt unchanged | §2.2 / §4.4 `PrReviewCommands.run` (replay mode). §4.7 hashes from the production render functions. No file in `apps/runner/src/review` (other than the new `benchmark/` folder) or `packages/shared/src/review` changes |
| Per model: overall and per-category catch, misses by case, wrong reason, false-alarm rate, extras, sample counts, per-case hits, errored not counted as misses | §4.5 (3c-1 `scoreCase`), §4.7 |
| Metadata: manifest version/checksum, commit, model ids, prompt hash, samples, date | §4.7 `meta` |
| Raw output per sample, traceable | §4.4 sample folder + `rawRef` in `classification.json` |
| Reviewer never receives expected findings or oracle tests | §4.3 (`materialiseCase` `change` variant only), §4.6, leak test |
| No card, PR, push, merge or notification; no cap use | §4.9 + isolation test |
| Real run (≥1 production model, all 21 cases, ≥3 samples) attached | Manual: `--model sonnet --samples 3` (63 calls; the live first reviewer, `REVIEWER_MODEL.first`). See Risks for where it can run |
| Second run + compare within 15 pp, or the variance stated | Manual: the same command again, then `compare`. Wilson CIs in the report help explain variance |
| Classifier and mock-driven runner in the normal suite; no paid call in CI | §6 tests. CI guard in the CLI. The tests inject a scripted adapter, and the CLI is never invoked with a real model |

## 6. Tests (apps/runner vitest, normal suite)

1. **Classifier** (`review-benchmark-classify.test.ts`). Canned results, built from the real manifest's `samples.caught` / `samples.wrongReason` where possible:
   - caught;
   - right place + wrong reason → `caught-wrong-reason`;
   - a finding outside the window → missed;
   - empty findings → missed;
   - a null line on a case with `fileLevel: false` → missed (if 1.0.0 has no such case, use a modified copy of an entry);
   - a `medium` finding on a clean case → `false-alarm`;
   - a `low` note on a clean case → `clean` with notes = 1;
   - an unrelated finding on a seeded case → an extra finding;
   - `timeout` and `failed/bad_output` → errored, never missed;
   - contaminated → errored;
   - the under-rated flag.

   The test asserts our verdict equals `scoreCase`'s outcome on the same input. It does not re-test 3c-1's rules beyond that, since `benchmarks/review-defects/test/match.test.ts` covers them.
2. **Runner e2e with the mock reviewer** (`review-benchmark-run.test.ts`). The run uses:
   - the **real 3c-1 set** (`benchmarks/review-defects`);
   - the real `stage.ts`, `PrReviewCommands`, `prepareReviewerRun`, `createReviewCheckout` and `runPrReview` (`setup-git.ts` already sets the merge root);
   - `sandboxState: enforced`;
   - the scripted adapter from `helpers/scripted-reviewer.ts`.

   The script identifies the case by its title (unique in the set) inside the fenced title in the message, and answers per case:
   - `[entry.samples.caught]` (caught);
   - `[]` (missed);
   - `[entry.samples.wrongReason]` (wrong reason);
   - one `high` finding on one clean case (false alarm);
   - a timeout for one sample: the session never ends, and `timeoutMs` is kept small through a test-only option of `runBenchmark`, not of the CLI.

   It runs `samples: 2` and asserts exact counts, rates, per-case hits, `meta` and key lines of `report.md`.
3. **Isolation** (same file). These must hold:
   - `vi.spyOn(globalThis, 'fetch')` is never called;
   - `env.fetch` is never called;
   - spies on `PrReviewCommands.prototype.post/notice` are never called;
   - `host.git` refs are byte-identical before and after;
   - no `paths.reviews/*` or `agents/pr-review-*` is left over.

   A static check also reads `apps/runner/src/review/benchmark/*.ts` and asserts there are no imports of `post.ts`, `notice.ts`, `review-poster.ts`, the server client/IPC modules or `forge/`. The review cap lives on the server, which the runner cannot reach. This static check is the proof that it is untouched, and the test says so in a comment.
4. **Leak**. For every start input, none of these may contain any `expectedFinding` text, any oracle or `fix.patch`/`mutant.patch` content, or the strings `manifest.json`, `oracles/` or `review-defects`:
   - the message;
   - the instructions;
   - every file under `cwd` (the checkout);
   - `pr.diff`;
   - `git log --all --format=%B` in the checkout.

   In addition, `git rev-list --all` in the checkout lists exactly B and H, H's message equals `card.md`, and no file in the checkout equals the manifest's or an oracle's bytes (the same test as 3c-1's `checkHiddenLeak`, which is not exported).
5. **Prompt identity**:
   - each captured message equals `renderReviewerPrompt({ diffPath: <path parsed from the message>, title: entry.title, changedFiles: staged.changedFiles })`;
   - the instructions equal `renderReviewerInstructions()`;
   - `meta.prompt.*Hash` equals the hashes recomputed in the test from the production functions.
6. **Compare** (`review-benchmark-compare.test.ts`):
   - same version: the deltas and per-case changes are correct, and the threshold flag is set at 16 pp but not at 15 pp;
   - a different set version, checksum or prompt hash: refused (exit 2);
   - with `force`: a warning banner.
7. **CLI** (`review-benchmark-cli.test.ts`):
   - no `--model` → refused;
   - `CI=1` → refused;
   - the plan line reads `21 cases × M models × S samples = T review calls`;
   - a checksum mismatch (a temp copy of the set with one byte changed) → refused;
   - a non-TTY without `--yes` → refused;
   - `--dry-run` starts no adapter.
8. **Real runs** (manual, not in the suite): see §5.

## 7. Risks

- **Where the real runs can execute.** A reviewer run needs Claude Code's sandbox to be `enforced` (bubblewrap) and the workstation's Claude login. Inside an agent shift's own sandbox, nested bubblewrap is likely unavailable, so `prepareReviewerRun` refuses with `sandbox_unavailable`. Plan the real runs (AC 8/9) through `aom devops` on the host, or by the owner, with the exact command from the README. The up-front sandbox check (§4.2 step 4) makes this fail fast.
- **Cost and time.** 21 cases × 3 samples = 63 calls per model, at a few minutes each and up to 10 min worst case. It uses the same Claude subscription as live work. The plan line and the confirmation make that explicit. `--resume` avoids re-paying for completed samples.
- **The adapter outside the daemon.** `buildAdapters` without the auth and usage monitors has not been exercised for chats outside the runner. `accountGate` may report `ok` without them. The builder must smoke-test with `--dry-run` plus one real sample before the full run.
- **Reading outside the checkout.** Production behaviour: the reviewer shell can read the owner's home except the runner data dir and secrets, which includes the GuildwiseHQ clone with the manifest and oracles. The contamination check (§4.6) detects a visit. The design does not change the policy (that is out of scope).
- **Title-only prompt.** The production PR-review prompt shows only the title. The card's description and acceptance criteria reach the reviewer only as the head commit message, which the prompt does not point to. Weak-test cases whose defect is "the AC asks for a test that is missing or weak" (e.g. test-01, "The cap is covered by a test") may therefore score lower for a reason that is not reviewer quality. The report's header states the inputs, and the per-category table makes such an effect visible.
- **The bundled 3c-1 package.** Adding `@aom/review-benchmark` to `noExternal` bundles its validator code too (it is re-exported from `index.ts`). The cost is small. If the bundle size matters, import from the subpaths instead (that needs a 3c-1 `exports` change, so not now).
- **Variance.** The models are non-deterministic and each case has only 3 samples. A per-case `2/3` → `1/3` swing is normal. Overall rates over about 48 seeded samples have a CI of roughly ±13 pp. The 15 pp threshold is close to the noise floor at this n, so the report shows Wilson intervals to make that visible.

## 8. Size

Large: about 800–1,100 changed lines (8 new modules, slightly smaller now that the matching rules, checksum and checkout building are reused; 4–5 test files; a CLI wire-up; dependency and tsup wiring; README section). It is a new subsystem around the production review path. Recorded as `risk large`.

## Assumptions about GWP-314 (3c-1), checked against the landed code

| # | Assumption | Status | What changed |
|---|---|---|---|
| A1 | The set lives at `benchmarks/review-seeded/` with a JSON `manifest.json` | **Did not hold** | The set is at `benchmarks/review-defects/` (package `@aom/review-benchmark`), with `manifest.json` at its root. The defaults are `--set benchmarks/review-defects` and `--out <set>/results/<stamp>`, and the `.gitignore` line is `benchmarks/review-defects/results/` |
| A2 | Per-case fields: `card {title, description, acceptanceCriteria}`, a per-case base tree, `match {file, from, to, window, keywords}`, per-case `blockingSeverity` on clean cases, underscore categories | **Did not hold** | The real fields are `id`, `category` (`edge-case`/`weak-test`/`cross-module`/`security`/`clean`), `title`, `card` (path to `card.md`) and `change` (path to the patch). Seeded cases add `defect {path, startLine, endLine}`, `expectedFinding`, `minSeverity`, `match {locations[], lineWindow, fileLevel, keywords[][]}`, `samples {caught, wrongReason}` and `proof`. Clean cases have `expectation`. `blockingSeverity` and `fixture` are set-level. There is no per-case base tree: every case is the shared `fixture/` + patch. The runner uses the exported zod types directly (no own mapping) and builds the checkout with `materialiseCase` (§4.3) |
| A3 | The change is a unified diff that applies with `git apply` | Holds | `cases/<id>/change.patch` is applied by 3c-1's `materialiseCase`, which `stage.ts` reuses |
| A4 | Matching = file + line window on new-file lines + any-of keywords | **Did not hold (in part)** | New-file line numbers hold. The real rule has several locations, and keywords are groups: AND across groups, OR within a group, as case-insensitive substrings. `normPath` strips `./` or `/`. 3c-1 exports `scoreCase`/`classifyFinding`, so `classify.ts` delegates to them instead of reimplementing (§4.5) |
| A5 | The manifest declares `version` and a sha256 `checksum` computable by an exported helper | Holds | `computeChecksum(root)` → `sha256:<hex>` over `fixture/`, `cases/`, `oracles/` + the manifest without its checksum. `VERSIONS.md` lists frozen versions |
| A6 | Oracle tests live outside each case's base tree | Holds | `oracles/<id>/` (oracle.test.ts + fix.patch, or mutant.patch), never copied by the `change` variant |
| A7 | Card titles are unique and each defect is detectable from title + diff + code + commit message | Holds | All 21 titles are unique. `materialiseCase` puts only the title in H, so `stage.ts` amends H's message to `card.md` (§4.3) to carry the description and AC. See the title-only risk in §7 |
| A8 | At least 16 cases, no package install needed to read the fixture | Holds | 21 cases (16 seeded, 5 clean). The fixture has no dependencies. Cost numbers updated |
