# GWP-580: small runner and benchmark repairs (GWP-441 loose ends, review-set window fix)

Base: `development` at `7bfe9789d`. Two parts: an audit of the GWP-441 loose ends (backlog item 2ab81355) and a fix of
the review benchmark's match windows (backlog item bfb10112).

## 1. Question

1. Which of the GWP-441 loose ends (1a to 1e) are already on `development`, with which commit and test, and what is
   still open?
2. Which match windows of the review set `benchmarks/review-defects` use line numbers of the patch instead of the
   patched file, how should set 1.1.1 fix them, and what automated check stops this from happening again?

## 2. Findings, part 1 (GWP-441 loose ends)

All five items are on `development` and have tests. Nothing in the runner has to change. Two small gaps remain: a
per-runtime refusal test in the web (1e) and one sentence in a help article (1a).

| Item | Status | Commit | Test that proves it |
|---|---|---|---|
| 1a. A merge of main that conflicts outside the write scope is undone | **Done** | `b31cdf30b` (Undo a merge of main that conflicts outside the session's write scope) | `apps/runner/test/sync-main.test.ts`, describe `path-limited edit: a merge of main that conflicts outside the write scope is undone` (line 245). The `mid-shift` tests check that HEAD is unchanged, no MERGE_HEAD, no unmerged paths, `git status` is clean and there are no `<<<<<<<` markers (`expectUndone`), and that the result is `aborted_out_of_scope` with `outOfScope: ['src/a.ts']`. The `aom git merge-main` refusal names the paths and records no main commit. `a conflict only inside the scope, or with no scope, is left in place as before` covers the in-scope case. Shift start: a conflicted regular file joins the scope (the architect resolves it, as before); a path that cannot be bound (a symlink) is undone. The report text is tested in describe `path-limited edit: the report of a merge of main that was undone` (line 374). |
| 1b. Architect and writer chats on Claude Code run in the scoped box | **Done** | `ce9fad0b9` | `apps/runner/test/claude-scoped-box.test.ts`, describe `Claude Code: chats of a path-limited agent run in the runner box` (line 600). Loops over `architect`/`writer` × work chat/read-only mention. It checks the box's own `CLAUDE_CONFIG_DIR` (`config/scoped/chat-c1-*`), that the worktree is mounted `ro-bind`, that the work chat has `writeScope.dirs` ⊇ `docs`, and, with real bubblewrap, `expectScopedWrites` (README.md writable, `package.json` and a path outside refused). A mention is read-only (`writeScope {dirs:[],files:[]}`, `mayCommit:false`, `aomOnlyShell`). That is stricter than the role's scope and is intended. A workstation that cannot enforce the box refuses the work chat. Seatbelt on macOS is covered. |
| 1c. Copy back only the session's own transcript | **Done** | `ce9fad0b9` | `claude-scoped-box.test.ts` `two sessions of one agent: closing one copies back only its own transcript, never another's or other files` (line 236), plus `the own transcript under another project key comes back under that key; without a session id nothing does` (line 274). |
| 1d. Clean up after a failed scoped start | **Done** | `ce9fad0b9` (adapter), `1163534ae` (harness test) | `claude-scoped-box.test.ts` describe `Claude Code: a scoped start that fails releases what it created` (line 679). For a shift and for a chat: the error reaches the caller, the box cleanup runs once, `config/scoped/<id>` and the own `--settings` folder are gone, and the next start works. GWP-488 P4 "leak 2" (the proxy left behind when `launchInHarnessSandbox` throws after `startEgressProxy`) is closed: `apps/runner/src/adapters/harness-session.ts:136-166` has a try/catch that closes the proxy and removes the `aom-eg-*` dir. It is tested in `apps/runner/test/harness-launch-cleanup.test.ts` (`fails after the proxy started …`, `the proxy itself fails to start …`, `cleanup twice closes the proxy once`, `leaves the folder of another running session alone`). |
| 1e. Web tests hire the architect and the writer on every runtime | **Done**, one small gap | `ef5fbfa38`, `9a10dfbae`, `a78846dad` (GWP-567 and the write-limit cards) | `apps/web/src/test/hire-runtimes.test.tsx`: `HireDialog on every runtime` (line 204) hires `architect` and `writer` on each of `claude-code`, `codex`, `gemini` and `opencode`. It checks the sandbox warning and that the POST carries `{ roleKey, runtime: rt }`. The pack, crew and pack-team dialogs on every runtime are tested at lines 248, 305 and 321. **Gap:** the write-limit refusal (`write limit (path-limited edit) in the hire dialogs`, line 437) is tested for both roles on `claude-code` only. |

Help articles for 1a: `apps/web/src/help/articles/troubleshooting.md` (line 85, `#merge-main-skipped-conflicted`)
describes the undo. `architect.md` `#merge-main` (line 41) says only "a conflict is resolved by the architect" and does
not mention the undo. Add one sentence there.

## 3. Findings, part 2 (review-set windows)

### 3.1 Method

Every seeded case of set 1.1.0 (37 cases, 52 match locations) was checked with a read-only script (not committed).
For each case the script copied the fixture into a temp dir and ran `git apply` with the case's patch. For every
location it printed the lines of the patched file inside the window and marked which lines the change touches (the
same rule as `touchedLines`). It also printed what the window would point at if its numbers were line numbers of the
`change.patch` file. Every window was then read by hand against `expectedFinding`.

### 3.2 Windows in patch line numbers

| Case | Field | 1.1.0 | What 1.1.0 points at in the patched file | Correct (file lines) | What it covers |
|---|---|---|---|---|---|
| bloat-01 | `defect` and `match.locations[0]` (`src/notify/receipt.ts`) | 16-23 | The last two `.replace` calls of `addressText` down to `.join('')` inside `renderReceiptHtml` | **11-18** | `function addressText … }` (patch lines 16-23) |
| bloat-01 | `match.locations[1]` (`src/notify/receipt.ts`) | 16-31 | Same start, ends at `<ul>${lines}</ul>` | **11-26** | `addressText` through the `addressLine` that calls it (patch lines 16-31) |
| bloat-01 | `samples.caught.line`, `samples.wrongReason.line` | 16 | A `.replace` line (inside the window by chance) | **11** | The `addressText` declaration (patch line 16) |
| bloat-03 | `defect` and `match.locations[0]` (`src/orders/discounts.ts`) | 31-34 | The closing `}` of `applyDiscount`, a blank line, the doc comment and the signature of `amountToMinimum` | **34-37** | `export function amountToMinimum … }` (patch lines 31-34) |
| bloat-03 | `match.locations[1]` | 30-34 | `return { ok: true … }` of `applyDiscount` to the signature | **33-37** | Doc comment plus the whole function (patch lines 30-34) |
| bloat-03 | `samples.caught.line`, `samples.wrongReason.line` | 31 | The closing `}` of `applyDiscount` | **34** | The `amountToMinimum` signature (patch line 31). It must move: 31 is outside the corrected defect range |
| bloat-02 | `match.locations[1]` (`src/reports/sales.ts`) | 25-25 | `return totalSales(` | **24-24** | `const from = daysBefore(now, days);`, the call the finding wants replaced by `addDays` (patch line 25). The other two locations of bloat-02 (`sales.ts` 4-8, `dates.ts` 1-5) are file lines and are correct. This one location was written in patch numbering. |

`html.ts` 9-11 (bloat-01) is correct (`escapeHtml` in the unchanged file).

### 3.3 Windows that are correct

All 16 seeded cases of set 1.0 are correct, so `frozen-1-0.test.ts` and its digest stay untouched. These 1.1.0 cases
are also correct: scope-01..04, bloat-04, crit-01..04 and weak-01..04. Cases checked and kept:

- crit-03 `discounts.ts` 25-30 and 18-30: read as patch lines, both would end on a `diff --git` header, so they are
  file lines. 18 is the hunk's new start (`code: string`). The window covers the new parameter, the lookup filter and
  the `unknown_code` return.
- cross-02 `products.ts` 31-34 starts on the unchanged signature of the changed method, by design (1.0 case, frozen).
- weak-03 21-29 and 20-29 end on the unchanged `});` of the rewritten test.

### 3.4 Why the existing validator did not catch it

`checkSamplesAndLocations` only asks that the defect range overlaps a touched line and that `endLine` is inside the
file. Both readings pass: 16-23 overlaps the added lines 16-20. The tolerance `lineWindow` (2) then hides part of the
error. A finding on the `addressText` declaration (line 11) was scored `elsewhere` (missed) in 1.1.0, because the
window was 14-25.

## 4. Options for the automated check (2d)

| Option | Rule | Result on the set | Verdict |
|---|---|---|---|
| A. Both ends on touched lines | The defect's `startLine` and `endLine` are lines the change touches | Fails correct windows: cross-02 31 (frozen 1.0), crit-03 30, weak-03 29 | Rejected (too strict; would force changes to correct and frozen windows) |
| B. Add an anchor text to each location | The manifest names the code line the window starts on | Exact, but changes the schema and every case entry | Rejected (the card allows only window, version and note changes) |
| C. **Patch-reading detector** | For a location in a file the change touches: read its two ends once as file lines and once as line numbers of `change.patch` (mapped through the hunks to new-file lines; only `+` and context lines of that file's sections). Count how many ends land on touched lines in each reading. If the patch reading fits better, the window is reported. | 1.1.0: flags exactly bloat-01 (16-23, 16-31) and bloat-03 (31-34, 30-34). With the 1.1.1 windows: **no flag on any of the 52 locations**. | **Chosen** |
| D. Sample lines inside the defect | `samples.caught.line` and `samples.wrongReason.line` lie inside `defect` (same path, no tolerance) | All 37 cases pass with the 1.1.1 values. Without the sample fix, bloat-03 (31 vs 34-37) fails | **Chosen, together with C** |

Option C is a heuristic, but it targets the exact error class: a window copied from the diff view. It cannot catch a
window that fits equally well both ways, such as bloat-02 25 vs 24 (both readings land on added lines). That one is
fixed by hand from the audit above and recorded in VERSIONS.md.

## 5. Recommendation and design

### 5.1 Part 1

No runner code change. The builder:

1. Runs the existing tests named in section 2 to confirm they pass on the branch: `sync-main.test.ts`,
   `claude-scoped-box.test.ts`, `harness-launch-cleanup.test.ts`, `hire-runtimes.test.tsx`.
2. 1e gap (apps/web unit test, about 20 lines): in `hire-runtimes.test.tsx`, describe
   `write limit (path-limited edit) in the hire dialogs`, add a test for `architect` and `writer` × each of
   `RUNTIMES`. With `stations = [withWriteLimit({ [rt]: 'not_working' })]`, open the HireDialog for the role and assert:
   - the option `${rt} (no write limit here)` is disabled;
   - its `title` contains `cannot be enforced here`;
   - for the role's default runtime (`claude-code`), `hire-write-limit-problem` is shown and Hire is disabled.

   ```tsx
   for (const roleKey of ['architect', 'writer'])
     it.each(RUNTIMES)(`${roleKey}: %s without a working write limit cannot be picked`, async (rt) => {
       stations = [withWriteLimit({ [rt]: 'not_working' })];
       await openHire(roleKey, rt);
       const option = screen.getByRole('option', { name: `${rt} (no write limit here)` });
       expect(option).toBeDisabled();
       expect(option).toHaveAttribute('title', expect.stringContaining('cannot be enforced here'));
     });
   ```

   (`openHire` already skips `selectOptions` on a disabled option. Check that the same holds for `codex`, `gemini` and
   `opencode`.)
3. 1a doc: in `apps/web/src/help/articles/architect.md`, add one sentence to `#merge-main`, matching the tested
   behaviour: "At the start of a shift a conflicted file joins what the architect may change, so it can resolve it. A
   conflict in a path it cannot change, or a merge it starts later with `aom git merge-main` that conflicts outside its
   write scope, is undone: the worktree is left as it was, the paths are named on the card, and the merge is tried
   again at the next architect shift." Leave `troubleshooting.md` as it is (line 85 is still correct).
4. Record the audit table of section 2 in the handoff.

### 5.2 Part 2: files to change (`benchmarks/review-defects`)

**`manifest.json`.** Change only these values:

- `version`: `1.1.0` → `1.1.1`
- `frozenOn`: the build date
- `checksum`: regenerated with `pnpm --filter @aom/review-benchmark checksum --write`
- bloat-01: `defect` 16-23 → 11-18; `match.locations[0]` 16-23 → 11-18; `match.locations[1]` 16-31 → 11-26;
  `samples.caught.line` and `samples.wrongReason.line` 16 → 11
- bloat-02: `match.locations[1]` 25-25 → 24-24
- bloat-03: `defect` 31-34 → 34-37; `match.locations[0]` 31-34 → 34-37; `match.locations[1]` 30-34 → 33-37;
  `samples.caught.line` and `samples.wrongReason.line` 31 → 34

`addedIn` stays `"1.1.0"` on these cases (it records where a case was added). `SET_VERSION_1_1` in `src/manifest.ts`
stays `'1.1.0'`. Do not change anything under `cases/`, `oracles/` or `fixture/`, or any keyword, title or body.

**`VERSIONS.md`.**

- Add the row `| 1.1.1 | <date> | sha256:<new> | Match windows of bloat-01, bloat-02 and bloat-03 in new-file line numbers (see Changes in 1.1.1); cases, fixture, oracles and keywords unchanged |`.
- Add a section `## Changes in 1.1.1` that lists every value in the bulleted list above (old → new, with the field
  name).
- Add the note: "Why: these windows were given as line numbers of `change.patch`, not of the patched file. Do not compare
  1.1.0 and 1.1.1 results for these three cases; re-score stored 1.1.0 findings with the 1.1.1 rules instead."
- Leave the 1.1.0 row as it is.

**`src/validate.ts`.** Next to `addedLines`/`touchedLines`/`sharesWindow`, add:

```ts
/** New-file line of each line of a patch file (1-based line of the patch → new-file line), per file; `+` and context lines only. */
export function patchLineMap(patch: string): Map<string, Map<number, number>> { /* same walk as touchedLines, keyed by index + 1 */ }

/**
 * Line numbers in a seeded case that are not new-file lines: a location in a changed file whose ends land on changed lines
 * more often when read as line numbers of `change.patch` than as lines of the patched file, and sample lines outside the defect.
 */
export function windowProblems(entry: SeededCase, patch: string): string[] {
  const touched = touchedLines(patch);
  const byPatchLine = patchLineMap(patch);
  const out: string[] = [];
  for (const loc of entry.match.locations) {
    const t = touched.get(loc.path);
    const p = byPatchLine.get(loc.path);
    if (!t || !p) continue; // a file the change does not touch: only the past-the-end check applies
    const fit = (s: number, e: number) => Number(t.has(s)) + Number(t.has(e));
    const ps = p.get(loc.startLine);
    const pe = p.get(loc.endLine);
    if (ps !== undefined && pe !== undefined && fit(ps, pe) > fit(loc.startLine, loc.endLine))
      out.push(`window ${loc.path}:${loc.startLine}-${loc.endLine} reads as line numbers of the patch (file lines ${ps}-${pe}); give new-file line numbers`);
  }
  for (const s of [entry.samples.caught, entry.samples.wrongReason])
    if (s.line !== null && (normPath(s.path) !== normPath(entry.defect.path) || s.line < entry.defect.startLine || s.line > entry.defect.endLine))
      out.push(`sample ${s.path}:${s.line} is not inside the defect ${entry.defect.path}:${entry.defect.startLine}-${entry.defect.endLine}`);
  return out;
}
```

- Add `'window-not-file-lines'` to `ProblemCode`.
- In `checkSamplesAndLocations`, push one problem per string of `windowProblems(entry, patch)` with that code. It
  then runs over every case in `validator.test.ts` (`case <id> is valid`). Use the existing `touchedLines` for every
  case, 1.0 included (it is a superset of `addedLines`).
- `ReviewerFindingSchema.line` is nullable (a file-level finding). A sample with `line: null` is skipped by the sample
  rule. All current samples have a line.
- Import `normPath` from `./match.ts` (already imported from there: `classifyFinding`, `severityAtLeast`).

**Tests (`test/`).**

- `validator-negative.test.ts`, `describe('helpers')`: a unit test of `patchLineMap` on the small two-file patch
  already used there (expected: header and `-` lines absent, `+` and context lines mapped).
- New file `test/windows.test.ts` (or a describe in `validator-negative.test.ts`):
  1. Over every seeded case of the real manifest, `windowProblems(entry, readFile(entry.change))` is `[]`. This is
     fast (no materialise) and is the "check over every case" of the AC.
  2. bloat-01 with the old window: copy the entry and set `defect` and `match.locations[0]` to 16-23 → one problem
     whose message contains `receipt.ts:16-23` and `file lines 11-18`. With 11-18 → none.
  3. bloat-03 with the old 31-34 → flagged. bloat-03 with samples at 31 and the window 34-37 → a sample problem.
  4. `validateSet` on a copied set with bloat-01 set back to 16-23 (`copySet` + `editManifest`, `caseIds: ['bloat-01']`,
     `skipGlobal: true`) contains `window-not-file-lines`. This is the end-to-end form of the AC.
- `frozen-1-0.test.ts` stays as it is and must still pass (no 1.0 entry changes).

**`README.md` (benchmarks/review-defects).** One sentence after line 21: "1.1.1 changes only the match windows (and
sample lines) of bloat-01, bloat-02 and bloat-03, which were given in patch line numbers." In `## Validator`, add:
"every window of a changed file is in new-file line numbers (a window that fits the change better when read as line
numbers of the patch fails as `window-not-file-lines`) and both samples lie inside the defect range".

### 5.3 Data model and API

No schema change. A new exported helper pair (`patchLineMap`, `windowProblems`) and a new `ProblemCode` value. The
runner (`apps/runner/src/review/benchmark/*`) reads `version` and `checksum` from the manifest. Results of 1.1.0 and
1.1.1 are then not comparable (`compare` refuses on a version or checksum change). That is intended. No runner test
pins the real set's version or checksum. The checked references (`summarise.ts`, `report.ts`,
`review-benchmark-kinds.test.ts`) use `addedIn: '1.1.0'`, which does not change.

### 5.4 Risks

- A future case where both readings fit equally (like bloat-02) is not caught by C. The audit and VERSIONS.md cover it.
  The README rule ("locations as new-file line numbers") is unchanged.
- The new check could flag a correct window in a later case by chance (its patch reading fits better). The message
  names both readings, so an author can see it at once. With 1.1.1, no location is flagged.
- The checksum must be regenerated after the last manifest edit. `validator.test.ts` (global checks) fails
  otherwise, which makes it safe.
- **Do not run the paid benchmark.** Free checks only: `pnpm --filter @aom/review-benchmark test`, `typecheck`, and
  `pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 1 --dry-run` (prints the
  version and plan, makes no calls).

## 6. Acceptance criteria → design

| Criterion | How it is met |
|---|---|
| The card states the status of 1a-1e | Section 2 (commits and tests). The builder repeats it in the handoff; the audit is also posted on the card thread. |
| 1a test: out-of-scope conflict undone, in-scope as before | Exists: `sync-main.test.ts` line 245 ff. (`expectUndone`; `a conflict only inside the scope … left in place`). Doc sentence in `architect.md`. |
| 1b test: chats in the box with the scope, outside write refused | Exists: `claude-scoped-box.test.ts` line 600 ff. (`expectScopedWrites` with real bwrap; `ro-bind` worktree and scope dirs without it). |
| 1c test: two sessions, only own transcript | Exists: `claude-scoped-box.test.ts` line 236. |
| 1d test: failed start releases everything, next start works | Exists: `claude-scoped-box.test.ts` line 679 ff., `harness-launch-cleanup.test.ts`. |
| 1e web tests on every runtime | Exists: `hire-runtimes.test.tsx` line 204 ff. New: the per-runtime write-limit refusal for both roles. |
| 2: bloat-01 11-18 in 1.1.1; VERSIONS.md; new hash | `manifest.json` edits, `## Changes in 1.1.1`, `checksum --write`. The global validator test checks the row. |
| 2: check over every case passes and fails on 16-23 | `windowProblems` in `checkSamplesAndLocations` (runs per case in `validator.test.ts`). `windows.test.ts` covers all cases and the 16-23 negative. `validateSet` negative on a copied set. |
| No paid run | Only unit tests, validation and `--dry-run`. |
| Runner, web and benchmark suites pass | The builder runs `@aom/review-benchmark test`, the apps/web unit tests and the runner tests named above (the full runner suite where the sandbox allows). |
