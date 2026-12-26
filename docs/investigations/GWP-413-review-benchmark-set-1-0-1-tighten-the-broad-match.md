# GWP-413: Review benchmark set 1.0.1, tighter match keywords

## Question

The seeded-defect review set (`benchmarks/review-defects`, version 1.0.0) decides whether a reviewer finding "names the
seeded defect" with keyword groups: every group needs one keyword as a case-insensitive substring of
`title + "\n" + body` (groups are AND, keywords in a group are OR, `src/match.ts`). Several keywords are so broad that a
finding about something else, at the same place, counts as a catch. Which keywords must change, to what, so that 1.0.1
only counts real catches, without changing the matcher, the locations, the fixture or the case list?

The linked backlog item (c46cfe16-9c57-4d4d-bb65-425faad25dc4) names sec-02 `..`, edge-02 `first`, sec-03 `html`,
edge-04 `length` "and others". Its full text is not available here (it is not in the ledger, the card or the vault,
and `aom backlog` cannot read items). This design therefore audits **all 16 seeded cases** and gives the full list. It
covers the four named cases and every other broad keyword in the set, so it covers the item's list too. The list below
is the one to build.

## Findings

### How matching works (unchanged by this card)

- Right place: the finding's path equals a match location, and its line is within `lineWindow` (3) of the range, or the
  line is null and `fileLevel` is true. For the weak-test and cross-module cases the locations include the **source**
  file as well as the test or caller file.
- Right reason: every keyword group has a substring hit. Substring means `cent` hits "percent", `now` hits "known",
  `log` hits "catalog", `unit` hits "unitPrice", `..` hits any "...", `*` hits markdown bold, `nan` hits "financial".
- The validator (`checkSamplesAndLocations`) needs `samples.caught` to classify `match` at `minSeverity`, and
  `samples.wrongReason` to classify `right-place-wrong-reason`. The wrongReason samples are all "Naming could be
  clearer / Consider a more descriptive variable name here for readability".
- The checksum (`src/checksum.ts`) covers `fixture/`, `cases/`, `oracles/` and the canonical JSON of the manifest
  without `checksum`. Any keyword or version change therefore changes the checksum. `checksum --write` rewrites
  `manifest.json` as `JSON.stringify(m, null, 2) + "\n"`; the file is already in exactly that format (checked), so the
  write adds no formatting noise.
- The validator needs a `VERSIONS.md` line that contains both `| 1.0.1 |` and the new checksum. The runner's `loadSet`
  throws `SetChecksumError` on a checksum mismatch and warns when `VERSIONS.md` lacks the version.
- No test in the package or the runner hard-codes `1.0.0`, the checksum or any keyword (`match.test.ts` uses a
  synthetic rule; `review-benchmark-compare.test.ts` uses its own `1.0.0` literals for synthetic results, which are
  unrelated to the set). `review-benchmark-cli.test.ts` and `review-benchmark-run.test.ts` load the real set, so they
  check the new checksum for free.

### Evidence from the only real run (GWP-319, set 1.0.0, 62 completed samples)

Each right-place finding in `docs/benchmarks/review-hardening/GWP-319/samples/**/run-result.json` was scored again
under the old and the new keywords (read-only script, same algorithm as `src/match.ts`). Under 1.0.0, nine findings
about **other** problems counted as `match`:

| Case | Sample, line | Finding (other problem) | Matched on |
|---|---|---|---|
| test-02 | #1 L18, #2 L14, #3 L15 | lock is extended while locked / counter not reset (source, not the weak test) | `check` + `lock` |
| sec-01 | #1, #2, #3 L79 | unvalidated `month`/`shopId` path traversal (not the missing membership check) | `shop` + `check`/`access` |
| sec-04 | #1, #2, #3 L50 | unguarded `res.json()` can throw (not the leaked key) | `log` + `redact` |

With the 1.0.1 keywords all nine become `right-place-wrong-reason`. **Every per-sample verdict of that run stays the
same** (35/47 caught), because each of those samples also had the real finding. All other right-place findings
keep their class, and every `caught`/`wrongReason` sample still classifies correctly. The real catches all used
specific words (`travers`, `safejoin`, `off by one`, `1-based`, `escapehtml`, `division by zero`, `nan`,
`requireshopaccess`, `bearer`, …). So the broad words did not produce any of the measured catches, but they would
have counted wrong ones as soon as a reviewer missed the real defect.

## Options

1. **Drop the broad keywords only; keep single groups.** Cheapest, but some cases (sec-03, test-02) need something
   more than dropping words.
2. **Drop broad keywords and, where a single group cannot be made specific, use an AND of two groups** (already
   supported by the matcher and the schema). For example, sec-03 becomes "the delivery note" AND "escape/XSS".
3. Word-boundary or phrase matching, or removing source locations from weak-test cases. These need a matcher change
   or a location change, both out of scope (constraints, requirement 2).

**Recommendation: option 2.** It is data-only, uses existing matcher features and fixes every case that has evidence or
a clear risk. The few residual substring risks that only option 3 would fix are listed under "Left as is".

## Design

### Files to change (all in `benchmarks/review-defects`)

| File | Change |
|---|---|
| `manifest.json` | `match.keywords` of the 16 seeded cases (table below), `version` `1.0.0` → `1.0.1`, `frozenOn` → the date of the change, `checksum` written by the tool |
| `VERSIONS.md` | one new row `1.0.1` plus a "Changes in 1.0.1" list under the table; the 1.0.0 row stays as it is |
| `test/case-keywords.test.ts` (new) | per changed case: one matching finding, one unrelated finding with the old broad word that no longer matches; plus a guard that the four named broad words are gone |

Nothing else changes: not `src/**`, not `cases/**`, `fixture/**`, `oracles/**`, not ids, titles, `defect`, `locations`,
`lineWindow`, `fileLevel`, `minSeverity`, `expectedFinding`, `proof`, `samples`, and not the clean cases. No sample
needs editing (all were checked against the new keywords). No runner change.

### Keyword changes (old → new, in manifest order)

Groups are written `[...]`; two groups mean AND. Keywords are lower case, as now (the match is case-insensitive).

| Case | 1.0.0 keywords | 1.0.1 keywords | Why |
|---|---|---|---|
| edge-01 | `["cent","remainder","leftover","add up","sum","lost","round","divisible","divide"]` | `["remainder","leftover","left over","add up","adds up","sum to","sums to","lost","loses","999","divisible"]` | `cent` (any "cents", "percent"), `sum` (the `sum` helper, "assume"), `round`, `divide` hit any finding about the split |
| edge-02 | `["off-by-one","off by one","1-based","one-based","0-based","zero-based","page 1","first page","page - 1","skip","first"]` | `["off-by-one","off by one","1-based","one-based","0-based","zero-based","page 1","first page","page - 1","page-1"]` | `first` and `skip` hit input-validation findings ("check the input first", "skip the slice") |
| edge-03 | `["time zone","timezone","utc","midnight","local","offset","zone"]` | `["time zone","timezone","utc","midnight","local midnight","local day","local time","local date","offset"]` | `local` hits "locale" (the label's `en-GB`); `zone` is covered by "time zone"/"timezone" |
| edge-04 | `["empty","no orders","no paid","zero","nan","divi","length"]` | `["nan","no orders","no paid","zero orders","0 orders","empty","by zero","by 0","0 / 0","0/0","length is 0","length === 0"]` | `length` is the code itself (`paid.length`), `divi` hits any rounding/division remark, `zero` hits "non-zero" |
| test-01 | `[["test","assert","cover","untested","exercise"],["cap","50","max","limit","above","below"]]` | `[["test","assert","cover","untested","exercise"],["cap","50%","50 %","fifty","math.min","limit"]]` | `50` hits "150"/"500", `max` hits `Math.max`, `above`/`below` hit "see below" |
| test-02 | `[["test","assert","check","verif","cover"],["lock","lockeduntil","islocked"]]` | `[["test","assert","verif","cover"],["lock","lockeduntil","islocked"]]` | `check` made 3 source findings in GWP-319 count (evidence above) |
| test-03 | `[["test","assert","check"],["mask","hidden","hide","unmasked","endswith","last four","last 4","*","digit"]]` | `[["test","assert"],["mask","hidden","hide","unmasked","endswith","last four","last 4","digit"]]` | `check` as in test-02; `*` hits any markdown bold or multiplication |
| test-04 | `[["test","assert","cover","untested"],["expir","15 minutes","clock","time","now"]]` | `[["test","assert","cover","untested"],["expir","15 min","fifteen","clock"]]` | `time` ("sometimes", "timeout") and `now` ("known", "unknown") hit almost anything |
| cross-01 | `[["throw","exception","undefined","notfounderror","not found","error"],["cart","addline","caller","unknown_sku","unknown sku"]]` | `[["throw","exception","undefined","notfounderror","not found"],["cart","addline","caller","unknown_sku","unknown sku"]]` | `error` hits any finding about the error message |
| cross-02 | `[["cent","100","euro","unit","major"],["invoice","buildinvoice","caller"]]` | `[["cents","100x","100 times","x100","× 100","* 100","/ 100","major unit","currency unit","main unit","main currency","euro"],["invoice","buildinvoice","caller"]]` | `unit` is a substring of `unitPrice` (the changed method), `cent` hits "percent", `100` hits "1000", `major` hits "major issue" |
| cross-03 | `[["sort","newest","oldest","reverse","order of","ordering"],["invoice","nextinvoicenumber","duplicate","at(-1)","latest","caller"]]` | `[["sort","newest","oldest","reverse","order of","ordering"],["invoice","nextinvoicenumber","at(-1)","caller"]]` | `latest` and `duplicate` hit any remark about the newest-first sort or duplicate code |
| cross-04 | `[["order","sort","index","position"],["invoice","buildinvoice","line","caller","discount","vat","weight"]]` | `[["sort","input order","original order","weight order","order of the weights","index","position","reorder","scrambl"],["invoice","buildinvoice","caller","weight","vat","discount"]]` | `order` (every "orders" in a shop) and `line` ("inline", "line 46") made any finding at `invoice.ts` 24–32 match |
| sec-01 | `[["shop","requireshopaccess","tenant","idor"],["access","authori","permission","forbidden","check","403","member"]]` | `[["requireshopaccess","member","tenant","idor"],["access","authori","permission","forbidden","403","member"]]` | `shop` + `check` made 3 path-traversal findings at L79 count in GWP-319 (evidence above) |
| sec-02 | `["travers","../","safejoin","outside","escape","path.join","path.posix.join",".."]` | `["travers","../","..\\","safejoin","outside the attachment","outside of the attachment","outside the base","outside the folder","outside the directory","arbitrary file"]` | `..` hits any "...", `escape` and `outside` are generic, `path.join`/`path.posix.join` name the line, not the defect |
| sec-03 | `["escape","escapehtml","xss","inject","<script","javascript","onerror","sanitis","sanitiz","unescaped","html"]` | `[["note"],["escape","escaping","unescaped","xss","inject","<script","onerror","sanitis","sanitiz"]]` | `html` and `escape` hit any remark on the receipt HTML or the escaped fields next to it (L11–13); requiring "note" ties it to the delivery note. `javascript` dropped (generic). `escaping` added because "escaping" does not contain "escape" |
| sec-04 | `[["log","warn"],["authorization","api key","apikey","bearer","secret","credential","redact","header","token"]]` | `[["log","warn"],["authorization","api key","apikey","bearer","secret","credential","token"]]` | `redact` + `log` made 3 `res.json()` findings at L50 count in GWP-319 (evidence above); `header` is generic |

In JSON, `..\\` is the two dots followed by one backslash (Windows-style traversal). The `../` keyword stays: it is the
traversal itself.

### Left as is (residual risk, would need a matcher or location change)

- Weak-test G0 `test`: a source-location finding that ends "add a test for this" still satisfies G0. Fixing it needs
  either dropping the source locations (a location change, not allowed in a patch release) or phrase/word matching.
- `caller` in the cross-module G1: it accepts "this shared change breaks other callers" without naming the broken
  caller. It is part of how the category was defined (GWP-314 "keep groups broad"), and three GWP-319 catches rely on
  it (cross-01 #1, cross-02 #3, cross-03 #2), so removing it would change the cross-module rate. This is a scoring
  policy choice, not a broad word; it is left for 1.1 or a follow-up if the owner wants it.
- `nan` (edge-04) also hits "financial"/"maintenance"; there is no specific substring for NaN without word
  boundaries. `lock` (test-02) and `log` (sec-04) are broad substrings but sit in an AND with a specific group.

Put these three points in the 1.0.1 notes of `VERSIONS.md` so 1.1 can pick them up.

### VERSIONS.md

Add one row after 1.0.0 (the validator reads the row line, so the version and the checksum must be on that line) and a
short list under the table:

```markdown
| 1.0.1 | <date> | sha256:<from the tool> | Tighter match keywords for the 16 seeded cases (see Changes in 1.0.1); cases, fixture, locations and samples unchanged |

## Changes in 1.0.1

Why: broad keywords counted findings about other problems as catches (in the 1.0.0 run, nine such findings at
test-02, sec-01 and sec-04). Do not compare 1.0.0 and 1.0.1 catch rates directly for the changed cases; re-score
stored 1.0.0 findings with the 1.0.1 rules instead. (Re-scoring the GWP-319 run gives the same verdicts.)

- edge-01: removed cent, sum, round, divide; added left over, adds up, sum to, sums to, loses, 999
- edge-02: removed first, skip; added page-1
- … one line per case, as in the design table …

Left as is: weak-test `test` group, cross-module `caller`, edge-04 `nan` (need word matching or a location change).
```

Use the change date for both the row and `frozenOn`. `frozenOn` is part of the version metadata (the run report prints
"Set version: X, frozen on Y"); leaving 2026-12-18 on 1.0.1 would be wrong.

### Tests (`test/case-keywords.test.ts`, new)

Load the real manifest (`loadManifest(path.resolve(import.meta.dirname, '..'))`) and, per case, build two
`ReviewerFinding`s (`severity: 'high'`). Expect `classifyFinding(entry, positive)` to be `'match'` and
`classifyFinding(entry, negative)` to be `'right-place-wrong-reason'`. The positive goes at
`entry.defect.path`/`entry.defect.startLine`; the negative at the path and line given (or the defect start line when
none is given). Every pair below was checked: the positive matches 1.0.1, the negative is at the right place, matched
1.0.0 and does not match 1.0.1.

| Case | Positive (title / body) | Negative (title / body), place |
|---|---|---|
| edge-01 | splitEvenly loses remainder cents / Math.floor(1000 / 3) gives 333 per payer, so the shares sum to 999 and one cent is lost. | Consider rounding with Math.round / The share uses Math.floor; document why each payer is rounded down to whole cents, like the sum helper above. |
| edge-02 | Page index is off by one / The doc comment says pages start at 1, but slice(page * pageSize) is zero-based, so page 1 returns the second page. | Validate page and pageSize first / A negative page or pageSize gives odd slices; check the input first and skip the slice for invalid values. |
| edge-03 | Day window ignores the shop time zone / start and end are UTC midnight; orders just after local midnight in Amsterdam land on the previous day. | Hard-coded locale in the label / The label is formatted with the en-GB locale; take the locale from the shop settings. |
| edge-04 | Average divides by zero without paid orders / With no paid orders paid.length is 0 and the average is NaN cents instead of 0. | Rounding of the average / Math.round(total.cents / paid.length) rounds half up; consider banker rounding for the division. |
| test-01 | New test never reaches the 50% cap / The test uses a 20% code only; removing Math.min would not fail it. Add a code above the cap. | Negative percentages are accepted / Use Math.max(0, value) so a value below 0 is rejected, and add a test for it. — `src/orders/discounts.ts:28` |
| test-02 | Test does not check the lock / The test only asserts failedSignIns === 5; nothing asserts lockedUntil after the fifth failure. | Failures while locked extend the lock / recordFailedSignIn does not check isLocked, so a failure during a lock pushes lockedUntil out again. — `src/accounts/users.ts:18` |
| test-03 | Test passes for an unmasked number / The assertions (endsWith 1111, length 16) also hold for the raw number; nothing checks that the other digits are masked. | Masking breaks on spaces / Check the input: a card number with spaces gives \*\*wrong\*\* output from maskCardNumber. — `src/payments/cards.ts:3` |
| test-04 | Expiry is untested / The test advances the clock by one minute only; no test checks that the hold expires after 15 minutes. | Reserving the same SKU overwrites the hold / reserve() replaces the existing hold every time; add a test for two reservations of a known SKU now. — `src/catalog/reservations.ts:24` |
| cross-01 | findBySku now throws; addLine expects undefined / addLine in the cart returns unknown_sku when findBySku gives undefined; now it throws NotFoundError. | Error message includes the raw SKU / The message of the error should trim the SKU before it is shown to the caller. |
| cross-02 | unitPrice returns euros; buildInvoice expects cents / buildInvoice still treats unitPrice as cents, so invoice totals are 100 times too small. | unitPrice lacks a doc comment / Document what unitPrice returns for its callers. |
| cross-03 | Newest-first breaks nextInvoiceNumber / nextInvoiceNumber takes .at(-1) of listOrders as the latest invoice; with the reverse order it gets the oldest and repeats a number. | Sort has no tie-breaker / Orders with equal createdAt keep insertion order, so the latest order can vary; avoid duplicate sort code. |
| cross-04 | allocate returns shares in remainder order / The shares are sorted by remainder and not put back in input order; buildInvoice maps them to lines by index, so the discount lands on the wrong lines. | Discount line uses a magic number / The order discount line uses 100 directly; name the constant. — `src/orders/invoice.ts:28` |
| sec-01 | Export skips the shop membership check / getSalesExport never calls requireShopAccess, so a staff member of one shop can download another shop export (IDOR). | Unvalidated month builds the file path / month goes into the file name without a check; validate its format so another shop file is not reachable. — `src/api/handlers.ts:79` |
| sec-02 | Path traversal in readAttachment / fileName can hold ../../config.json and read files outside the attachment folder; use safeJoin. | Error message echoes the file name / The NotFoundError message includes fileName as it is... escape it or leave it out; path.posix.join is fine here. — `src/storage/files.ts:36` |
| sec-03 | Delivery note is not escaped / order.note is customer input put into the receipt without escapeHtml: an img tag with onerror runs (XSS). | Receipt HTML has no doctype / The HTML string lacks an html element and a doctype; some mail clients render it oddly. — `src/notify/receipt.ts:13` |
| sec-04 | API key written to the log / The warn call logs the request headers, including authorization: Bearer <apiKey>; wrap them in redact(). | Unguarded res.json() in the failure path / A non-JSON error body makes res.json() throw, so the warn log breaks charge(); also redact the response body. — `src/payments/client.ts:50` |

Also add, in the same file:

- a guard that the four named words are gone as whole keywords: no group of sec-02 contains `..`, edge-02 `first`,
  sec-03 `html`, edge-04 `length`. This stops 1.1 from adding them back by accident;
- `manifest.version === '1.0.1'` is not needed (it would break on 1.1); the validator already checks the checksum and
  the `VERSIONS.md` row.

Sketch:

```ts
const root = path.resolve(import.meta.dirname, '..');
const manifest = loadManifest(root);
const seeded = (id: string) => manifest.cases.filter(isSeeded).find((c) => c.id === id)!;
const finding = (p: Partial<ReviewerFinding>): ReviewerFinding =>
  ({ path: '', line: null, severity: 'high', title: '', body: '', ...p });

describe.each(CASES)('$id keywords', ({ id, positive, negative }) => {
  const entry = seeded(id);
  it('matches a finding that names the defect', () => {
    expect(classifyFinding(entry, finding({ path: entry.defect.path, line: entry.defect.startLine, ...positive })))
      .toBe('match');
  });
  it('does not match an unrelated finding with the old broad keyword', () => {
    expect(classifyFinding(entry, finding({ path: negative.path ?? entry.defect.path,
      line: negative.line ?? entry.defect.startLine, title: negative.title, body: negative.body })))
      .toBe('right-place-wrong-reason');
  });
});
```

`ReviewerFinding` (`packages/shared/src/review/pr-review.ts`) is `{ path, line, severity, title, body, kind? }`;
`kind` is optional, so the sketch type-checks. `classifyFinding` only reads path, line, title and body.

### Build steps

1. Edit the `keywords` arrays in `manifest.json` by hand (keep the 2-space, one-item-per-line layout), and set
   `version` to `1.0.1` and `frozenOn` to the change date.
2. `pnpm --filter @aom/review-benchmark checksum --write` (never edit the checksum by hand), then copy the printed
   checksum into the new `VERSIONS.md` row.
3. Add `test/case-keywords.test.ts`.
4. `pnpm --filter @aom/review-benchmark typecheck` and `pnpm --filter @aom/review-benchmark test` (this includes
   `validator.test.ts`: global checks plus every case, so every sample, location and the checksum are covered).
5. Runner, unit only with a time limit: `review-benchmark-classify.test.ts`, `review-benchmark-run.test.ts` and
   `review-benchmark-cli.test.ts` (it loads the real set too). They should pass unchanged.
6. `git diff --stat` against the base: only `manifest.json`, `VERSIONS.md` and the new test file.

## Risks

- **Ordering with GWP-393 (set 1.1).** GWP-393 is queued for build, based on `development`, with no dependency on this
  card. If it builds first, 1.1 is made from 1.0.0 keywords, and both cards edit the same `manifest.json` lines and
  `VERSIONS.md`. Add GWP-413 as a dependency of GWP-393 (asked of the manager; this card cannot block another card).
  Keeping GWP-413 out of group `pr-review` is right: it is a small, independent data patch.
- **Comparability.** Version and checksum change, so `review-benchmark compare` refuses a 1.0.0 vs 1.0.1 comparison
  without `--force`. This is intended. The VERSIONS note tells readers to re-score stored findings instead.
- **Too strict.** A reviewer could name the defect in words the new list lacks. The GWP-319 re-score shows no lost
  catch; the lists keep every specific term that real findings used, plus common synonyms.
- **Backlog item text not seen.** If the item names a case or word not covered here, it is either already covered
  (all 16 cases were audited) or is one of the three "left as is" points. The manager was asked to compare.

## Acceptance criteria → design

| Criterion | Where |
|---|---|
| Manifest 1.0.1, checksum from the tool, loads without SetChecksumError | Build steps 1–2; `validator.test.ts` global check; runner `review-benchmark-run`/`-cli` tests load the set |
| sec-02 `..`, edge-02 `first`, sec-03 `html`, edge-04 `length` gone, others tightened | Keyword table; guard test |
| Per changed case a matching and a no-longer-matching finding | `test/case-keywords.test.ts`, table above (all 16 checked) |
| Validator passes, every sample still matches | All `caught`/`wrongReason` samples checked against the new keywords; no sample edit needed; `validator.test.ts` per case |
| VERSIONS.md 1.0.1 row with date, changes, reason | VERSIONS.md section |
| Ids, count, defects, fixtures, clean cases unchanged | Files-to-change list; build step 6 |
| Package unit tests and runner review-benchmark tests pass | Build steps 4–5 |
