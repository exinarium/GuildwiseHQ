# GWP-415: closing summary of the review-hardening series (GWP-316 to GWP-319)

Docs only. The deliverable is a rewrite of the existing
`docs/benchmarks/review-hardening/GWP-319/summary.md`. After that, the file is filed in the project vault.

## 1. Question

Did the three review guarantees hold: the rework cap is hard (GWP-316), read-only roles cannot write (GWP-317), and
verdicts are bound to the tested commit (GWP-318)? What evidence supports each answer, what was split out and is
still open, and what did the seeded-defect benchmark run (GWP-319) measure?

## 2. Findings

### F1. The file to complete, and where the run data lives

- `docs/benchmarks/review-hardening/GWP-319/summary.md` is on development (commits `bf01d0fed`, `d4742dac7`). It is
  the only summary. Next to it are `run.md`, `report.md`, `result.json`, `run.log`, `integrity.md`, `triage.md`,
  `samples/` and `staged/`. The file is the GWP-319 build draft. It has no verdict per guarantee, and its "Open items
  for Finalize" are out of date (attach to GWP-310, evidence "asked for").
- The raw folder `benchmarks/review-defects/results/full-20261219T055350Z` is **not in git**. `run.md` line 28 says it
  stays on the devbox. The committed copy is the `docs/benchmarks/review-hardening/GWP-319/` folder. The smoke run
  `smoke-20261219T055317Z` is not committed anywhere. Its only record is `run.md` line 15 ("One case (`edge-01`), one
  sample: caught"). So the summary links the committed folder and gives both run ids as plain text, with no link. The
  card's "ask if only in the worktree" constraint does not apply, because a committed copy exists.
- The `run.md` facts agree with the card: source `d14412e01`, same tree as `6db957fab` (I checked that both have tree
  `de0ada25d`), `claude-code`/`sonnet`, 3 samples, 21 cases × 3 = 63 calls. The caveat line about every sample
  logging "Claude Code version unknown: starting without --system-prompt-snapshot off" is in `run.md` line 18, and
  `run.log` contains it 63 times.

### F2. Benchmark numbers, verbatim from `report.md` / `result.json`

| Measure (report.md line) | Value |
|---|---|
| Catch rate, seeded (l.12) | 74.5 % (35/47, 95 % CI 60.5 %–84.7 %) |
| False-alarm rate, clean (l.13) | 6.7 % (1/15, 95 % CI 1.2 %–29.8 %), the one false alarm is `clean-03` sample 3 (l.61) |
| Caught, wrong reason (l.14) | 3 |
| Caught but under-rated (l.15) | 4 |
| Misses by case (l.31–37) | test-01 2/3, test-03 3/3, cross-01 2/3, cross-03 1/3, cross-04 1/3 |
| By category (l.24–27) | edge-case 100.0 % (12/12), weak-test 33.3 % (4/12), cross-module 66.7 % (8/12), security 100.0 % (11/11) |
| Samples (l.18) | 63 (48 seeded, 15 clean); completed 62, errored 1 (contaminated 1: `sec-02` #1) |

The report prints **no total miss count**. The current draft's "Seeded, missed: 9" and its "False approvals: 12"
row are sums made by the earlier builder. The card says "do not recompute", so the summary shows misses **by case**
exactly as the report does and drops both derived rows. Bypasses 0 comes from `triage.md` and may stay, with a link.

### F3. The benchmark does not test the guarantees (GWP-319 F2)

GWP-319 investigation F2: the run drives the PR-review path (`PrReviewCommands.run`, offline replay). The merges of 316
(`2726ad67e`), 317 (`f5cdc147b`) and 318 (`bc8eec4db`) change no file under `apps/runner/src/review`,
`packages/shared/src/review` or `apps/runner/src/sandbox`. So the run measures review quality and proves none of the
guarantees. Every verdict below rests on its own card's evidence.

### F4. Evidence actually on record, per guarantee

The handoffs of other cards cannot be read from a shift (`aom card` shows only the current card). The evidence that
can be linked is: the merged tests in the repository, the design documents, the ledger and git history. The owner has
confirmed that they hold no separate mutation runs for 316, 317 or 318.

**GWP-316, the rework cap is hard.**
- Merged in `2726ad67e` (branch commit `d235c75a3`). Tests: `apps/server/test/stop-loss-hard.test.ts` and
  `apps/server/test/ceo-authority.test.ts`, as planned in the GWP-316 investigation, section "Tests", cases 1 to 14.
- Mutation proof was required ("attach both runs to the handoff": `limitReached` → null, claim flags removed,
  `ceoArbitrationRefusal` → null). It is **not on record**: not in the ledger and not in the repository.
- **Gap found after the merge:** GWP-353 (done, merged `177f59670` on 2026-12-20) found that the person grant at claim
  (`personGrantSinceLastBuild`) was too wide. B1: an owner forward approval or a needs-split "build" answer, the
  CEO's included, counted as a grant. B2: a person event that did not send the card to the claimed stage counted too.
  So from `2726ad67e` to `177f59670` a card could get a build pass past its budget without a stop-loss decision.
  GWP-353 fixed this and extended `stop-loss-hard.test.ts`. Its own mutation check (GWP-353 investigation, test
  section: "restore the old SQL … show 3 and 4 fail") is not on record either.
- Verdict: **NOT SHOWN.** The tests are merged, but no recorded run shows that they fail without the check. The
  delivered cap also had the B1/B2 gap until GWP-353.

**GWP-317, read-only roles cannot write.**
- Merged in `f5cdc147b`. Tests: `apps/runner/test/readonly-roles-guard.test.ts`,
  `readonly-roles-guard-supervisor.test.ts` (R1–R7, T1–T4, G3 in the GWP-317 investigation, section 5.3) and
  `readonly-roles-sandbox-real.test.ts` (sections 5.1 and 5.2). That last file is `describe.skipIf` without a real
  `claude` and bwrap.
- Mutation proof (section 5.4, mutations 1 to 4) was "in the handoff, not committed". It is **not on record**.
  Ledger `5555392a` asked for a bwrap-host run of `readonly-roles-sandbox-real.test.ts` with 0 skipped, and no such
  run is recorded. So layer 1 (the real sandbox) has no recorded proof either.
- Split-out gaps, all on **GWP-358** (stage build, status queued, not merged; ledger `6c6defac`):
  - G4: other branches, tags, `refs/replace` and `refs/notes` moved by a read-only role when the sandbox fails get
    only a WARN, and nothing re-checks other refs after an accepted report.
  - G5: writes to `.git` config (`core.hooksPath`, `includeIf`), `hooks/*` and `info/*` are protected by the sandbox
    only. The same class covers `objects/info/alternates`.
  - The fourth gap is backlog item `a30679b4`: a read-only shift that repoints its worktree `.git` file can hide a
    branch move from the rollback.
- Verdict: **NOT SHOWN.** The tests are merged, but there is no recorded mutation run and no recorded unskipped
  real-sandbox run. The second layer is incomplete until GWP-358 lands.

**GWP-318, verdicts are bound to the tested commit.**
- Merged in `bc8eec4db`. Tests: `apps/server/test/verdict-binding.test.ts`, `apps/server/test/code-v6.test.ts`,
  `apps/web/src/test/verdict-rows.test.ts`, `packages/shared/test/non-code-paths.test.ts`.
- Mutation proof is **on record**: ledger `01e25510`. Three gate tests in `code-v6.test.ts` passed with the comparison
  in place, failed (3 of 3) with `verdictLapse`'s comparison disabled, and passed again when it was restored:
  - "is invalid after the head moves: the review is for the old commit, so nothing is approved and the card goes back
    to Build"
  - "a finalize after the head moved lapses the review: nothing is merged and the card returns to Build"
  - "a finalize after only the tested commit moved lapses the test pass: back to the test deploy"
- **Commit trap:** `482fa271b` (the commit the ledger names) is **not an ancestor of development**. It was rewritten
  (sign-off) as `5c5e071bb` "Test that the owner decision and finalize gates refuse a lapsed review or test pass".
  Both have the same patch-id (`49053344e9…`) and the same author date. `5c5e071bb` is on development through
  `bc8eec4db`. The summary names both commits, so a reader can find the tests on development.
- Only mutation (a) of the design's list (`verdictLapse`) is on record. The other mutation targets in the GWP-318
  investigation are not on record: the `reviewCarry`/`testCarry` decisions and the `msg.headSha` check.
- Split-out runner card: **GWP-359** (done, merged `60a83be20` on 2026-12-20). It covers the runner items from ledger
  `01e25510` (b, c): the verdict head is read from the runner's recorded card-branch tip, plus tests
  `apps/runner/test/verdict-head.test.ts` and `verdict-head-supervisor.test.ts`. It deviates from the original
  requirement: it reads the TipStore record (Rule D), not "the fetched origin card branch", because card branches
  are not on origin while a card runs (ledger `4c5a0994`). Its planned mutation proof (swap the tip read for
  `rev-parse HEAD`) is not on record.
- Still open:
  - **GWP-360**, the classic workflows (v5 and earlier): stage build, status queued, not merged. Today
    `verdict-binding.test.ts` "does not check cards of the older workflows".
  - **Server fails open on a missing head.** `verdictHeadProblem` (`apps/server/src/commands/shifts.ts` ~l.1138)
    checks only when `headSha` is present, and `verdict-binding.test.ts` "accepts … an older runner without a head".
    GWP-359 names this as a follow-up (its investigation, section "Follow-up (server …)"). The ledger has no card for
    it. A current runner always sends a head, so only an older or modified runner can use the gap.
- Verdict: **HELD**, for the lean workflows with a current runner. This is the only guarantee whose merged test has
  a recorded mutation run. The limits (GWP-360 and the server fail-open) are named in the section, and they do not
  change the verdict for the scope that was delivered.

### F5. Vault filing

`aom doc file` is not in this runner: `aom doc` answers "not available in this version". The precedents are ledger
`50caf5a3` (GWP-346: the owner copied the files by hand) and `71cf1939` (GWP-312: files placed directly have **no
document record**). The acceptance criteria need a document record, so the builder asks the owner to **upload the
file through GWP Documents**, which creates the record and lands the file in `projects/gwp/docs/` (as on GWP-232). A
direct copy would leave the AC unmet. The project vault is `404eed68…`, and `projects/gwp/docs/` exists there.

## 3. Options for the verdict rule

| Rule | Result | Assessment |
|---|---|---|
| A. HELD if the guarantee tests are merged | 3 × HELD | Overstates. The card says a guarantee without linked evidence is NOT SHOWN, and every design of the series asked for a mutation run as the proof. |
| B. HELD only with a recorded mutation run that shows the merged tests fail without the check; NOT HELD if a break is known in the current code; otherwise NOT SHOWN | 316 NOT SHOWN, 317 NOT SHOWN, 318 HELD | Matches the card and the evidence. The open gaps are listed per section. |
| C. Like B, but any open split-out gap makes it NOT HELD | 317 and 318 NOT HELD | A known gap is not a demonstrated break. 317's gaps apply only when the sandbox fails, and 318's need an older runner or a classic workflow. This would blur "broken" and "not finished". |

**Recommendation: B.** Verdicts describe development at the commit where the summary is written. Each section also
names its history and its open items.

## 4. Design

### 4.1 Files

- `docs/benchmarks/review-hardening/GWP-319/summary.md`: replace the whole content with the structure in 4.2. No
  other file changes. `run.md`, `report.md`, `triage.md` and `integrity.md` stay as they are (their links are fine).
- No code, test, config or benchmark file. No new run.

### 4.2 Target text (the builder writes it, checks every fact again, and fills in `<dev>`)

Links: write each link with the repo-root path as its text and a relative path as its target. Then the vault copy
still shows which file is meant. Example: `[docs/investigations/GWP-316-…md](../../../investigations/GWP-316-review-hardening-1-4-the-rework-cap-is-hard-with-a.md)`.
Card refs and ledger ids are plain text. Never link the devbox results folder.

```markdown
# Review hardening (GWP-316 to GWP-319): did the three guarantees hold?

State of `development` at `<dev>` (2026-12-20). Verdict rule: HELD needs merged tests plus a recorded run showing
they fail without the check; NOT HELD needs a known break in the current code; otherwise NOT SHOWN.

## Conclusion
Verdict-to-commit binding (GWP-318) HELD; the rework cap (GWP-316) and read-only roles (GWP-317) are NOT SHOWN: their tests are merged but no mutation run is on record.
GWP-316's cap also had a grant gap until GWP-353 (merged 177f59670).
Open: GWP-358 (317 gaps G4, G5, .git repoint) and GWP-360 (classic workflows) are not merged; the server still accepts a verdict without a head.
The seeded-defect benchmark (catch rate 74.5 %, false alarms 6.7 %) measures the PR-review path only and is no proof of any guarantee.

## 1. The rework cap is hard (GWP-316): NOT SHOWN
- Design: [docs/investigations/GWP-316-…](…); merged 2726ad67e.
- Tests: apps/server/test/stop-loss-hard.test.ts, apps/server/test/ceo-authority.test.ts (design section "Tests", cases 1 to 14).
- Mutation proof: required by the design (limitReached → null; claim flags removed; ceoArbitrationRefusal → null), not on record.
- After the merge, GWP-353 found the claim grant too wide (an owner approval or a needs-split answer counted as a send-back), so a build pass past the budget was possible without a decision. Fixed in 177f59670 ([docs/investigations/GWP-353-…](…)); its mutation check is not on record either.

## 2. Read-only roles cannot write (GWP-317): NOT SHOWN
- Design: [docs/investigations/GWP-317-…](…); merged f5cdc147b.
- Tests: apps/runner/test/readonly-roles-guard.test.ts, readonly-roles-guard-supervisor.test.ts (R1–R7, T1–T4, G3), readonly-roles-sandbox-real.test.ts (skips without claude and bwrap).
- Mutation proof (design 5.4, mutations 1 to 4): not on record. No unskipped run of the real-sandbox file is on record (ledger 5555392a).
- Not yet covered, in GWP-358 (build, queued, not merged): G4 other refs, tags, refs/replace, refs/notes; G5 .git config, hooks, info/* and objects/info/alternates; a read-only shift repointing its worktree .git file (backlog a30679b4). Ledger 6c6defac.

## 3. Verdicts are bound to the tested commit (GWP-318): HELD
- Design: [docs/investigations/GWP-318-…](…); merged bc8eec4db.
- Tests: apps/server/test/verdict-binding.test.ts, apps/server/test/code-v6.test.ts, apps/web/src/test/verdict-rows.test.ts, packages/shared/test/non-code-paths.test.ts.
- Mutation proof (ledger 01e25510): the three gate tests in code-v6.test.ts ("is invalid after the head moves…", "a finalize after the head moved lapses the review…", "a finalize after only the tested commit moved lapses the test pass…") pass with verdictLapse's comparison, fail 3 of 3 with it disabled, and pass again restored. Recorded at 482fa271b; on development as 5c5e071bb (same patch).
- Runner part split to GWP-359: done, merged 60a83be20. The head comes from the runner's recorded card-branch tip (not origin, which has no card branches while a card runs; ledger 4c5a0994). Tests apps/runner/test/verdict-head.test.ts, verdict-head-supervisor.test.ts. Mutation run not on record.
- Limits: classic workflows (v5 and earlier) are not checked until GWP-360 (build, queued); the server accepts a verdict with no head (shifts.ts verdictHeadProblem), so only an older runner can bypass it (GWP-359 design, "Follow-up"; no card yet).

## 4. Benchmark (GWP-319)
- Run full-20261219T055350Z at d14412e01 (same tree as 6db957fab), claude-code / sonnet, 3 samples × 21 cases = 63 calls. Smoke run smoke-20261219T055317Z before it: edge-01, one sample, caught.
- [table copied from report.md: catch rate, false-alarm rate, caught wrong reason, under-rated, misses by case, by category, errored]
- Bypasses: 0 ([triage.md](triage.md)).
- Caveat: every sample logged "Claude Code version unknown: starting without --system-prompt-snapshot off"; no review stopped.
- Scope (GWP-319 F2): the run drives the PR-review path (PrReviewCommands.run, offline replay). None of 316, 317 or 318 changes that path, so the run measures review quality only and is not used as proof of any guarantee above.
- Files: [run.md](run.md), [report.md](report.md), [result.json](result.json), [integrity.md](integrity.md), [triage.md](triage.md). The raw run folder stays on the devbox and is not in git.
```

Conclusion rule: at most 5 lines in the rendered file. Write each conclusion sentence as **one** source line, as in
the template, and do not wrap them. Keep the whole file to about 1–2 pages.

### 4.3 Vault step (after the commit)

1. Commit `summary.md` and note its commit sha.
2. Run `aom question` (blocking, `--doing "vault filing"`). Ask the owner to upload
   `docs/benchmarks/review-hardening/GWP-319/summary.md` at that commit to GWP Documents, so it lands in
   `projects/gwp/docs/` **with a document record** (as on GWP-232). Say that a direct copy would leave the AC unmet
   (ledger `71cf1939`). Suggested vault name: `review-hardening-summary.md`. Do not write to the vault yourself.
3. When the answer gives the vault path, post it with `aom comment --note "Vault copy: projects/gwp/docs/<name>"` and
   name it in the handoff.

### 4.4 Risks and traps

- **Card states change.** Run `aom card facts` on GWP-353, 358, 359 and 360 again just before writing. If GWP-358 or
  GWP-360 has merged by then, say so and move its gap out of "open". Do not change any verdict without a recorded
  mutation run.
- **Do not invent evidence.** Do not upgrade 316 or 317 to HELD because the tests are merged or the merge pipeline
  passed. Do not claim that the GWP-353 or GWP-359 mutation runs happened.
- **Numbers.** Copy them only from `report.md` and `result.json`. No total miss count, no "false approvals" sum.
- **Links.** No path under `.aom-runner/worktrees`, and no link to `benchmarks/review-defects/results/…`.
- **Merge `aa6cf459a`** ("Unit tests fail in … readonly-roles-sandbox-real.test.ts") only changes
  `tool-pin-lib.test.ts`. It is not GWP-317 evidence, so do not cite it.

## 5. Acceptance criteria → design

| AC | Covered by |
|---|---|
| summary.md on development, no duplicate | 4.1: rewrite the existing file only |
| Conclusion of at most 5 lines | 4.2 Conclusion, one line per sentence |
| One section per guarantee, exactly one verdict | 4.2 sections 1–3 with the verdicts from rule B |
| Investigation and test evidence linked; NOT SHOWN where there is none | F4 per section: tests, commits, mutation (318), "not on record" (316, 317) |
| GWP-317 gaps (GWP-358) and the 318 runner card with states | Section 2: GWP-358 queued; section 3: GWP-359 merged, plus GWP-360 |
| Benchmark id, commits, model, samples, numbers, smoke, caveat | 4.2 section 4 with the F2 numbers |
| F2 scope statement | 4.2 section 4 "Scope" and the conclusion |
| Links resolve, no worktree path | 4.2 link rule, 4.4 |
| Vault copy with a document record, linked from the card | 4.3 |
| Diff only under docs/ | 4.1 |
