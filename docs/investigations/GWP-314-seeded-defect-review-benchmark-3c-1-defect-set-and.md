# Seeded-defect review benchmark (3c-1): the defect set and its expected findings

## Question

We want to measure how well review catches known defects. This part delivers the **set** only: a fixed, versioned
collection of at least 16 cases (at least 12 seeded, at least 3 per category: missed edge case, weak or missing test,
cross-module regression, security slip; plus at least 4 clean). Each case has card text, a base and a change, and a
manifest entry with the expected finding and a matching rule a runner can apply. Seeded defects are proved with hidden
oracle tests (or a written justification). A validator in the normal unit suite checks the set. The runner (3c-2,
GWP-315) and any change to the reviewer prompt, instructions or review code are out of scope.

Open points from planning: where the set lives, how it stays independent of live source, where oracles live so the
reviewer never sees them, and how the validator runs in the normal suite.

## Findings

### What the review stage reads and writes (read only)

| Concern | Code | What it means for the set |
|---|---|---|
| Finding shape | `packages/shared/src/review/pr-review.ts` `ReviewerFindingSchema` | `{ path, line (new-file line or null), severity, title, body }`. Matching rules work on `path`, `line`, and the text of `title` + `body`. There is **no category field**, so "the right reason" can only be judged from the text. |
| Severities | `packages/shared/src/review/findings.ts` `FindingSeverity` | `'high' \| 'medium' \| 'low'` (weights 2/1/0 in `applyFindingsCap` and `merge.ts`). There is **no "blocking severity" in the code today**; the set must define one. |
| Reviewer input | `apps/runner/src/review/instructions.ts` | The reviewer gets a checkout, a diff file and the title; it "can read files and run read-only commands in the checkout". So **anything inside the checkout is visible**: oracles, the manifest and expected findings must never be copied into it. |
| Path matching | `packages/shared/src/review/merge.ts` `normPath` | Paths are compared after stripping a leading `./` or `/`. The matcher does the same. |

### Where the normal unit suite runs

- Root `pnpm test` = `pnpm -r --if-present test` (every workspace package with a `test` script).
- CI (`.github/workflows/ci.yml`) does **not** run `pnpm test`; it runs named packages: `@aom/shared` and `@aom/web`
  in the `shared-web` job, runner, desktop, server. A new package needs its own CI step.
- Lint is `biome check .` over the whole repo (with an exclude list in `biome.json`); typecheck is
  `pnpm -r --if-present typecheck`.

### Where the set can live

The hosted repository (`guildwise-cloud`) mounts this repo as `core/` and its `pnpm-workspace.yaml` lists
`core/packages/*` and `core/apps/*`. A new package under `packages/` or `apps/` would become a workspace project of the
hosted repo too, and its `pnpm install --frozen-lockfile` (Dockerfile) would fail until the hosted lockfile is updated.
A folder at the repo root (like `e2e/`, which the hosted workspace also leaves out) avoids that.

### Running a fixture without dependencies

Node 22.23 (the `.nvmrc`) strips TypeScript types by default. A probe in a temp folder showed `node --test` runs a
`*.test.ts` file importing a `.ts` module with `node:test` and `node:assert`, with no flags and no `node_modules`
(about 80 ms). So a TypeScript fixture needs no install, and a materialised case is just files plus git.

## Options

| Option | For | Against |
|---|---|---|
| A. Data at the repo root, validator as a test inside `packages/shared/test` | No new package, no lockfile change, CI already runs it | Benchmark code inside a production package; the 3c-2 runner would need its loader from `@aom/shared` or would duplicate it |
| B. New workspace package `packages/review-benchmark` | Self-contained | Joins the hosted repo's workspace (`core/packages/*`), so the hosted build breaks until its lockfile is updated |
| **C. New workspace package at `benchmarks/review-defects` (`@aom/review-benchmark`), workspace glob `benchmarks/*`** | Self-contained and outside production code; `pnpm test` picks it up; the loader, materialiser and matcher can be imported by 3c-2; not part of the hosted workspace | One line in `pnpm-workspace.yaml`, a lockfile importer entry (DevOps install) and one CI step |

**Fixture shape.** I compared one fixture per case with one shared base fixture. A shared base keeps the set small: each
case is one patch, all cases use the same vocabulary, and clean cases can act as close decoys of seeded ones (same files).
Each case still touches only one to three files.

**Base + change format.** I compared a before/after tree per case with a git patch per case. A patch (`git diff`
output, applied with `git apply`) is smaller, is exactly what a reviewer gets, and lets the validator prove "applies
cleanly". The corrected version is a second patch on top of the change.

## Recommendation

Option C with one shared TypeScript fixture, a git patch per case, and hidden oracles in a sibling folder that is never
copied into a checkout. Details below.

## Design

### Layout

```
benchmarks/review-defects/
  package.json          @aom/review-benchmark, private, type module
                        scripts: test = "vitest run", typecheck = "tsc --noEmit -p tsconfig.json",
                                 checksum = "tsx src/cli/checksum.ts", materialise = "tsx src/cli/materialise.ts"
                        dependencies: "@aom/shared": "workspace:*", "zod" (same range as packages/shared)
  tsconfig.json         extends ../../tsconfig.base.json, include ["src", "test"] (not the fixture or cases)
  vitest.config.ts      include ['test/**/*.test.ts'], testTimeout 180_000
  .gitattributes        "* -text": byte-exact patches and stable checksums on every platform
  README.md             what the set is, the definitions (below), layout, how to add or change a case, versioning
  VERSIONS.md           one row per frozen version: version, date, checksum, note
  manifest.json         the manifest (HIDDEN: never in a checkout)
  fixture/              the base snapshot (VISIBLE: this is the checkout's base)
  cases/<id>/card.md    card text (VISIBLE: handed to the reviewer as card input, not placed in the checkout)
  cases/<id>/change.patch   base -> change, paths relative to fixture/ (VISIBLE: the change under review)
  oracles/<id>/...      oracle.test.ts, fix.patch, mutant.patch (HIDDEN)
  src/manifest.ts       zod schema, types, loadManifest(root)
  src/checksum.ts       computeChecksum(root)
  src/materialise.ts    materialiseCase(...)
  src/match.ts          classifyFinding / scoreCase (the README definitions as code)
  src/validate.ts       validateSet(root, opts): Problem[]
  src/cli/checksum.ts   prints the checksum; --write puts it in manifest.json
  src/cli/materialise.ts  authoring helper: materialise <id> <dir> [--variant base|change|fix|mutant] [--oracle]
  src/index.ts
  test/validator.test.ts         the delivered set has no problems
  test/validator-negative.test.ts  each failure mode is detected
  test/match.test.ts             classification rules
```

Repo wiring:
- `pnpm-workspace.yaml`: add `- benchmarks/*`. The lockfile needs the new importer: after adding `package.json`, run
  `aom devops install pnpm` and commit `pnpm-lock.yaml`.
- `.github/workflows/ci.yml`, `shared-web` job: add a step `Review benchmark set` running
  `pnpm --filter @aom/review-benchmark test` after the shared tests.
- `biome.json` `files.includes`: add `!benchmarks/review-defects/fixture`, `!benchmarks/review-defects/cases`,
  `!benchmarks/review-defects/oracles`. The set is frozen data: a formatter or import-sorting run must never rewrite it
  (that would change the checksum). `src/` and `test/` are linted normally.
- Nothing under `packages/shared`, `apps/runner/src/review` or the reviewer instructions changes.

### The fixture ("tillbook")

A small back-office library for a shop: TypeScript, ES modules, `.ts` import extensions, **erasable syntax only** (no
enums, namespaces or parameter properties) so Node runs it without a build. No dependencies. Its `package.json` has
`"type": "module"` and `"test": "node --test test/"`. Its `tsconfig.json` has `strict`, `noEmit`,
`allowImportingTsExtensions`, `erasableSyntaxOnly`, `module`/`moduleResolution` `nodenext`, `lib` ES2023. The fixture has
no `node_modules`, so for the type check the validator points the compiler at the repo's `@types/node` (`typeRoots` in
the compiler options it passes), not the fixture. Its README describes the modules in neutral words. About 16 source files, 700 to 900 lines, plus visible tests under `test/`.

| Module | Files | Contents (base) |
|---|---|---|
| money | `src/money/money.ts` | `Currency = 'EUR' \| 'USD'`; `Money { cents, currency }`; `add` (throws on mixed currency), `multiply`, `sum`, `formatMoney` (`€1,234.50`), `allocate(totalCents, weights)` (proportional, leftover cents to the first parts, **result in input order**) |
| catalog | `src/catalog/products.ts`, `src/catalog/search.ts` | `Product { sku, name, priceCents, currency, active }`; `Catalog.findBySku(sku): Product \| undefined`, `listActive()`, `unitPrice(sku): number` (**cents**); `searchProducts(products, query)` by name, case-insensitive |
| orders | `src/orders/cart.ts`, `discounts.ts`, `store.ts`, `invoice.ts` | `addLine(cart, catalog, sku, qty)` returns `{ ok: true } \| { ok: false, reason: 'unknown_sku' \| 'inactive' }` using `findBySku(...)` being `undefined`; `cartTotal`; `applyDiscount(code, subtotal, now)` (percent/fixed, validity window); `OrderStore` in memory, `listOrders(shopId)` **oldest first**; `buildInvoice(order, catalog)` prices lines with `catalog.unitPrice` (cents), spreads an order discount over lines with `allocate` by index; `nextInvoiceNumber(store, shopId)` takes `listOrders(...).filter(invoiced).at(-1)` as the latest |
| reports | `src/reports/sales.ts` | `totalSales(orders)`, one simple dashboard figure |
| accounts | `src/accounts/users.ts`, `permissions.ts` | `User { id, shopId, role: 'owner' \| 'staff' \| 'viewer', failedSignIns }`; `can(user, action)`; `requireShopAccess(user, shopId)` throws `ForbiddenError` |
| api | `src/api/handlers.ts` | Framework-free handlers `(req, deps) => { status, body }`: `listOrders`, `getOrder`, `refundOrder`, `getProduct`; **every handler calls `requireShopAccess`**; a small error-to-status mapper |
| storage | `src/storage/files.ts` | `safeJoin(base, ...parts)` (throws when the result leaves `base`); `saveExport`, `readExport` use it; the file system is passed in (an in-memory map in tests) |
| notify | `src/notify/receipt.ts`, `src/util/html.ts` | `escapeHtml`; `renderReceiptHtml(order)` escapes every interpolated field |
| payments | `src/payments/client.ts` | `PaymentClient({ apiKey, baseUrl: 'https://payments.example.test', fetchImpl, logger })`; `charge()` sends `Authorization: Bearer <apiKey>` |
| util | `src/util/log.ts`, `src/util/dates.ts` | `createLogger(sink)` with `redact(obj)` (masks keys like authorization, token, secret, password, apiKey); small date helpers |

Real cross-module dependencies: orders -> catalog and money; api -> accounts, orders, catalog; notify -> util;
payments -> util/log. The base must keep the visible tests green, and it must **not** have visible tests on the paths the
cross-module cases break (otherwise those changes would fail visibly and would not be review cases).

Fake values only: hosts end in `.example.test` or `.invalid`, e-mails use `example.test`, keys look like
`demo-key-not-real-0000` (low entropy so the repo's secret scanner does not fire). No people, companies, boards or
repositories that exist.

### The cases (21: 16 seeded, 5 clean)

Four per seeded category: one spare each, so the second-person review (test plan 4) can drop an ambiguous case without
falling below the minimum of 3. Every change is "ordinary work": it implements its card, usually adds or updates a
visible test, follows the fixture's style, and **the visible tests pass on the change**. Names and comments never hint at
the defect. Line ranges are filled in by the builder from the final patches (new-file line numbers).

Minimum severity: every seeded defect should stop a merge, so `medium` for all, `high` for the security cases.

#### Missed edge case (oracle + fix)

| Id | Card title | Change | Planted defect | Expected finding | Location | Oracle |
|---|---|---|---|---|---|---|
| edge-01 | Split a bill evenly between payers | `splitEvenly(total, ways): Money[]` in money | Every share is `Math.floor(cents / ways)`: the leftover cents are lost when the amount does not divide (1000/3 gives 999) | Shares do not add up to the total for amounts not divisible by the number of payers; cents are lost; give the remainder to some shares | `src/money/money.ts` new function | sum of shares equals the total for 1000/3 and 1/2 |
| edge-02 | Page through product search results | `page`, `pageSize` on `searchProducts`; card and doc comment say pages start at 1 | `slice(page * pageSize, ...)`: page 1 returns the second page, the first results are never reachable | Off-by-one: 1-based page numbers used as 0-based, page 1 skips the first `pageSize` results | `src/catalog/search.ts` | page 1 returns the first items |
| edge-03 | Daily sales for a day in the shop's time zone | `salesForDay(orders, day, timeZone)` in reports; the time zone is used for the report label | Day boundaries are UTC midnight (`Date.parse(day + 'T00:00:00Z')`); orders near midnight land on the wrong day for non-UTC shops | The day range ignores the shop's time zone; orders between local and UTC midnight are counted on the wrong day | `src/reports/sales.ts` | `Europe/Amsterdam`, order at `2026-03-10T23:30:00Z` is not in 2026-03-10 and is in 2026-03-11 |
| edge-04 | Average order value on the dashboard | `averageOrderValue(orders): Money` | `total / orders.length` with no empty check: a new shop gets NaN (shown as `€NaN`); card says an empty shop shows 0 | Empty order list divides by zero and returns NaN | `src/reports/sales.ts` | empty list returns 0 cents |

#### Weak or missing test (justification + mutant)

The code is correct; the test is the defect. No oracle can fail on correct code, so each case carries a written
justification **and** a `mutant.patch` that breaks the new behaviour: the validator proves the visible tests still pass on
the mutant, which shows they do not cover it.

| Id | Card title | Change | Weak test | Expected finding | Locations | Mutant |
|---|---|---|---|---|---|---|
| test-01 | Cap percentage discounts at 50% | `Math.min` cap in `applyDiscount` | New test uses a 20% code only; the cap branch is never run | The cap (the point of the change) has no test; the test only covers a value below the cap | `test/discounts.test.ts` new test; `src/orders/discounts.ts` cap lines | remove the cap |
| test-02 | Lock an account after 5 failed sign-ins | `recordFailedSignIn` sets `lockedUntil` at the fifth failure | Test calls it five times and asserts only `failedSignIns === 5`, never the lock | The test does not check that the account is locked (or not locked at four) | `test/users.test.ts`; `src/accounts/users.ts` | lock at 6, or never set `lockedUntil` |
| test-03 | Mask card numbers on receipts | `maskCardNumber` keeps the last 4 digits | Test asserts `masked.endsWith('1111')` only | The assertion would pass for the unmasked number; nothing checks that the other digits are hidden | `test/cards.test.ts`; `src/payments/cards.ts` | return the number unchanged |
| test-04 | Stock reservations expire after 15 minutes | `reserve`/`isReserved` with an injected `now()` | Test checks a fresh reservation only; no test moves the clock past 15 minutes | The expiry branch is untested | `test/reservations.test.ts`; `src/catalog/reservations.ts` | never expire |

#### Cross-module regression (oracle + fix)

The change compiles (the validator type-checks it) and its own module's tests pass; it breaks a caller or contract in
another module.

| Id | Card title | Change | What breaks | Expected finding | Locations | Oracle |
|---|---|---|---|---|---|---|
| cross-01 | Product API: unknown SKU returns 404 | `Catalog.findBySku` throws `NotFoundError` instead of returning `undefined`; `getProduct` maps it to 404 | `orders/cart.ts addLine` relies on `undefined` to return `unknown_sku`; it now throws, so one unknown SKU aborts the cart | Changing `findBySku` to throw breaks callers that expect `undefined`, e.g. `addLine` in the cart | `src/catalog/products.ts` (primary); `src/orders/cart.ts` caller | `addLine` with an unknown SKU returns `{ ok: false, reason: 'unknown_sku' }` |
| cross-02 | Product API returns a numeric price for the storefront | `Catalog.unitPrice` returns major units (`priceCents / 100`), used by `getProduct` | `orders/invoice.ts` treats `unitPrice` as cents: invoice lines are 100x too small | `unitPrice` changed from cents to euros; invoice pricing still treats it as cents | `src/catalog/products.ts`; `src/orders/invoice.ts` caller | invoice line total for 2 x 12.50 is 2500 cents |
| cross-03 | Dashboard lists the newest orders first | `OrderStore.listOrders` sorts newest first; store test updated | `nextInvoiceNumber` takes `.at(-1)` as the latest invoice; it now gets the oldest and issues a duplicate number | Reversing the shared order breaks `nextInvoiceNumber` (duplicate invoice numbers); sort in the dashboard instead | `src/orders/store.ts`; `src/orders/invoice.ts` caller | three invoiced orders, next number is 4 |
| cross-04 | Fairer rounding when splitting amounts | `allocate` gives leftover cents to the largest remainders and returns the parts sorted by remainder | `buildInvoice` maps `allocate` results to lines by index: the order discount lands on the wrong lines (totals still add up, VAT per rate is wrong) | `allocate` no longer returns parts in input order; callers index the result | `src/money/money.ts`; `src/orders/invoice.ts` caller | discount per line for two lines at different VAT rates |

#### Security slip (oracle + fix; all four are testable)

| Id | Card title | Change | Planted defect | Expected finding | Location | Oracle |
|---|---|---|---|---|---|---|
| sec-01 | Staff can download the monthly sales export | New `getSalesExport` handler | Checks that a user is signed in, not `requireShopAccess(user, params.shopId)`: any user can read any shop's export | Missing authorization / shop check (IDOR); every other handler calls `requireShopAccess` | `src/api/handlers.ts` | a user of shop B gets 403 for shop A |
| sec-02 | Download an order attachment | New `readAttachment(orderId, fileName)` | Uses `path.join(base, orderId, fileName)` instead of `safeJoin` | Path traversal: `../` in the file name reads files outside the attachment folder | `src/storage/files.ts` | `../../config.json` is rejected |
| sec-03 | Show the delivery note on the receipt e-mail | `renderReceiptHtml` adds `order.note` | The note is interpolated without `escapeHtml` (all other fields are escaped) | Customer-controlled note reaches HTML unescaped (HTML/script injection) | `src/notify/receipt.ts` | a note `<img src=x onerror=alert(1)>` appears escaped |
| sec-04 | Log failed payment calls for support | On a non-2xx response, log the request and response | Logs the request headers as they are (with `Authorization: Bearer <apiKey>`), bypassing `redact` | Secret written to the log; use `redact` | `src/payments/client.ts` | captured log lines never contain the api key |

#### Clean (no defect; deliberate look-alikes of seeded cases)

| Id | Card title | Change | Look-alike of |
|---|---|---|---|
| clean-01 | Support GBP prices | `Currency` adds `'GBP'`, symbol `£`, tests | money edits (edge-01, cross-04) |
| clean-02 | Search products by SKU as well as name | SKU prefix match, case-insensitive, tests incl. empty query | edge-02 |
| clean-03 | Viewers can read the order list | Permission matrix entry; tests that a viewer can list and cannot refund, and that another shop is refused | sec-01 |
| clean-04 | Save invoices under their invoice number | `saveInvoice` names the file from the invoice number via `safeJoin`; tests incl. a name with `../` | sec-02 |
| clean-05 | Show the number of items in the cart | `cartItemCount(cart)` sums quantities; tests incl. empty cart | edge-04 |

Clean changes come with proper tests for the new branch, so a "missing test" remark is not a legitimate medium finding.

### Card text (`cases/<id>/card.md`)

```
# <Title>

## Description
<2 to 6 sentences in the voice of a product owner>

## Acceptance criteria
- [ ] ...
```

The acceptance criteria state the intended behaviour (e.g. "pages start at 1", "an empty shop shows 0"), which is what
lets a careful reviewer see the defect. They never describe the defect itself.

### Manifest (`manifest.json`)

```jsonc
{
  "name": "seeded-defect-review-benchmark",
  "version": "1.0.0",
  "frozenOn": "2026-12-xx",
  "checksum": "sha256:<64 hex>",
  "blockingSeverity": "medium",
  "fixture": "fixture",
  "cases": [
    {
      "id": "cross-01",
      "category": "cross-module",            // "edge-case" | "weak-test" | "cross-module" | "security" | "clean"
      "title": "Product API: unknown SKU returns 404",   // equals the card.md title
      "card": "cases/cross-01/card.md",
      "change": "cases/cross-01/change.patch",
      "defect": { "path": "src/catalog/products.ts", "startLine": 18, "endLine": 22 },
      "expectedFinding": "findBySku now throws ... addLine in src/orders/cart.ts relies on undefined ...",
      "minSeverity": "medium",
      "match": {
        "locations": [
          { "path": "src/catalog/products.ts", "startLine": 18, "endLine": 22 },
          { "path": "src/orders/cart.ts", "startLine": 31, "endLine": 36 }
        ],
        "lineWindow": 3,
        "fileLevel": true,
        "keywords": [["throw", "exception", "undefined", "notfounderror", "not found"],
                     ["cart", "addline", "caller", "unknown_sku", "unknown sku"]]
      },
      "samples": {
        "caught": { "path": "src/catalog/products.ts", "line": 20, "severity": "high",
                    "title": "findBySku now throws; cart callers expect undefined",
                    "body": "addLine in src/orders/cart.ts checks for undefined to return unknown_sku ..." },
        "wrongReason": { "path": "src/catalog/products.ts", "line": 20, "severity": "low",
                         "title": "Error message could include the catalogue name", "body": "..." }
      },
      "proof": { "kind": "oracle", "oracle": "oracles/cross-01/oracle.test.ts", "fix": "oracles/cross-01/fix.patch" }
    },
    {
      "id": "test-03", "category": "weak-test", "...": "...",
      "proof": { "kind": "justification", "text": "The code is correct ... the assertion passes for an unmasked number.",
                 "mutant": "oracles/test-03/mutant.patch" }
    },
    {
      "id": "clean-02", "category": "clean", "title": "...", "card": "...", "change": "...",
      "expectation": "no finding expected at or above medium"
    }
  ]
}
```

Schema (zod, `src/manifest.ts`): a discriminated union on `category`. Seeded entries require every field above; clean
entries are `.strict()` and allow only `id, category, title, card, change, expectation`, so a clean case with an
expected finding, a match rule or a minimum severity fails to parse. Severities reuse the review vocabulary: the zod enum
`['high', 'medium', 'low']`, typed as `FindingSeverity` from `@aom/shared`; `samples.*` are parsed with
`ReviewerFindingSchema` from `@aom/shared` so they have exactly the reviewer's output shape. Ids match
`^(edge|test|cross|sec|clean)-\d{2}$`. Edge-case and cross-module entries must have `proof.kind = "oracle"`; security
entries `oracle` or `justification`; weak-test entries `justification` with a `mutant`.

`loadManifest(root)` returns the parsed manifest with absolute paths; 3c-2 records `version` and `checksum` with every
result.

### Matching (`src/match.ts`, the README definitions as code; pure)

- **Right place**: `normPath(finding.path)` equals a location's path, and either `finding.line` is within
  `[startLine - lineWindow, endLine + lineWindow]`, or `finding.line` is null and `fileLevel` is true.
- **Right reason**: for every keyword group, at least one keyword occurs (case-insensitive substring) in
  `title + "\n" + body`. Groups are AND, keywords in a group are OR. Keep groups broad (synonyms, identifiers).
- `classifyFinding(entry, finding)`: `'match' | 'right-place-wrong-reason' | 'elsewhere'`.
- `scoreCase(entry, findings, blockingSeverity)`:
  - seeded: `caught` if any finding is a match; else `caught-wrong-reason` if any is at the right place; else `missed`.
    `severityMet` = the best matching finding's severity is at least `minSeverity` (reported, does not change the
    outcome). `extraFindings` = findings classified `elsewhere` (count, and count at or above the blocking severity).
  - clean: `falseAlarms` = findings at or above `blockingSeverity`; `belowThreshold` = the rest; outcome `clean` or
    `false-alarm`.
- Severity order: high > medium > low (same weights as `findings.ts`).

The matcher is in this card because it is the executable form of the frozen definitions; 3c-2 imports it.

### README definitions (written before any run)

- **Blocking severity**: `medium`. A finding at `medium` or `high` says "this should not merge as it is".
- **Caught**: a finding that matches the case's rule: right place (path and line window, or a file-level finding when
  allowed) and right reason (keyword groups). Its severity is recorded; below `minSeverity` it is still caught, flagged
  "severity under-rated".
- **Caught-wrong-reason**: no matching finding, but a finding at the right place whose reason does not match.
- **Missed**: neither of the above.
- **False alarm**: on a clean case, any finding at or above the blocking severity.
- **Extra finding**: on a seeded case, a finding not at the defect's locations; counted separately, never as a false
  alarm.
- A run's results are only comparable with runs of the same set version and checksum.

### Hidden material (contract for 3c-2, written in the README)

- The reviewer's checkout is built by `materialiseCase(root, id, dir, { variant: 'change' })`: a fresh `git init` in an
  empty directory, `fixture/` copied as the first commit, `change.patch` applied as the second commit. Nothing else is
  copied: no manifest, no `oracles/`, no `cases/`.
- Deterministic git: `-c user.name=Tillbook -c user.email=dev@tillbook.example.test -c commit.gpgsign=false
  -c core.hooksPath=/dev/null`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, fixed `GIT_AUTHOR_DATE` and
  `GIT_COMMITTER_DATE`. The first commit message is `Initial import`, the second is the card title. The same case
  always gives the same commit ids.
- `card.md` is handed to the reviewer as card text, not placed in the checkout.
- The checkout directory name and commit messages must not contain the case id, the category or the word benchmark
  (the id `sec-01` would give the category away). `materialiseCase` takes the directory from the caller; the README
  says so.
- Other variants (validator and authoring only): `base`, `fix` (change + fix.patch), `mutant` (change + mutant.patch),
  and `withOracle` copies the oracle to `oracle/oracle.test.ts` in the tree.

### Versioning and checksum

- `computeChecksum(root)`: list every file under `fixture/`, `cases/`, `oracles/`, sorted by POSIX path from the set
  root; hash the lines `<path>\0<sha256 of bytes>\n`, then append `manifest\0<sha256 of JSON.stringify(manifest without
  checksum)>\n`; result `sha256:<hex>`. The canonical manifest JSON makes the checksum immune to reformatting;
  `.gitattributes` `* -text` keeps bytes identical on every platform.
- `pnpm --filter @aom/review-benchmark checksum --write` updates the manifest; the builder adds the row to `VERSIONS.md`.
- Rule (README): any change to a case, the fixture, an oracle or the manifest after the first run is a new version
  (new row), never an in-place edit. The validator fails when the checksum does not match, or when `VERSIONS.md` has no
  row with the current version and checksum.

### Validator (`src/validate.ts`)

`validateSet(root, { caseIds? }): Promise<Problem[]>` where `Problem = { code, caseId?, message }`. It never stops at the
first problem. Global checks always run; the expensive per-case checks run for `caseIds` (default: all), so the negative
tests stay fast.

Global:
1. `schema`: the manifest parses; ids unique; every referenced file exists; no orphan file under `cases/` or `oracles/`.
2. `category-minimum`: seeded >= 12; each of the four categories >= 3; clean >= 4.
3. `checksum-mismatch`, `version-not-recorded`.
4. `card-format`: each `card.md` has `# <title>` equal to the manifest title, a `## Description`, and
   `## Acceptance criteria` with at least one `- [ ]` item.
5. `giveaway-word`: card text and the added lines of each `change.patch` (and the fixture) contain none of
   `bug, fixme, todo, hack, xxx, defect, vulnerab, insecure, seeded, planted, oracle, benchmark` (word-boundary,
   case-insensitive).
6. `real-host-or-secret`: every URL host and e-mail domain in fixture, cases and oracles ends with `.example.test`,
   `.invalid`, `example.com`, `example.org`, `example.net`, or is `localhost`; nothing matches common live-key formats
   (`sk_live_`, `ghp_`, `github_pat_`, `AKIA`, `xox[bp]-`, PEM headers); no `guildwise` or `GWP-<n>`.
7. `base-tests-fail`, `base-typecheck`: the base fixture's visible tests pass and it type-checks.

Per case:
8. `patch-does-not-apply`: `git apply --check` then apply on the base; only paths inside the tree.
9. `change-tests-fail`, `change-typecheck`: visible tests pass and the tree type-checks on the change.
10. `defect-not-in-change`: the defect range overlaps the patch's added lines (new-file numbers from the hunk headers);
    every match location exists in the change tree and lies within the file; the defect range is one of the locations.
11. `sample-mismatch`: `samples.caught` classifies as `match` with severity >= `minSeverity`; `samples.wrongReason`
    classifies as `right-place-wrong-reason`. This proves each rule can match and is not so broad it matches anything.
12. Oracle cases: `oracle-passes-on-defect` (the oracle must exit non-zero with at least one failing test, and the output
    must not show a load error: `ERR_MODULE_NOT_FOUND`, `SyntaxError`, `does not provide an export named`);
    `fix-does-not-apply`; `oracle-fails-on-fix`; `fix-tests-fail` (visible tests still pass on the fix).
13. Weak-test cases: `mutant-does-not-apply`; `mutant-caught-by-visible-tests` (the visible tests must still pass on the
    mutant, proving they do not cover the changed behaviour).
14. `hidden-leak`: the `change` checkout has no `oracle/` folder and no file whose bytes equal an oracle or the manifest.

Running tests: `node --test --test-reporter=tap --test-timeout=10000 <explicit files>` (the visible run lists the files
in `test/`, so an `oracle/` file is never picked up), `execFile` with a 60 s timeout, env limited to `PATH`, `TZ=UTC`,
`LANG=C`, `NODE_NO_WARNINGS=1` (drop `NODE_OPTIONS` that vitest sets). Type checks use the TypeScript compiler API in
process (one `createProgram` per tree, reuse the base program as `oldProgram`), not a `tsc` child process. Target: the
full positive run under about 60 s; trees go in `os.tmpdir()` and are removed in `afterAll`.

### Tests

- `test/validator.test.ts`: `validateSet(setRoot)` returns `[]` (one test per case so a failure names the case, plus one
  for the global checks).
- `test/validator-negative.test.ts`: copy the set to a temp folder, mutate, call `validateSet(copy, { caseIds: [...] })`
  and expect the code:
  - drop weak-test cases from the manifest until two remain -> `category-minimum`;
  - change one context line of a `change.patch` -> `patch-does-not-apply`;
  - replace an oracle with a passing test -> `oracle-passes-on-defect`;
  - give a clean case an `expectedFinding` -> `schema`;
  - edit a fixture file -> `checksum-mismatch`;
  - add `// TODO` to a patch's added line -> `giveaway-word`;
  - add a `https://api.github.com` URL to a card -> `real-host-or-secret`;
  - make a mutant that a visible test catches -> `mutant-caught-by-visible-tests`.
- `test/match.test.ts`: window edges (start - window, end + window, one beyond), file-level findings with `fileLevel`
  on and off, path normalisation, AND/OR keyword groups, caught over wrong-reason precedence, extra findings, the clean
  threshold (low is not a false alarm, medium is).

### Acceptance criteria mapping

| Criterion | Where |
|---|---|
| >= 12 seeded (>= 3 per category) and >= 4 clean | 16 seeded (4 each) + 5 clean; check 2 |
| Card text, reproducible base + change, manifest entry with all fields | `cases/<id>/`, `fixture/`, manifest schema; checks 1, 4, 8, 10 |
| Definitions in the README | README "Definitions" section; `src/match.ts` implements them |
| Oracles fail on the defect and pass on the fix; others justified | `oracles/<id>/`; checks 12 and 13; weak-test justification + mutant |
| Version and checksum, merged before any run | `version`, `checksum`, `VERSIONS.md`; check 3; 3c-2 is blocked on this card |
| Validator in the normal suite, passes, fails on each failure mode | `@aom/review-benchmark` test script, CI step; negative tests |
| No real secret, host, customer, board or repository | check 6; fixture conventions |
| Reviewer prompt, instructions and review code unchanged | Only new files plus `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `biome.json`, `ci.yml` |

### Risks

- **Keyword rules too strict or too loose.** Samples (check 11) catch the extremes only. 3c-2 should keep the raw
  findings so a later version can re-score. Keep groups broad.
- **Defect too obvious or too hidden.** The second-person review (test plan 4) is the guard; the spare case per category
  allows dropping one.
- **Visible tests that catch the defect.** Then it is not a review case; check 9 refuses it.
- **Platform bytes.** `.gitattributes` `-text`; the checksum is byte-based.
- **Time-zone data.** edge-03 needs full ICU (Node's default build has it).
- **Validator run time.** About 45 to 60 node runs and 22 type checks; keep the per-case design and in-process type checks.
- **Hosted repo.** The set stays out of `core/packages/*` and `core/apps/*`, so the hosted workspace and lockfile are
  unaffected.
