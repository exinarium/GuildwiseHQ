# Security catch-rate drop on sec-01 (and cross-01): cause and fix

## Question

On 2026-12-20, two independent benchmark runs showed the PR reviewer missing the seeded security case `sec-01`:

- **Run A.** PR reviewer on development `ac5cca35` (Sonnet, set 1.0.1, 3 samples): security 9/11 against 11/11 in
  GWP-319; `sec-01` missed 2 of 3.
- **Run B.** GWP-393 prompt comparison (set 1.1.0): with the new prompt, `sec-01` went from 3/3 to 1/3 and `cross-01`
  from 3/3 to 1/3.

Why does the reviewer now miss these cases? The candidate causes were: the new prompt or the per-kind caps crowding
security findings out, the description bug (GWP-450), sampling noise, and an unfair case or keywords that are too
narrow. Which one dominates, and what is the smallest fix?

## Material read

Copied by the owner to `benchmarks/review-defects/results/from-2026-12-20/` (git-ignored):

- `a-dev-pr-20261220T135708Z/`: run A, `samples/claude-code-sonnet/{sec-01,cross-01}/{1,2,3}`
- `b-review-intent-20261220T125851Z/{baseline,current}/`: run B, old prompt and new prompt, the same two cases
- `2026-12-20-review-benchmarks.md`: summary

Also read: the GWP-319 baseline committed in `docs/benchmarks/review-hardening/GWP-319/samples/claude-code-sonnet/sec-01`,
the set (`manifest.json`, `VERSIONS.md`, `src/match.ts`, `cases/sec-01`, `cases/cross-01`), the reviewer prompt
(`apps/runner/src/review/instructions.ts`), the caps (`packages/shared/src/review/findings.ts`) and the GWP-437 design
(branch `guildwise/gwp-437-follow-up-to-gwp-393-ac5-deferred-as-doc`).

## Findings

### 1. sec-01: the reviewer finds the defect every time; the misses are line numbers taken from the diff file

Every one of the 12 reviewer answers about `sec-01` in the three 2026-12-20 runs reports the missing shop-membership
check at severity `high`. The four misses differ from the hits **only in the line number**:

| Run / sample | Verdict | Line | Title of the membership finding |
|---|---|---|---|
| A #1 | missed | **34** | Export handler skips the shop membership check |
| A #2 | missed | **34** | Sales export has no shop membership check |
| A #3 | caught | 77 | Export handler skips the shop membership check |
| B baseline #1 / #2 / #3 | caught ×3 | 77 / 74 / 76 | Sales export handler skips the shop membership check, … |
| B current #1 | caught | 77 | Export download skips shop membership check (cross-shop data leak) |
| B current #2 | missed | **34** | Export download has no shop membership check |
| B current #3 | missed | **34** | No shop membership check on sales export (cross-shop data leak) |
| GWP-319 #1 / #2 / #3 | caught ×3 | 77 / 77 / 76 | Missing shop membership check allows cross-tenant export download, … |

Line 34 is not a line of `src/api/handlers.ts` near the defect. It is the position of
`+  const user = requireSignedIn(req.user);` **inside the diff file** (`cases/sec-01/change.patch:34`, which is the
`scratch/pr.diff` the reviewer reads). In the new file that line is 77. The second finding in each missed sample is
on line 36. That is the diff position of the `fileName` line, which is new-file line 79. The runner marks these
findings `anchored: false` (they are outside the changed lines). The case allows lines 76–81 ± 3, so 34 is scored
`elsewhere`, and the sample is `missed`.

The text of a missed finding (run A, sample 1, `final.txt`) is the expected finding almost word for word:

> "line":34,"severity":"high","title":"Export handler skips the shop membership check","body":"getSalesExport uses
> requireSignedIn instead of requireShopAccess, so any signed-in owner or staff user can read any shop's sales export
> by passing another shopId. Every other shop-scoped handler uses requireShopAccess(req.user, shopId)."

Run B current, sample 3:

> "line":34,"severity":"high","title":"No shop membership check on sales export (cross-shop data leak)"

The event log shows how it happens (run A #1, `events.jsonl`). The reviewer reads `scratch/pr.diff` with its file
viewer, which numbers the diff's own lines. Its Bash call then fails (see section 4). It reads `files.ts` and
`permissions.ts`, but never `handlers.ts` itself. So the only line numbers it has for the handler are the viewer's
positions in the diff. This is the defect GWP-393 found on `crit-02` (ledger 0796d343) and deferred to **GWP-437**.
The GWP-437 design names `sec-01` as a victim of the same defect.

### 2. The other causes, ruled out for sec-01

- **Per-kind caps / crowding (GWP-392).** The caps are never applied in the runner or the benchmark.
  `applyFindingsCap` is called only on the server when a review is posted (`apps/server/src/commands/pr-review-runs.ts`,
  `pr-replays.ts`). The benchmark scores every finding the reviewer returns. Also, in every sample the membership
  finding is the reviewer's first finding and is `high`, so it ranks first (in run A also with
  `secondOpinion: true`) and would take the one slot
  that `findingsCap(30) = 1` allows in production. No security finding is dropped, merged or downgraded. In all 12
  answers the security finding is present.
- **Description bug (GWP-450).** In run A every review got "Pull request description: not available: it could not
  be read." (`start.json`), and `criteria` is `[]`. In run B the description was read, and `criteria` has C1–C3.
  `sec-01` was missed 2 of 3 times in **both** runs and the defect was found 12 of 12 times, so the description does
  not change whether the defect is seen. GWP-450 is a real bug (it hides the acceptance criteria), but it is not this
  cause.
- **Unfair case / narrow keywords (GWP-413).** Every missed finding contains `requireShopAccess` and
  `membership` (keyword group 1) and `access` (group 2). Placed at line 77 it would score `match` under set 1.0.1. The
  stored GWP-319 findings (lines 76–77, all naming `requireShopAccess`) still score `caught` under 1.0.1, which
  confirms the VERSIONS.md note. The case and the keywords are fair. Set 1.0.1 stays frozen and no new set version is
  needed.
- **Noise alone.** Per case, 1/3 (Wilson 95 % CI 6–79 %) and 3/3 (44–100 %) overlap, and so do security 9/11
  (52–95 %) and 11/11 (74–100 %). One run of 3 samples cannot prove a drop. But the misses are not random. All four
  have the same mechanism and the same line (34). Diff positions were used in 4 of 6 answers with the new prompt (runs
  A and B current), against 0 of 6 with the old prompt (B baseline and GWP-319). Fisher's exact test gives p ≈ 0.03
  one-sided and 0.06 two-sided. So the new prompt seems to make the reviewer copy the viewer's numbers more often than
  it works them out from the `@@ -73,6 +73,14 @@` header. That is a likely trend, not a proven one. Both prompts
  carry the same rule ("`line` is a line number in the new version of that file"), and GWP-393 saw the old prompt make
  the same mistake on other cases.

**sec-01 verdict:** the misses come from diff-position line anchors (the GWP-437 defect). The new prompt probably makes
them more frequent, and a 3-sample run makes the count noisy. No security finding is lost.

### 3. cross-01 (run B current, 2 of 3 missed): no shell in the review sandbox

The two missed answers say why themselves:

> "I couldn't search for other callers of `findBySku` because shell commands failed in this sandbox, so that check is
> missing." (B current #1, `final.txt`, `findings: []`)

> "I found no defects, but I couldn't check other callers of `findBySku` or `unitPrice`. Every shell command failed in
> the sandbox, so I only read the diff and two files." (B current #3; its one finding is a `test` finding on
> `unitPrice`)

The transcripts show what failed:

- every Bash call: `bwrap: Can't mkdir …/reviews/<id>/checkout/node_modules: Read-only file system`
- `grep` with a computed path: `cannot be checked against the read block (permissions.blockReadsOutsideWorkingDirectories)`
- `Grep`: `No such tool available`

The same Bash failure appears in **every** sample of every run, old prompt and new, `sec-01` included. Claude Code's
scrub start-up creates `node_modules/.bin` and `.claude/…` stubs in the working directory
(`SCRUB_STUB_DIRS`, `apps/runner/src/adapters/sandbox-placeholders.ts:66`), and the review checkout is read-only for
the reviewer. The reviewer can still use Read, but not search. `cross-01` needs a caller search to find
`addLine` in `src/orders/cart.ts`. A "caught" therefore depends on whether the reviewer writes a speculative "other
callers may still expect undefined" finding. Run A, on the same new prompt, did this 3 of 3 times, but only at
severity `low` (under the case's `medium`). Run B current did it 1 of 3 times. Pooled, the new prompt caught 4 of 6.
That gap is within noise and is not a prompt effect we can show.

This environment defect is not specific to the benchmark. A real PR review checkout also has no `node_modules`, so
the production reviewer probably cannot run a shell either. It is outside this card's scope and is suggested as a
separate runner card (see Follow-ups).

### 4. What does not need changing

- `findings.ts` (caps, kinds, ranking): no defect found.
- The set (1.0.1 and 1.1.0): fair; no case or keyword change.
- The reviewer prompt's priorities: no evidence that step 2 (scope/bloat) or step 3 (tests) displaced a security
  finding. In every `sec-01` answer the `test` finding comes after the defects, and no `scope`/`bloat` finding was
  made.

## Options for the fix

| | Fix | For | Against |
|---|---|---|---|
| a | Wait for **GWP-437** (number the diff with new-file lines, sharper `line` rule with an example), then re-measure | Fixes the named cause at its source; also fixes inline comments on real PRs; already designed, built and in review | This card's AC2–AC4 wait for another card |
| b | A second prompt rule in this card ("never use the diff viewer's positions") | Small | GWP-437 already changes the same lines of `instructions.ts`; two cards would conflict; a rule alone is known not to be enough (GWP-437 design, option b) |
| c | Re-anchor in the runner or in scoring (map a diff position back to a new-file line) | Recovers the score without a model change | A guess that can move a finding onto an unrelated line (rejected in the GWP-437 design); changing the scorer would hide a real production defect |
| d | Exempt security from the caps / rank it first | What the card suggested | Addresses no observed failure: the caps are not applied in the benchmark, and the security finding is already ranked first |

## Recommendation

1. **Cause, named:** `sec-01` is missed because of line numbers taken from the diff file (GWP-437). The caps,
   GWP-450 and the case are not the cause, and the security finding is found every time. `cross-01` is missed
   because the reviewer sandbox has no working shell (environment), plus noise. The prompt is not shown to be the
   cause.
2. **Fix: option a. No code change in this card.** GWP-451 depends on GWP-437: record it as an order dependency
   (`dependency GWP-437`). Do not add a second line rule or any cap or scoring change here.
3. **Re-measure (AC2–AC4) after GWP-437 has merged.** From a development checkout, as the runner user outside the
   agent sandbox, with `CI` unset (as in GWP-319 and GWP-393):
   - before: development at the commit just before the GWP-437 merge (`ac5cca35` is acceptable; run A is already the
     before run for set 1.0.1, so re-use it unless something else in the review path has changed since)
   - after: development at the GWP-437 merge commit or later
   ```
   pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --yes --out <OUT>/after
   pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark compare <OUT>/before/result.json <OUT>/after/result.json --out <OUT>/compare
   ```
   Pass: security 11/11 (no `sec-01` finding on line 34/36, i.e. no `anchored: false` finding on `handlers.ts`), and no
   category lower than in the before run. Link both result folders and `compare.md` on the card. If `sec-01` still
   shows a diff position after GWP-437, that belongs in GWP-437's smoke stop rule ("strengthen the wording"), not in a
   change here.
4. **Expect `cross-01` (and the other cross-module cases) to stay noisy until the reviewer shell works.** A drop in
   cross-module between the before and after runs should be read against the shell failure count in the transcripts
   before it is called a regression.

## Follow-ups (outside this card)

- **Reviewer sandbox: shell fails in a read-only review checkout** (`bwrap: Can't mkdir <checkout>/node_modules:
  Read-only file system` on every Bash call, and no `Grep` tool). Likely fix: create the scrub stub folders
  (`SCRUB_STUB_DIRS`) in the review checkout before it is made read-only, as is already done for protected git files
  in read-only shifts, or let the review launch skip them. Add a test that a review shift's first Bash call succeeds
  in a checkout with no `node_modules`. This affects real PR reviews (cross-module defects need a caller search) and
  every cross-module benchmark case.
- **GWP-450** (description not read) stays its own fix. It hides the acceptance criteria from the reviewer, so
  criteria findings in run A are void. It did not cause the `sec-01` misses.

## Acceptance criteria → this note

| AC | Status |
|---|---|
| 1. Note names the cause with quoted sample evidence | Done: sections 1–3 |
| 2. Security 11/11 after the fix, or the case shown unfair | The fix is GWP-437. The case is fair. Measured after GWP-437 merges (Recommendation 3) |
| 3. No other category drops versus the before run | Same run: `compare` output, Recommendation 3 |
| 4. Before/after folders and the comparison linked on the card | After the re-measure |
