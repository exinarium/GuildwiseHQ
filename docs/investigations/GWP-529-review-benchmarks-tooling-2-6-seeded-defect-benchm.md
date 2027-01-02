# GWP-529: seeded-defect benchmark for the board card Review stage (own checkout folder)

## Question

Can `review-benchmark run --target card-review` run the seeded-defect set as real card Review shifts and write the same
report.md / result.json as the PR-review target? Do its card checkouts live in a run-scoped folder outside the runner's
live `worktrees/` folder that is removed on success, error and interrupt, so that no "DevOps changed a card worktree"
alert is raised? The card asks to build only what is missing on development (GWP-409 and GWP-452 already did work
here).

## Findings

Read on development at `fa0430146` (this card's base). The worktree has no runner changes of its own.

### 1. The card-review target is on development (GWP-409)

| Piece | Where | State |
|---|---|---|
| `--target pr-review\|card-review` option | `apps/runner/src/cli.ts:2083` (hidden `review-benchmark` command), `review/benchmark/cli.ts` `reviewBenchmarkRun` | present. Refuses an unknown target, refuses `--prompt baseline` for card-review, prints `Target: card-review` and `Prompt hash <cardReviewFingerprint>` |
| Staging a case as a card | `card-stage.ts` `stageCardCase` (bare `card-host.git`, main = B, card branch = H, visible test evidence, cached in `card-staged.json`) | present |
| One real card Review shift per sample | `card-run.ts` `runCardReviewSample` (production brief, reviewer role texts, `ensureSandbox` reviewer, real `adapter.start`, `aom review` over a run-local IPC handler that uses the board's `reviewReportRefusal`) | present |
| Findings extraction into the PR-review format | `card-findings.ts` `findingsFromCardReview` + `asRunResult` | present |
| Result format | `run.ts` `runCardBenchmark`: same `RESULT_SCHEMA`, `meta.target: 'card-review'`, `meta.prompt = cardReviewFingerprint()`, `meta.promptSource {label: 'current'}`, `meta.card` (scoring rule, expected findings), per-model `decisions`; report.md through the same `renderReport` with card sections (`report.ts:185`, `:272`) | present |
| Docs | `benchmarks/review-defects/README.md:136-146`, `docs/benchmarks/card-review/GWP-409/` (report, result, run.md with the alert noted under "Limits of this run") | present |

### 2. The run-scoped checkout root is on development (GWP-452, commit `d46e55336`)

GWP-452's design (option C) is implemented as designed:

- `card-stage.ts`: `CHECKOUTS_DIR = 'review-checkouts'`, `createCheckoutRoot(dataRoot)` makes
  `<dataRoot>/review-checkouts/<12 hex>` (0700, non-recursive so a collision throws), `removeCheckoutRoot` removes only
  a 12-hex direct child of `review-checkouts` and then the empty parent, and never throws.
  `cardCheckoutPath(checkoutRoot, ref)` puts each sample under the run's root. Checkouts are `git clone`s, so no
  worktree is registered anywhere.
- `run.ts` `runCardBenchmark`: stages first, then creates the root and registers a `process.once('exit')` hook. IPC
  starts inside the `try`. The `finally` stops IPC, removes the root and removes the exit hook. `opts.signal` is checked
  between cases, before each sample and after each sample. An interrupted sample is not scored and the run rejects with
  `RunInterrupted`, with no result.json.
- `card-run.ts`: `checkoutRoot` is required and `signal` is optional. An abort stops the session the same way the time
  limit does. The per-sample `finally` removes the checkout, `agents/<id>` and the sandbox tmp.
- `cli.ts`: for card-review only, the first SIGINT/SIGTERM aborts the run and a second one exits with 130/143. There
  are test seams `signals` and `exit`, listeners are removed in `finally`, and an aborted run ends in
  `BenchmarkInterrupted`.

### 3. No alert path is left

- The DevOps worktree guard (`devops/card-fence.ts` `snapshotCardWorktrees` / `enforceCardFence`) and the chat card
  fence only scan `paths.worktrees/<proj>/<card>`. The benchmark writes nothing there. The adapter's
  `cardWorktreesRoot` (claude-code.ts) stays on the real folder. That is correct: it stops a benchmark reviewer from
  writing into a real card.
- The other runner sweeps (`git/sweep.ts`: `worktrees/`, `reviews/`; `git/sandbox-leftovers.ts`: the configured repo
  roots) do not look at `review-checkouts/` and raise no live-card alert.
- The run's other writes go to `<dataRoot>/benchmarks/review/<checksum16>` (staging), `<dataRoot>/agents/<id>`
  (removed per sample) and `<dataRoot>/session-env/<id>` (credential, revoked per sample). None of them is a card
  worktree.

### 4. Tests already on development

`apps/runner/test/review-benchmark-card-isolation.test.ts` (GWP-452):
- isolation and fence during and after the run, with a positive control. The worktrees tree and `git worktree list`
  are unchanged. The checkouts are clones. Root removed. report.md and result.json exist, `meta.target` is card-review
  and edge-01 is caught.
- root removed when a case errors (the report is still written), when the run itself throws (no leaked `exit`
  listener), and on abort (no result.json, `agents/` empty, no leaked `exit` listener). Aborted before start: no shift.
- `createCheckoutRoot` / `removeCheckoutRoot`: separate roots, refuses `worktrees`, the data root and non-hex names,
  removes the parent with the last root.
- CLI: the first SIGINT stops the run and a second exits with 130. SIGTERM exits with 143. No listener is added for
  pr-review.

`review-benchmark-card-run.test.ts` (one sample, refusals, no_verdict, question, timeout, abort mid-review, abort
before the sample) and `review-benchmark-card.test.ts` (brief, texts, leak check over every case, fingerprint,
verdict-to-findings, card report, `--target` parsing, compare refuses mixed targets).

Run in this shift (`vitest run test/review-benchmark-`, apps/runner): 10 of 11 files passed (126 tests). The one that
failed was `review-benchmark-run.test.ts`. Its `beforeAll` (the PR-review target over the whole set, 2 samples) timed
out at 300 s while 16 shifts were running on the devbox, so its 9 tests were skipped. That file does not touch the
card-review code. Treat it as load until it is shown otherwise (see Risks).

### 5. What is missing

Measured against the acceptance criteria, only these items are left:

1. **AC1 is not tested through the command it names.** No test runs `reviewBenchmarkRun` with
   `--target card-review --samples 1 --cases edge-01 --yes --out` until it succeeds. The CLI tests only cover the
   interrupt. No test checks the **prompt fingerprint in the written result.json** (`meta.prompt` equal to
   `cardReviewFingerprint()`) or that report.md carries the target and the hash. The isolation test checks
   `meta.target` on the returned object only.
2. **The one-case smoke against a real model** (test plan) has not been run on the code as merged. The GWP-409 smoke
   (ledger 0f2b554e) ran at `fac326e`, before `dce30ea07` / `d46e55336` moved the checkouts. A full run is out of
   scope (card constraints).

No product code is missing. Do not change anything under `apps/runner/src` for this card.

## Options

| Option | For | Against |
|---|---|---|
| A. Rebuild or refactor the target (for example, move the checkout root to `--out` or `os.tmpdir()`) | none | Duplicates GWP-409 and GWP-452 work. GWP-452 already rejected both places (answer contamination, different sandbox masking). Breaks AC4. |
| B. **Verify, add the missing AC1 test, run the one-case smoke** | Meets every AC with no product change. PR-review behaviour cannot change. | The smoke needs someone outside the builder sandbox. |
| C. Close as already done, without a test | Cheapest | AC1 (fingerprint in the written file, through the CLI) and AC5 ("the result format") stay unproven. |

## Recommendation

**Option B.** This is a verification card with one test-only change and a smoke.

## Design

### Files

- `apps/runner/test/review-benchmark-card-isolation.test.ts`: add one test (below). This is a unit test under
  `apps/runner/test`, not an E2E path, so the builder writes it.
- Nothing in `apps/runner/src`, `benchmarks/review-defects` or `docs/benchmarks` changes. The README wording
  (lines 143-146) and `GWP-409/run.md` "Limits of this run" already describe the run-scoped folder. Change them only
  if the smoke shows them wrong.

### New test: the AC1 command writes the full result (card-review)

Put it in the existing `describe('review-benchmark run: Ctrl-C and SIGTERM')` block (it has the `deps(...)` and
`args(target)` helpers, which already match `--samples 1 --cases edge-01 --yes --out`). Better: rename the block to
`review-benchmark run --target card-review (CLI)` and keep the signal tests in it.

```ts
it('writes report.md and result.json with meta.target card-review and the prompt fingerprint', async () => {
  const { paths } = dataDir();
  const treeBefore = tree(paths.worktrees);
  const signals = new EventEmitter();
  const exit = vi.fn();
  const lines: string[] = [];
  const adapter = new ScriptedAdapter(async (_input, ctl) => {
    expect((await changesOn(ctl)).json.accepted).toBe(true);
    return { finalText: 'done' };
  }, 'claude-code');
  const a = args('card-review');
  const out = await reviewBenchmarkRun(a, deps(paths, adapter, signals, exit, (l) => lines.push(l)));

  expect(out).toBe(resolve(a.out));
  const result = JSON.parse(readFileSync(join(a.out, 'result.json'), 'utf8')) as BenchmarkResult;
  expect(result.meta.target).toBe('card-review');
  expect(result.meta.prompt).toEqual(cardReviewFingerprint());          // the fingerprint, as written to disk
  expect(result.meta.promptSource).toEqual({ label: 'current' });
  expect(result.meta.partial).toBe(true);
  expect(result.meta.cases).toBe(1);
  expect(result.samples.map((s) => [s.caseId, s.verdict, s.decision])).toEqual([['edge-01', 'caught', 'changes']]);
  const md = readFileSync(join(a.out, 'report.md'), 'utf8');
  expect(md).toContain('Target: card-review');
  expect(md).toContain(cardReviewFingerprint().combinedHash);
  expect(lines).toContain(`Prompt hash ${cardReviewFingerprint().combinedHash}`);
  expect(lines.some((l) => l.startsWith('Wrote '))).toBe(true);
  // the run's checkouts are gone, the live worktrees folder is untouched, no signal listener is left, no exit
  expect(existsSync(checkoutsOf(paths))).toBe(false);
  expect(tree(paths.worktrees)).toEqual(treeBefore);
  expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
  expect(exit).not.toHaveBeenCalled();
}, 120_000);
```

Notes for this test:
- Import `cardReviewFingerprint` from `../src/review/benchmark/fingerprint.ts` and `resolve` from `node:path`.
  `BenchmarkResult` is already imported.
- Look up the exact report.md wording in `report.ts:185-190` (`- Target: card-review, …`) and the hash lines
  (`:179`, `:286-288`) before you assert, and assert on a stable part only.
- `args()` passes `samples: 1` as a number. That is fine: `Number(args.samples)`.
- If `verdict` for edge-01 is not `caught` with the `changesOn` text, use the same text as the first isolation test.
  It is caught there.

### Smoke (test plan, outside the sandbox)

`pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --target card-review --model opus --samples 1 --cases edge-01 --yes --out <folder>`

Check: report.md and result.json exist, `meta.target` is `card-review`, `meta.prompt.combinedHash` equals the
`Prompt hash` line the command printed, no `<dataRoot>/review-checkouts` folder is left, and no "DevOps changed a
card worktree" alert or Desk item appeared during the run.

Route: the builder sandbox cannot run it (it needs the runner data dir, the main Claude credential and an enforced
bubblewrap). The ledger has two routes. 4fbb3dc6 / abb78848: unmerged card-branch benchmark code runs unboxed only in
the owner's own session. GWP-319, GWP-409 and GWP-393 went that way. This card changes no runner source, so the smoke
runs code that is already on development. Ask `aom devops` first, naming development (or this card's tip, which adds
a test file only). One review shift fits within a DevOps shift. If DevOps refuses or cannot, raise a blocking
`aom question` asking the owner to run it, as in ledger 0f2b554e, with the command above and an `--out` under
`benchmarks/review-defects/results/card-smoke-<UTC stamp>` (git-ignored). Do not substitute a mock.

## Acceptance criteria mapping

| AC | How it is met | Evidence |
|---|---|---|
| 1. `run --target card-review --samples 1 --cases edge-01` writes report.md and result.json with meta.target card-review and a prompt fingerprint | Existing `reviewBenchmarkRun` → `runCardBenchmark` | **New** CLI test above (scripted reviewer), plus the smoke on Opus |
| 2. Checkouts under a run-scoped folder that is not `worktrees/`, removed at the end, also after an interrupt or an error | `createCheckoutRoot` / `removeCheckoutRoot`, `finally` + `exit` hook + signal handling (GWP-452) | isolation tests: cwd under `review-checkouts/<12 hex>`, root gone after success, case error, run throw, abort, CLI SIGINT/SIGTERM. The new test checks the CLI success path |
| 3. No "DevOps changed a card worktree" alert, no live card worktree touched | Nothing written under `paths.worktrees`. The adapter's fence stays on the real folder | isolation test 1 (fence `[]` during and after, positive control, tree and `git worktree list` unchanged). The new test checks the tree. The smoke checks for no Desk alert |
| 4. Nothing from GWP-409 duplicated, PR-review behaviour unchanged | No src change in this card | `git diff fa0430146...HEAD -- apps/runner/src` is empty. The pr-review tests (`review-benchmark-run`, `-cli`, `-keep-alive`, `-compare`, `-classify`, `-kinds`, `-baseline-prompt`, `-set-imports`) pass. The CLI test checks that pr-review adds no signal listener |
| 5. Unit tests cover staging a case, the checkout root (create, remove, remove on failure) and the result format | Existing tests plus the new one | staging: `review-benchmark-card-run.test.ts` and isolation test 1 (`card-staged.json`, clones, no worktrees). Root: the `createCheckoutRoot / removeCheckoutRoot` block and the error, throw and abort tests. Result format: isolation test 1 and the new CLI test (the file on disk, fingerprint, report.md) |

## Risks

- **`review-benchmark-run.test.ts` timed out in `beforeAll` (300 s)** in this shift, with 16 shifts on the devbox. Run
  it alone (`pnpm --dir apps/runner exec vitest run test/review-benchmark-run.test.ts`). If it still times out, run it
  once on the base commit. If it fails there too, it is not this card's: note it in the handoff and do not change its
  timeouts here (that would be a change to PR-review test behaviour, so suggest it with `aom backlog suggest`).
- **GWP-530 shares `run.ts`, `report.ts` and the isolation tests' result assertions** (scoring by kind). This card
  changes no src, so there is no conflict. GWP-530 builds after this card in the group. If it changes the per-sample
  fields, the new test's `verdict`/`decision` tuple is the only assertion that may need to follow.
- **Do not change** `REVIEWER_INSTRUCTIONS`, the reviewer prompt, `paths.ts`, `card-fence.ts`, the sweeps or
  `claude-code.ts` `cardWorktreesRoot`. The benchmark stays behind `loadReviewBenchmark()` and out of the release
  package (GWP-327).

## Note for GWP-531 (runner restart vs a running benchmark)

This is not in this card's scope, but it is the same family of failure. The card-review benchmark is exposed to a
runner restart through two paths other than the checkout folder:
- `shifts/orphans.ts` `killOrphanSessions(root)` SIGKILLs every process whose `AOM_SHIFT_ENV_FILE` points inside the
  data dir. The benchmark's reviewer gets one from `issueShiftCredential({ runnerRoot: paths.root })`
  (`<dataRoot>/session-env/<id>/env.json`), so a runner start kills a running benchmark review.
- `sweepSessionEnvFiles` removes every `session-env/<id>` at start (no token is live then), including the
  benchmark's.

`review-checkouts/` itself is swept by nothing. The GWP-531 design should cover these two paths along with
`sweepReviewRuns` (pr-review target).
