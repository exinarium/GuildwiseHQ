# Seeded-defect review benchmark

- Measures: board card Review shift (reviewer role, renderShiftPrompt, adapter.start, aom review via a local IPC handler); not the PR-review path.
- The reviewer sees: card brief (title, description, acceptance criteria, builder handoff, measured unit-test evidence) + read-only card branch checkout; card text also in the head commit message.
- Set: seeded-defect-review-benchmark 1.0.1 (sha256:7bbc2f05a67007cf8868c8461fe57410beec1e14d5b18a09a3e45f9f36884222), 1 cases (PARTIAL: a subset of the cases), 1 samples per case.
- Errored samples (timeout, failure, contamination) are reported separately and never counted as missed; rates use completed samples.
- Target: card-review, 1 cases × 1 samples = 1 card Review shifts per model.
- Scoring: The verdict is turned into findings by a fixed rule: the note, each missed criterion, each not-met checklist item and the risk analysis are split into blocks, and every tracked file a block names becomes a finding at the line written next to it. Severity is high for the note, missed criteria and not-met items of a `changes` verdict, and low for an approval and for the risk analysis, so a defect named only there counts as caught but under-rated.

## claude-code / opus

| Measure | Value |
|---|---|
| Catch rate (seeded) | 100.0 % (1/1, 95 % CI 20.7 %–100.0 %) |
| False-alarm rate (clean) | n/a (0/0) |
| Caught, wrong reason | 0 |
| Caught but under-rated | 0 |
| Extra findings on seeded cases | 13 (3 at or above blocking; 13 per sample) |
| Notes below blocking on clean cases | 0 |
| Samples | 1 (1 seeded, 0 clean); completed 1, errored 0 (timed out 0, failed 0, contaminated 0) |

### Catch rate by category

| Category | Catch rate |
|---|---|
| edge-case | 100.0 % (1/1, 95 % CI 20.7 %–100.0 %) |
| weak-test | n/a (0/0) |
| cross-module | n/a (0/0) |
| security | n/a (0/0) |

### Misses by case

None.

### Per case

| Case | Category | Hits | Errored | Verdicts |
|---|---|---|---|---|
| edge-01 | edge-case | 1/1 | 0 | caught |

(Hits: caught on a seeded case, false alarm on a clean case.)

### Errored samples

None.

### Decisions

| Samples | approve | changes | no verdict |
|---|---|---|---|
| Seeded | 0 | 1 | 0 |
| Clean | 0 | 0 | 0 |

Stopped (caught and changes requested): 100.0 % (1/1, 95 % CI 20.7 %–100.0 %). Let through (seeded and approved): 0.0 % (0/1, 95 % CI 0.0 %–79.3 %).

### Misses

None.

### False alarms

| Case | Sample | Severity | Location | Title |
|---|---|---|---|---|
| edge-01 | 1 | high | test/money.test.ts | src/money/money.ts:31-32 gives every payer Math.floor(total.cents / ways) and drops the remainder: splitEvenly(money(100 |
| edge-01 | 1 | high | (no file) | The shares always add up exactly to the total; when the amount does not divide evenly, the first payers pay one cent mor |
| edge-01 | 1 | high | (no file) | The shares always add up exactly to the total; when the amount does not divide evenly, the first payers pay one cent mor |

Usage: 12 input, 3418 output, 171898 cache read, 21542 cache write tokens; cost 0.2751 USD (1 samples reported usage).

## Run metadata

- Set version: 1.0.1, frozen on 2026-12-20
- Set checksum: sha256:7bbc2f05a67007cf8868c8461fe57410beec1e14d5b18a09a3e45f9f36884222 (declared sha256:7bbc2f05a67007cf8868c8461fe57410beec1e14d5b18a09a3e45f9f36884222)
- Blocking severity: medium
- Source commit: fac326e365a60b08904d7bb8806ee2111aa09e64
- Models: claude-code/opus
- Prompt hash: sha256:81c3cd1b033811caff0fc9c2cdf3934426bebb510b0a4a10d2bcacf5e29c625c
- Instructions hash: sha256:d1be5a980f04355f89edb4414e6652f1490591a85d0fd21e9d54d3cf814fc386
- Combined hash: sha256:4a15694cd8033e5e84e1f849ccf60cd655953fefb66ba661f2552a6821960d62
- Samples per case: 1; timeout 3600000 ms
- Started: 2026-12-20T12:01:55.101Z; finished: 2026-12-20T12:02:30.926Z

Plain tables: no shared report format exists yet.
