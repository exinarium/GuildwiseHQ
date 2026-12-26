# GWP-409: seeded-defect benchmark for the board card Review stage

Design for a `card-review` target of the existing `review-benchmark` command. It runs the board's card Review shift (the reviewer role on Opus, with `REVIEWER_INSTRUCTIONS`) over the unchanged `benchmarks/review-defects` set and scores it with the existing classifier and summariser.

## 1. The question

How well does the board's card Review stage catch the seeded defects of `benchmarks/review-defects` 1.0.0? The run must use the same cases, the same matching rules and the same report format as the PR-review benchmark (GWP-315, run in GWP-319). The reviewer under test must get exactly what a real card Review shift gets: role text, prompt, permissions, sandbox and output contract.

## 2. Findings

### 2.1 What "REVIEWER_INSTRUCTIONS" is

`REVIEWER_INSTRUCTIONS` and `REVIEWER_CORE_RULES` are constants in `packages/shared/src/roles/builtin.ts` (lines 71 and 101), used by the `reviewer` entry of `BUILTIN_ROLES` (`getBuiltinRole('reviewer')`, around line 488). That entry has `seniorityLevels: ['senior']`, `defaultModel: { runtime: 'claude-code', model: 'opus', effort: 'high' }` and `skills: []`. This is the text the card means. No question to the owner is needed.

### 2.2 How a real card Review shift is put together (production path)

| Piece | Where | Notes |
|---|---|---|
| Brief (`ShiftBrief`) | server, `apps/server/src/runner-gateway/brief.ts` | `shift` (stage `review`, label, done criteria, outcomes from the workflow), `agent`, `card` (fields), `project`, `role`, `handoffs`, `buildEvidence`, ... |
| Stage definition | `getBuiltinWorkflow('code')` (now v8) → stage `review` | `doneCriteria`, outcomes `approve` (success, data `review`) and `changes` (failure, data `review`), `maxShiftMinutes: 30` |
| Instructions (CLAUDE.md) | `shiftTexts(msg, brief)` in `apps/runner/src/devops/requests.ts` → `renderInstructions` + `ENVIRONMENT_HELP_SECTION` + `roleSectionsToDrop`; then the supervisor appends `baseCommitNote(baseSha, base)` and applies `identityLast` (`packages/shared/src/prompt/lean.ts`) | supervisor.ts ~2330 to 2525 |
| Prompt (`-p`) | `renderShiftPrompt(brief)` in `packages/shared/src/prompt/shift-prompt.ts` | includes "Build evidence" when `brief.buildEvidence` is set |
| Session | `adapter.start(ShiftStartInput)` → `ClaudeCodeAdapter.startShiftSession` → `buildShiftSettings(agent.permissions, policy, sandbox, 'reviewer', false)` | the reviewer worktree is made read-only (denyWrite on cwd, `createSandboxPlaceholders`) |
| Sandbox dirs | `ensureSandbox(paths, agentId, roleKey, identity)` + `sandboxEnv(...)` (`apps/runner/src/sandbox/sandbox.ts`) | private home, config dir, scratch, tmp |
| `aom` channel | `IpcServer` + `issueShiftCredential({ipc, runnerRoot}, {sessionId, handler})` (`apps/runner/src/session/shift-credential.ts`) | env `AOM_IPC_URL`, `AOM_IPC_SOCKET`, `AOM_SHIFT_TOKEN`, `AOM_SHIFT_ID`; `PATH` starts with `paths.bin` (the `aom` shim) |
| Output contract | `aom review approve|changes` → IPC report `{kind:'outcome', outcomeId:'approve'|'changes', note, data:{score, reasons?, criteriaMissed?, risk, riskAnalysis, qaFocus?, checklist}}` (aom-cli.ts ~2109) | the supervisor refuses a review without `--risk`/`--risk-file` and an approval without `--checklist-file` (supervisor.ts ~6748 to 6779) |

`apps/runner/src/health/role-smoke.ts` already starts a role's `aom` handoff outside the supervisor with the same pieces: `ensureSandbox`, `issueShiftCredential` with a capturing handler, `sandboxEnv` and `PATH` with `paths.bin`. The card-review harness follows that pattern and adds the real `adapter.start`.

### 2.3 How the PR-review benchmark works today (unchanged by this card)

`runBenchmark` stages each case once (`stageCase`: B = fixture "Initial import", H = the change with `card.md` as its message, M = a `--no-ff` merge on a bare local host). It then calls `PrReviewCommands.run` in offline replay mode for each model and sample. Raw events go through `teeAdapter` and `classifySample(manifest, entry, PrReviewRunResult, contamination)` scores them with the set's own `scoreCase`. `summariseModel` and `renderReport` produce the summary and the report, and `promptFingerprint()` hashes `renderReviewerInstructions`/`renderReviewerPrompt`.

### 2.4 The core problem: the card reviewer has no per-line findings

The ledger entry from GWP-315 (`dfdd8f3b`) already named this: the board Review shift reports a decision plus free text (`--note`, `--criteria-missed`, the risk analysis file, the checklist reasons), not `{path, line, severity, title, body}` findings. `classifySample` and `scoreCase` need findings. The card forbids changing the output contract, so the harness has to turn the free-text verdict into findings deterministically before it calls the existing classifier.

### 2.5 Other facts that shape the design

- The set's checksum covers `fixture/`, `cases/` and `oracles/` only (`CHECKSUMMED_DIRS`). The set's `README.md` can document the new target without changing the checksum (`sha256:ca961c7a…8a1bbc`, version 1.0.0).
- `card.md` of every case has `# <title>`, `## Description` and `## Acceptance criteria` with `- [ ]` items. The set's validator already checks it for `GIVEAWAY_WORDS` (`benchmarks/review-defects/src/validate.ts:58`). It is the public input of a case, already used as the head commit message on the PR path.
- `validate.ts` loads the TypeScript compiler. `set.ts` must never import it (`review-benchmark-set-imports.test.ts`). A unit test may import it directly.
- The fixture's visible tests run with `node --test test/*.test.ts` (fixture `package.json`, `npm test`).
- GWP-327: everything under `apps/runner/src/review/benchmark/` is reachable only through `source-entry.ts`, which `tsup.config.ts` replaces with a stub in the release build. New benchmark modules stay in that folder, and production modules never import them.
- GWP-319 ran the PR path on **sonnet**, not Opus (`docs/benchmarks/review-hardening/GWP-319/summary.md`): 35/47 caught (74.5 %), false alarms 1/15, by category edge 12/12, security 11/11, cross-module 8/12, weak-test 4/12.
- A card Review stage has a 30-minute limit. 63 card-review samples can take several hours of wall time, far more than the PR path.

## 3. Options

### 3.1 Driving the reviewer

| Option | Fidelity | Cost | Verdict |
|---|---|---|---|
| A. Run the real supervisor with a fake server `shift.start` message | Highest | Very high: the supervisor needs a server connection, worktree service, guard, checks, delegate service and more; a 7000-line module to fake | Rejected |
| **B. Build the `ShiftBrief` and `ShiftStartInput` in the benchmark from production functions, start the real adapter (`adapter.start`), capture `aom review` through a local `IpcServer` handler (role-smoke pattern)** | Same role text, prompt renderers, permissions → settings path, sandbox, `aom` shim and report contract as production. Only the server-side brief assembly and the supervisor's report checks are rebuilt | Medium | **Recommended** |
| C. Reuse `PrReviewCommands` with the card prompt swapped in | Wrong permissions (PR variant), wrong output contract | Low | Rejected: it does not measure the card Review stage |

### 3.2 Scoring free-text verdicts

| Option | Deterministic | Reuses classifier | Verdict |
|---|---|---|---|
| **1. Deterministic extraction: split the review texts into blocks; each block that names a file becomes a finding; severity comes from the decision and the source of the block** | yes | yes (`classifySample` unchanged) | **Recommended** |
| 2. LLM judge reads the verdict and decides caught or missed | no | no (a second model's bias, extra calls) | Rejected |
| 3. Ask the reviewer for structured findings | yes | yes | Rejected: changes the output contract, which the constraints forbid |

### 3.3 Build evidence in the brief

A real lean-team review always has the builder's build evidence. Without it the reviewer is told to treat the build as unverified, which shifts its risk call and decisions. Inventing a result is not allowed. **Recommendation:** at staging time, run the case's visible tests once (`node --test test/*.test.ts` in the checkout at H, with the same env as the set's `runNodeTests`: `TZ=UTC`, `LANG=C`, `NODE_NO_WARNINGS=1`, 60 s limit), and record the real command, status and summary line (`tests N, pass N, fail F`) as `buildEvidence`. If a case's visible tests fail, record that honestly and flag the case in the report.

## 4. Recommendation and design

Add `--target pr-review|card-review` to `review-benchmark run`. The default stays `pr-review`, and the PR path's code, output and tests are unchanged. `card-review` uses option B for driving, 1 for scoring, and measured evidence for the brief.

### 4.1 Files and modules

All new code goes in `apps/runner/src/review/benchmark/` (source-only, GWP-327), except one small extraction in `shifts/` (4.9).

| File | Change |
|---|---|
| `cli.ts` | `RunArgs.target?: string`; accept `pr-review` (default) or `card-review`, refuse anything else with `BenchmarkRefusal('--target must be pr-review or card-review')`. Print `Target: <t>` and that target's fingerprint. For `card-review` the plan line uses the Review stage limit (30 min). Same CI, model, `--yes`, sandbox-enforced and account checks |
| `apps/runner/src/cli.ts` | `.option('--target <name>', 'pr-review (default) or card-review')` on `review-benchmark run`; update the command description |
| `run.ts` | `BenchmarkOptions.target?: 'pr-review' | 'card-review'` (absent = `pr-review`). The PR loop stays as it is. With `card-review` the inner per-sample call is `runCardReviewSample` (4.4), and `meta.target`, `meta.path`, `meta.inputs` and `meta.prompt` come from the card target |
| `card-stage.ts` (new) | `stageCardCase(set, entry, staged, root)`: per case once, plus per-sample checkouts (4.2) |
| `card-brief.ts` (new) | `parseCard(text)`, `buildCardReviewBrief(...)`, `cardReviewTexts(brief, baseSha)` (4.3) |
| `card-run.ts` (new) | `runCardReviewSample(...)`: sandbox, credential, IPC handler, `adapter.start`, timeout, collect (4.4) |
| `card-findings.ts` (new) | `findingsFromCardReview(report, ctx)` and `asRunResult(...)` (4.5) |
| `fingerprint.ts` | add `cardReviewFingerprint(role = getBuiltinRole('reviewer'))`; `promptFingerprint()` unchanged |
| `report.ts` | `MEASURED_PATH_CARD`, `REVIEWER_INPUTS_CARD`; `ResultMeta.target?`; decision table, miss and false-alarm detail sections for the card target only (4.7). The PR report renders byte for byte as today |
| `summarise.ts` | `SampleRecord` gets optional `decision`, `risk`, `falseAlarmFindings`; `summariseModel` adds an optional `decisions` block when samples carry a decision (PR summaries unchanged) |
| `compare.ts` | also refuse when `meta.target` differs (absent = `pr-review`) |
| `apps/runner/src/shifts/review-report-rules.ts` (new, production) | the two reviewer refusals extracted from supervisor.ts, used by the supervisor and by the benchmark (4.9) |
| `benchmarks/review-defects/README.md` | document `--target card-review` (not checksummed) |
| tests | `apps/runner/test/review-benchmark-card-*.test.ts` (4.10) |
| docs | `docs/benchmarks/card-review/GWP-409/` (4.11) |

### 4.2 Staging (`card-stage.ts`)

Reuse `stageCase` unchanged for B and H (its `seed` folder holds `main` = M and branch `pr` = H; `StagedCase.baseSha` and `headSha` are known). Per case, once:

1. Create a bare `card-host.git` in the case's opaque folder and push only `<baseSha>:refs/heads/main` and `<headSha>:refs/heads/<cardBranch>` from `seed`. No merge commit: the reviewer must see unmerged card work, as on the board.
2. Run the visible tests at H (3.3) in a temporary checkout and keep `{command: 'npm test', status, result}`. Cache it in a `card-staged.json` next to `staged.json`, with the same "still valid" check style.

Per sample: a fresh clone of `card-host.git` at `paths.worktreePath(BENCH_CARD_PROJECT_KEY, cardRef, BENCH_PROJECT_ID)`, which is where real card worktrees live. Check out `<cardBranch>`, then `git remote set-url origin https://git.example.com/shop/<opaque>.git`, so no path under the runner data dir or containing "benchmarks" shows in `git remote -v`. `origin/main` = B, so `git diff <baseSha>...HEAD` is exactly the change. Remove the clone after the sample.

Names the reviewer can see stay opaque and neutral: project key `SHOP`, project name `Shop`, card ref `SHOP-<n>` (n from the opaque hash, e.g. `parseInt(opaque.slice(0,4),16) % 900 + 100`), branch `shop/shop-<n>-<slug of title>`. None of them may contain a case id, a category, "bench", "seeded", "defect" or "review-defects".

### 4.3 Brief and texts (`card-brief.ts`)

`parseCard(text)` → `{title, description, criteria[]}` from `card.md`: the `# ` line, the body of `## Description`, and the `- [ ] ` items. Throw on a malformed card. The set validator already guarantees the format.

`buildCardReviewBrief({entry, card, staged, evidence, runId, startedAt})` → `ShiftBrief` (parse it with `ShiftBriefSchema` to fail fast):

- `shift`: `{id: runId, kind:'card', stage:'review', stageLabel, doneCriteria, outcomes, maxShiftMinutes}`, taken from `getBuiltinWorkflow('code')` stage `review`, with outcomes mapped to `{id,label,kind,data}` as the server does (`apps/server/src/commands/role-preview.ts` `previewStage` shows the mapping). Never copy the strings.
- `agent`: fixed uuid, a fixed neutral handle (e.g. `Morgan`), `seniority:'senior'`.
- `card`: `{ref: 'SHOP-<n>', title: entry.title, cardType:'feature', fields:{context: description, acceptanceCriteria: criteria}, riskTier:'small', reworkRound:0, completionAction:'merge', docsNeeded:false, designNeeded:false, dependencies:[]}`.
- `project`: `{key:'SHOP', name:'Shop', workingBranch:'main', branchPrefix:'shop/', e2eGlobs:[], architecturalGlobs:[]}`.
- `role`: `getBuiltinRole('reviewer')` → `{key, name, instructions, coreRules, skills}`. Never a copy.
- `handoffs`: one builder handoff `{stage:'build', agentName:'<fixed handle>', outcome:'handoff', note:'Implemented the card on the branch; the unit tests pass (see the build evidence).' (or "fail" wording when they failed), at}`.
- `buildEvidence`: `{sha: headSha, commands:[the staged test evidence], at}`.
- `standingOrders`, `ledger`, `reviewComments`, `thread`: empty.

`cardReviewTexts(brief, baseSha)` → `{instructions, prompt}`: call `shiftTexts({kind:'card', brief, agent, ...} as ShiftStartMsg, brief)` from `apps/runner/src/devops/requests.ts`, then append `\n${baseCommitNote(baseSha, 'main')}\n` and apply `identityLast`, in the supervisor's order. Build the minimal `ShiftStartMsg` with its schema, or a typed helper, without loosening types with casts that hide missing fields.

### 4.4 One sample (`card-run.ts`)

Per model and sample:

1. `ensureSandbox(opts.paths, agentId, 'reviewer', identity)` with a fresh `agentId` per sample (uuid), so nothing carries over between samples, as with the PR path's fresh run dir.
2. Start one `IpcServer` per run (`start()` + `startSocket()`) and stop it at the end of the run. For each sample, `issueShiftCredential({ipc, runnerRoot: paths.root}, {sessionId: runId, handler})`:
   - `report(req)`: for an `outcome` report, apply `reviewReportRefusal(...)` (4.9). If refused, return `{accepted:false, error:<the production message>}`, so the reviewer sees the same refusal as on the board and can retry. If accepted, record it as the verdict and answer `{accepted:true, message:'Recorded.'}`. A `comment` report is recorded and accepted. A `question` (or any other terminal outcome) is recorded as `no_verdict:question`.
   - `rpc(req)`: `card.get` (no ref) returns the brief, as `cardPayload`. `ledger.search` returns empty results. `e2e-change` and `comment`-like methods are recorded and answered `ok`. Anything else returns `{ok:false, error:'<method> is not available'}`. The supervisor's rpc method names must be checked against `aom-cli.ts`, not guessed.
3. `adapter.start({shiftId: runId, prompt, instructionsMarkdown, kind:'card', cwd: checkout, sandbox, agent: {agentId, name, roleKey:'reviewer', seniority:'senior', runtime, model, effort:'high', skills:[], permissions: role.permissions, isDevops:false}, env: {...sandboxEnv(sb, undefined, undefined, identity), ...cred.env, AOM_WORKDIR: checkout, PATH: \`${paths.bin}${delimiter}${process.env.PATH}\`}, addDirs: [], readDirs: []})` after `adapter.writeInstructions(sandbox, instructions)`. Use `role.permissions` as on the board, **not** `reviewerPermissions()`, which is the narrower PR variant.
4. Consume `session.events()`, keeping every event (for `events.jsonl`, contamination and usage). Arm a timer of `maxShiftMinutes` (30 min; a test-only `timeoutMs` override). On expiry, `session.stop('time limit')` and mark the sample `timeout`. Wrap the run in `whileAlive` as `runBenchmark` already does.
5. Always: `cred.revoke()`, remove the per-sample clone, the agent dir and `sb.tmp` (role-smoke's `finally`).
6. Write per sample: `brief.json`, `instructions.md`, `prompt.md` (with sha256), `report.json` (accepted verdict plus refused attempts), `events.jsonl`, `final.txt` (`rawTextOf(events)`), `findings.json`, `classification.json`.

Errors: no accepted verdict when the session ends → `{outcome:'failed', code:'no_verdict', error:'<last refusal or "the shift ended without aom review">'}`. A question gives code `question`. A thrown error gives code `error`. These are errored samples, never scored as missed, the same rule as today.

### 4.5 From verdict to findings (`card-findings.ts`)

Input: the accepted report `{outcomeId, note, data:{reasons?, criteriaMissed?, risk, riskAnalysis, qaFocus?, checklist?}}`, plus `files` = `git ls-files` of the checkout and the checkout's absolute path.

**Sources and severity** (fixed, documented in the report header):

| Source | `changes` decision | `approve` decision |
|---|---|---|
| `note` blocks | `high` | `low` |
| each `--criteria-missed` entry | `high` | n/a |
| checklist items with verdict `not_met` (item text + reason) | `high` | `low` |
| `riskAnalysis` blocks, `qaFocus` | `low` | `low` |
| checklist items `met` / `deferred` | ignored (statements of correctness) | ignored |

The manifest's blocking severity is `medium`, so a false alarm on a clean case means exactly "the reviewer requested changes" (a `high` finding). A seeded defect named only in an approval or in the risk file is classified "caught but under-rated": seen, but let through. Both outcomes come from the existing `scoreCase`, with no rule copied.

**Blocks:** split each text on blank lines and on markdown list items (`-`, `*`, `+`, `1.`). A heading line on its own is dropped.

**Location:** in each block, find every mention of a tracked file:

- a full repo path, `./`-prefixed, backticked, or absolute under the checkout (strip the checkout prefix);
- or a basename or path suffix that matches exactly one tracked file.

Each distinct file mentioned gives one finding. Its line is the number right after the mention (`:31`, `:31-32` → 31, `#L31`). If there is none, use the first `line 31`, `lines 31-32` or `L31` in the block. If there is none, `null`, which the set's `fileLevel` rule handles. A block with no file mention gives one finding with `path:''` and `line:null`. It can never match a location, but it still counts for clean-case false alarms when its severity is `high`.

**Text:** `title` = first sentence or line of the block (≤ 120 chars), `body` = the whole block, so keyword matching sees the same text as the reviewer wrote.

`asRunResult(findings, usage, durationMs)` builds a `PrReviewRunResult` of outcome `completed` (findings with `anchored:false`), checked against `PrReviewRunResultSchema` if one exists, so `classifySample` is called **unchanged**.

### 4.6 Prompt fingerprint (`fingerprint.ts`)

`cardReviewFingerprint(role = getBuiltinRole('reviewer'))` builds the brief of 4.3 from a placeholder case (`title '<TITLE>'`, description `'<DESCRIPTION>'`, criteria `['<CRITERION>']`, base `'<BASE>'`, head `'<HEAD>'`, evidence `'<EVIDENCE>'`, fixed ids, fixed date). It runs the same `cardReviewTexts` and returns `{promptHash: sha256(prompt), instructionsHash: sha256(instructions), combinedHash}`, the existing `PromptFingerprint` shape. It changes whenever the role text, core rules, workflow stage text, `renderInstructions`, `shiftTexts` sections or `renderShiftPrompt` change. Add `packages/shared/src/roles`, `packages/shared/src/prompt` and `apps/runner/src/devops/requests.ts` to the dirty check for the card target (a `MEASURED_PATHS_CARD` list, so `MEASURED_PATHS` stays as is for the PR target).

### 4.7 Results and report

`result.json`: same `RESULT_SCHEMA`. `meta.target: 'card-review'` (written for both targets from now on; absent in old files = `pr-review`). `meta.path = MEASURED_PATH_CARD` ("board card Review shift (reviewer role, renderShiftPrompt, adapter.start, aom review via a local IPC handler); not the PR-review path"). `meta.inputs = REVIEWER_INPUTS_CARD` ("card brief (title, description, acceptance criteria, builder handoff, measured unit-test evidence) + read-only card branch checkout; card text also in the head commit message"). `meta.prompt = cardReviewFingerprint()`.

Per sample: `decision` (`approve`|`changes`|null), `risk`, and `falseAlarmFindings` (`{path, line, severity, title}` of every finding at or above blocking that matches no seeded location: clean-case findings and `elsewhere` findings on seeded cases).

`report.md` for the card target: the existing sections (catch rate with hits/of and Wilson CI, by category, misses by case, per case, errored, usage), plus:

- the header line "n cases × n samples" and the scoring rule of 4.5 in two sentences;
- **Decisions**: approve/changes counts on seeded and on clean samples; "stopped" = caught and `changes` (hits/of); "let through" = seeded and `approve`;
- **Misses**: one row per missed or wrong-reason sample: case, sample, category, the manifest's `expectedFinding` (fine in the report; never in the reviewer's input), decision;
- **False alarms**: one row per entry of `falseAlarmFindings`: case, sample, severity, `path:line`, title.

The PR report stays exactly as rendered today. Gate the new sections on `meta.target === 'card-review'`.

### 4.8 Leak protection

The reviewer's input is the instructions, the prompt, `aom card` (the same brief) and the checkout (files, commit messages, branch names, remote). Only `card.md`, the fixture and the change patch come from the set. The manifest, oracles, expected findings and samples never leave the runner process.

### 4.9 The supervisor's reviewer report rules (small production extraction)

To keep the output contract identical, the benchmark must refuse what the board refuses. Extract the two blocks at supervisor.ts ~6748 to 6779 (risk call required for a `data:'review'` outcome outside `pre_review`; checklist required for `approve` at stage `review`) into `reviewReportRefusal({roleKey, stage, outcomes, report, data}): string | null` in `apps/runner/src/shifts/review-report-rules.ts`, with the **same messages**. Call it from the supervisor in place, with no behaviour change, and from the benchmark handler. A short unit test covers the function. The existing supervisor tests must pass unchanged. If the builder finds the extraction touches more than these two blocks, stop and ask (`aom question --topic design`) rather than widen it.

### 4.10 Tests (no model calls)

Use a fake adapter whose `start` returns a scripted session. It runs the real `aom` shim or posts directly to the IPC socket with the credential env, then emits events. A second variant only returns events, to exercise `no_verdict`.

- `review-benchmark-card-stage.test.ts`: `stageCardCase` gives a checkout at H on the card branch, `origin/main` = B, the remote URL has no data-dir path and no giveaway word, the visible-test evidence is recorded, and restaging reuses the cache.
- `review-benchmark-card-leak.test.ts`, **for every case of the set**: build brief and texts and inspect the checkout metadata (branch, remote, commit subjects). Assert that:
  - (a) the `expectedFinding` text does not appear, and no 8-word run of it appears that is not also in that case's `card.md`;
  - (b) `samples.caught`/`wrongReason` titles and bodies do not appear;
  - (c) `<defect.path>:<startLine>` does not appear;
  - (d) the parts the benchmark adds (card ref, project, agent, handoff note, evidence, branch, remote, worktree path) match no `GIVEAWAY_WORDS` (import it straight from `benchmarks/review-defects/src/validate.ts` in the test only) and contain no case id, category name, set name, `review-defects`, `manifest`, `oracle` or set root path.
- `review-benchmark-card-brief.test.ts`: `parseCard` on fixtures and on a malformed card. The brief parses with `ShiftBriefSchema`. The prompt holds the title, every criterion, the build evidence and the base commit note. The instructions hold `REVIEWER_INSTRUCTIONS` and the core rules. Stage outcomes come from the workflow.
- `review-benchmark-card-fingerprint.test.ts`: stable across calls, and changes when a fixture role has one changed character in `instructions` or a `coreRules` entry.
- `review-benchmark-card-findings.test.ts`: fixtures of real-looking verdicts → findings → `classifySample` on edge-01 and a clean case:
  - `changes` naming `src/money/money.ts:31` with "remainder" → `caught`, severity met;
  - `approve` that names it only in the risk file → `caught` + under-rated;
  - `changes` naming the wrong file → `missed` + extra finding;
  - `changes` on a clean case → `false-alarm`; `approve` on a clean case → `clean`;
  - basename-only mention, absolute path, `#L31`, `line 31`, pathless block, `not_met` checklist item, `met` item ignored.
- `review-benchmark-card-run.test.ts`: the fake adapter goes through `runBenchmark({target:'card-review'})` for 2 cases × 2 samples. Covers `result.json` (`meta.target`, card fingerprint, decisions), `report.md` sections, the refusal path (first `approve` without checklist refused with the production message, second accepted), the timeout path, `no_verdict`, and the clean-up of the agent dir and clone.
- `review-benchmark-cli.test.ts` (extend): `--target card-review` accepted, `--target x` refused, no `--target` = `pr-review` (existing assertions unchanged).
- `review-report-rules.test.ts`: the extracted function.
- The existing tests (classify, run, cli, compare, keep-alive, set-imports) pass unchanged. Extend compare with "different target → refused".

### 4.11 The run and the committed report

The builder cannot run the full benchmark from the sandbox. Per the GWP-319 decision (ledger `7e401d93`, `a192af7e`), ask with `aom question` and name the commit. The owner's devbox session runs it as the runner user, outside the sandbox, with CI unset:

1. Smoke: `pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --target card-review --model opus --samples 1 --cases edge-01 --yes --out <dir>`.
2. Full: the same command without `--cases` and with `--samples 3`: 21 × 3 = 63 card Review shifts, each up to 30 min (expect several hours).
3. Recommended, at the owner's discretion (63 more Opus calls): `--target pr-review --model opus --samples 3` at the same commit, so both reviewers are compared on the same model. GWP-319 was sonnet. Without this run, the comparison must say plainly that model and path differ together.

Commit under `docs/benchmarks/card-review/GWP-409/`:

- `report.md`, `result.json`, `run.log`, `samples/` (as GWP-319 did);
- `run.md`: commit, command, run directory, set checksum, fingerprint;
- `triage.md`: a hand check of every "caught" sample that came with an `approve`, and of every false alarm, because block-level keyword matching can over-count;
- `summary.md`: a table of catch rate (overall and per category), misses, false alarms and decisions, with hits/of and n cases × n samples, for card-review Opus next to GWP-319 PR-review sonnet (and PR-review Opus if run). State that the card reviewer is scored by extraction from free text (4.5), so its rates are an upper estimate until triage confirms them.

### 4.12 Risks

| Risk | Mitigation |
|---|---|
| Extraction over-counts catches (an approval that says the remainder is handled correctly at `money.ts:31`) | Such matches end as "under-rated" (low severity). The "stopped" rate is decision-aware. `triage.md` checks every approve+caught sample by hand |
| Extraction under-counts (the reviewer names the function but no file) | Basename and suffix matching. The report lists misses with the decision, so triage can spot them. The rule is stated in the report |
| Brief differs from the server's brief | Built from the same workflow stage, role and renderers. `brief.json` and `prompt.md` are written per sample, so a reviewer of the run can diff them against a real shift's `aom card --json` |
| Supervisor extraction changes behaviour | Same messages, same conditions; existing supervisor tests; a dedicated test |
| Long runtime (63 × up to 30 min) | `--cases` and `--samples` for partial runs. The plan line states the limit. Samples are written as they settle |
| Release package grows | New code stays under `review/benchmark/`, reached only through `source-entry.ts`. The extracted rules module carries no benchmark content |
| GWP-393 changes the set (new version and checksum) | Use the set as it is at build time and record the checksum in `run.md` (today 1.0.0, `sha256:ca961c7a…8a1bbc`) |

## 5. Acceptance criteria → design

| Acceptance criterion | Where |
|---|---|
| `review-benchmark run` can target the card Review stage; PR target unchanged and default | 4.1 `cli.ts`, `apps/runner/src/cli.ts`, `run.ts`; cli test |
| Role's built-in instructions + card shift prompt as a real shift receives them, on Opus; fingerprint changes with role text or prompt | 4.3, 4.4 (real `adapter.start`, `role.permissions`, `effort:'high'`), 4.6; fingerprint test |
| Set unchanged, checksum passes | `loadSet` unchanged (checksum check), 2.5; `run.md` records the checksum |
| Card context has no expected findings or wording naming the defect; unit test over every case | 4.8; leak test |
| Report: catch rate overall and per category, each miss (case + expected finding), each false alarm, with counts | 4.7 |
| Unit tests: staging, prompt building, classifying card-review output; existing tests pass | 4.10 |
| Full Opus run (all cases, ≥3 samples), report and summary with GWP-319 comparison committed, commit and run dir named | 4.11 |
| Release package excludes benchmark set and code (GWP-327) | 2.5, 4.12; verify by building the runner release and checking that the bundle has no `review-defects`, `card-findings`, `card-run` or `card-stage` content |
