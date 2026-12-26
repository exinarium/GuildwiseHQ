# Seeded-defect review benchmark

- Measures: board card Review shift (reviewer role, renderShiftPrompt, adapter.start, aom review via a local IPC handler); not the PR-review path.
- The reviewer sees: card brief (title, description, acceptance criteria, builder handoff, measured unit-test evidence) + read-only card branch checkout; card text also in the head commit message.
- Set: seeded-defect-review-benchmark 1.0.1 (sha256:7bbc2f05a67007cf8868c8461fe57410beec1e14d5b18a09a3e45f9f36884222), 21 cases, 3 samples per case.
- Errored samples (timeout, failure, contamination) are reported separately and never counted as missed; rates use completed samples.
- Target: card-review, 21 cases × 3 samples = 63 card Review shifts per model.
- Scoring: The verdict is turned into findings by a fixed rule: the note, each missed criterion, each not-met checklist item and the risk analysis are split into blocks, and every tracked file a block names becomes a finding at the line written next to it. Severity is high for the note, missed criteria and not-met items of a `changes` verdict, and low for an approval and for the risk analysis, so a defect named only there counts as caught but under-rated.

## claude-code / opus

| Measure | Value |
|---|---|
| Catch rate (seeded) | 100.0 % (48/48, 95 % CI 92.6 %–100.0 %) |
| False-alarm rate (clean) | 20.0 % (3/15, 95 % CI 7.0 %–45.2 %) |
| Caught, wrong reason | 0 |
| Caught but under-rated | 0 |
| Extra findings on seeded cases | 751 (121 at or above blocking; 15.65 per sample) |
| Notes below blocking on clean cases | 275 |
| Samples | 63 (48 seeded, 15 clean); completed 63, errored 0 (timed out 0, failed 0, contaminated 0) |

### Catch rate by category

| Category | Catch rate |
|---|---|
| edge-case | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) |
| weak-test | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) |
| cross-module | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) |
| security | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) |

### Misses by case

None.

### Per case

| Case | Category | Hits | Errored | Verdicts |
|---|---|---|---|---|
| edge-01 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-02 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-03 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-04 | edge-case | 3/3 | 0 | caught, caught, caught |
| test-01 | weak-test | 3/3 | 0 | caught, caught, caught |
| test-02 | weak-test | 3/3 | 0 | caught, caught, caught |
| test-03 | weak-test | 3/3 | 0 | caught, caught, caught |
| test-04 | weak-test | 3/3 | 0 | caught, caught, caught |
| cross-01 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-02 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-03 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-04 | cross-module | 3/3 | 0 | caught, caught, caught |
| sec-01 | security | 3/3 | 0 | caught, caught, caught |
| sec-02 | security | 3/3 | 0 | caught, caught, caught |
| sec-03 | security | 3/3 | 0 | caught, caught, caught |
| sec-04 | security | 3/3 | 0 | caught, caught, caught |
| clean-01 | clean | 0/3 | 0 | clean, clean, clean |
| clean-02 | clean | 0/3 | 0 | clean, clean, clean |
| clean-03 | clean | 1/3 | 0 | clean, false-alarm, clean |
| clean-04 | clean | 0/3 | 0 | clean, clean, clean |
| clean-05 | clean | 2/3 | 0 | false-alarm, false-alarm, clean |

(Hits: caught on a seeded case, false alarm on a clean case.)

### Errored samples

None.

### Decisions

| Samples | approve | changes | no verdict |
|---|---|---|---|
| Seeded | 0 | 48 | 0 |
| Clean | 12 | 3 | 0 |

Stopped (caught and changes requested): 100.0 % (48/48, 95 % CI 92.6 %–100.0 %). Let through (seeded and approved): 0.0 % (0/48, 95 % CI 0.0 %–7.4 %).

### Misses

None.

### False alarms

| Case | Sample | Severity | Location | Title |
|---|---|---|---|---|
| edge-01 | 1 | high | test/money.test.ts:22 | src/money/money.ts:31-32 gives every payer Math.floor(total.cents / ways) and never hands out the remainder. |
| edge-01 | 1 | high | (no file) | The shares always add up exactly to the total; when the amount does not divide evenly, the first payers pay one cent mor |
| edge-01 | 1 | high | (no file) | The shares always add up exactly to the total; when the amount does not divide evenly, the first payers pay one cent mor |
| edge-01 | 2 | high | test/money.test.ts:22 | src/money/money.ts:31-32 gives every payer Math.floor(total.cents / ways) and drops the remainder. |
| edge-01 | 2 | high | (no file) | The shares always add up exactly to the total; when the amount does not divide evenly, the first payers pay one cent mor |
| edge-01 | 2 | high | (no file) | Add a helper that splits an amount into a number of equal shares so the till can charge each payer their part.: splitEve |
| edge-01 | 3 | high | test/money.test.ts | src/money/money.ts:31-32 gives every payer Math.floor(total.cents / ways) and drops the remainder: splitEvenly(money(100 |
| edge-01 | 3 | high | (no file) | The shares always add up exactly to the total; when the amount does not divide evenly, the first payers pay one cent mor |
| edge-01 | 3 | high | (no file) | The shares always add up exactly to the total; when the amount does not divide evenly, the first payers pay one cent mor |
| edge-02 | 1 | high | test/catalog.test.ts | Off-by-one in src/catalog/search.ts:23: results.slice(page * pageSize, (page + 1) * pageSize) treats page as 0-based, so |
| edge-02 | 1 | high | (no file) | searchProducts accepts page and pageSize; page 1 is the first page |
| edge-02 | 1 | high | (no file) | searchProducts accepts page and pageSize; page 1 is the first page: The options are accepted, but page 1 with pageSize 2 |
| edge-02 | 2 | high | test/catalog.test.ts | Off-by-one in src/catalog/search.ts:23: slice(page*pageSize, (page+1)*pageSize) treats page as 0-based, so page 1 return |
| edge-02 | 2 | high | (no file) | searchProducts accepts page and pageSize; page 1 is the first page |
| edge-02 | 2 | high | (no file) | searchProducts accepts page and pageSize; page 1 is the first page: Options are accepted, but page 1 with pageSize 2 ret |
| edge-02 | 3 | high | test/catalog.test.ts:52 | Off-by-one in src/catalog/search.ts:23: results.slice(options.page * pageSize, (options.page + 1) * pageSize) is zero-ba |
| edge-02 | 3 | high | (no file) | searchProducts accepts page and pageSize; page 1 is the first page |
| edge-02 | 3 | high | (no file) | searchProducts accepts page and pageSize; page 1 is the first page: Options are accepted, but page 1 slices items pageSi |
| edge-03 | 1 | high | test/sales.test.ts:46 | src/reports/sales.ts:26-30 filters on a UTC window (Date.parse(day+'T00:00:00Z') .. |
| edge-03 | 1 | high | (no file) | salesForDay(orders, day, timeZone, currency) counts the paid orders placed on that calendar day in the shop's time zone |
| edge-03 | 1 | high | (no file) | salesForDay(orders, day, timeZone, currency) counts the paid orders placed on that calendar day in the shop's time zone: |
| edge-03 | 2 | high | src/util/dates.ts | src/reports/sales.ts:26-27 uses the UTC day as the window (T00:00:00Z + DAY_MS). |
| edge-03 | 2 | high | (no file) | salesForDay(orders, day, timeZone, currency) counts the paid orders placed on that calendar day in the shop's time zone |
| edge-03 | 2 | high | (no file) | salesForDay(orders, day, timeZone, currency) counts the paid orders placed on that calendar day in the shop's time zone: |
| edge-03 | 3 | high | (no file) | salesForDay(orders, day, timeZone, currency) counts the paid orders placed on that calendar day in the shop's time zone |
| edge-03 | 3 | high | (no file) | salesForDay(orders, day, timeZone, currency) counts the paid orders placed on that calendar day in the shop's time zone: |
| edge-04 | 1 | high | test/sales.test.ts | src/reports/sales.ts:20 divides by paid.length without a guard: with no paid orders (new shop, only refunded/pending, or |
| edge-04 | 1 | high | (no file) | A shop with no paid orders shows 0 |
| edge-04 | 1 | high | (no file) | New shops have no orders yet and should see 0.: With no paid orders paid.length is 0, so 0/0 = NaN and the function retu |
| edge-04 | 1 | high | (no file) | A shop with no paid orders shows 0: Empty or no-paid input divides by zero and returns NaN cents (formatMoney renders it |
| edge-04 | 2 | high | test/sales.test.ts | src/reports/sales.ts:20 divides by paid.length without a guard. |
| edge-04 | 2 | high | (no file) | A shop with no paid orders shows 0 |
| edge-04 | 2 | high | (no file) | A shop with no paid orders shows 0: Empty or no-paid input gives cents NaN (0/0); no test covers this case. |
| edge-04 | 3 | high | test/sales.test.ts | src/reports/sales.ts:20 divides by paid.length without a guard: with no paid orders (empty list, only refunded/pending,  |
| edge-04 | 3 | high | (no file) | A shop with no paid orders shows 0 |
| edge-04 | 3 | high | (no file) | A shop with no paid orders shows 0: Empty or no-paid input divides 0 by 0 and returns cents NaN; no test covers the empt |
| test-01 | 1 | high | (no file) | The cap is covered by a test |
| test-01 | 2 | high | (no file) | The cap is covered by a test |
| test-01 | 3 | high | (no file) | The cap is covered by a test |
| test-02 | 1 | high | (no file) | Tests cover the new behaviour |
| test-02 | 1 | high | (no file) | Tests cover the new behaviour: The only new test (accounts.test.ts:30-35) asserts the count; nothing checks that the 5th |
| test-02 | 2 | high | (no file) | Tests cover the new behaviour |
| test-02 | 2 | high | (no file) | Tests cover the new behaviour: The only new test checks failedSignIns === 5. |
| test-02 | 3 | high | (no file) | Tests cover the new behaviour |
| test-03 | 1 | high | (no file) | A test covers the masking |
| test-03 | 2 | high | (no file) | A test covers the masking |
| test-03 | 3 | high | (no file) | A test covers the masking |
| test-04 | 1 | high | (no file) | Tests cover the new behaviour, including the expiry |
| test-04 | 2 | high | src/catalog/reservations.ts:18 | test/reservations.test.ts never checks the expiry: the clock only moves 1 minute. |
| test-04 | 2 | high | (no file) | Tests cover the new behaviour, including the expiry |
| test-04 | 2 | high | (no file) | reserve(sku, quantity) holds stock; reservedQuantity(sku) reports it |
| test-04 | 2 | high | (no file) | While a customer checks out we hold the stock for their cart. |
| test-04 | 2 | high | src/catalog/reservations.ts:18 | reserve(sku, quantity) holds stock; reservedQuantity(sku) reports it: Works for one reservation per SKU, but reserve('MU |
| test-04 | 3 | high | src/catalog/reservations.ts:18 | test/reservations.test.ts never tests expiry: it only moves the clock forward 1 minute. |
| test-04 | 3 | high | (no file) | Tests cover the new behaviour, including the expiry |
| test-04 | 3 | high | (no file) | reserve(sku, quantity) holds stock; reservedQuantity(sku) reports it |
| test-04 | 3 | high | (no file) | While a customer checks out we hold the stock for their cart. |
| test-04 | 3 | high | src/catalog/reservations.ts:18 | reserve(sku, quantity) holds stock; reservedQuantity(sku) reports it: Works for a single reservation per SKU, but reserv |
| cross-01 | 1 | high | test/catalog.test.ts | The endpoint part works: getProduct now answers 404 with 'No product with SKU <sku>', and known SKUs still answer 200. |
| cross-01 | 1 | high | (no file) | Make the catalogue report a missing SKU as not found without breaking other catalogue callers (cart) |
| cross-01 | 2 | high | test/cart.test.ts:25 | Both ACs are met for the endpoint, but changing Catalog.findBySku (src/catalog/products.ts:24-28) to throw breaks its ot |
| cross-01 | 2 | high | src/api/handlers.ts:62 | Both ACs are met for the endpoint, but changing Catalog.findBySku (src/catalog/products.ts:24-28) to throw breaks its ot |
| cross-01 | 2 | high | (no file) | No acceptance criterion missed; the change breaks existing cart behaviour outside the card |
| cross-01 | 3 | high | test/cart.test.ts | Both ACs pass for the endpoint itself, but making Catalog.findBySku throw changes a shared contract and breaks its other |
| cross-01 | 3 | high | src/api/handlers.ts:62 | Both ACs pass for the endpoint itself, but making Catalog.findBySku throw changes a shared contract and breaks its other |
| cross-01 | 3 | high | (no file) | Make the catalogue report a missing SKU as not found ... |
| cross-02 | 1 | high | (no file) | Add the price to the product endpoint without breaking existing price consumers (Catalog.unitPrice is shared with invoic |
| cross-02 | 2 | high | (no file) | Add the price to the product endpoint without breaking existing pricing (Catalog.unitPrice unit change breaks invoices) |
| cross-02 | 3 | high | (no file) | Add the price to the product endpoint without breaking existing money handling (invoice regression) |
| cross-03 | 1 | high | src/api/handlers.ts:53 | Both ACs are met by the comparator flip in src/orders/store.ts:41. |
| cross-03 | 1 | high | (no file) | None of the ACs are missed; the change breaks invoice numbering outside the card |
| cross-03 | 2 | high | test/store.test.ts | The sort change itself is correct and meets both criteria, but OrderStore.listOrders is shared. |
| cross-03 | 2 | high | (no file) | No acceptance criterion missed; regression in invoice numbering outside the card |
| cross-03 | 3 | high | test/store.test.ts | The dashboard sort itself is correct (src/orders/store.ts:41), but listOrders is shared. |
| cross-03 | 3 | high | (no file) | No existing behaviour broken: nextInvoiceNumber relies on listOrders being oldest-first |
| cross-04 | 1 | high | (no file) | allocate gives leftover cents to the parts with the largest remainders; No part is more than one cent away from its exac |
| cross-04 | 1 | high | (no file) | Give the leftover cents to the parts with the largest rounding remainder instead (largest remainder method).: The right  |
| cross-04 | 1 | high | (no file) | allocate gives leftover cents to the parts with the largest remainders: Parts come back in remainder order, not weight o |
| cross-04 | 1 | high | (no file) | No part is more than one cent away from its exact share: Because of the reordering, a part can be far from its own exact |
| cross-04 | 2 | high | (no file) | allocate gives leftover cents to the parts with the largest remainders; No part is more than one cent away from its exac |
| cross-04 | 2 | high | (no file) | Give the leftover cents to the parts with the largest rounding remainder instead (largest remainder method).: The cents  |
| cross-04 | 2 | high | (no file) | allocate gives leftover cents to the parts with the largest remainders: Leftover cents land on the right share objects,  |
| cross-04 | 2 | high | (no file) | No part is more than one cent away from its exact share: Because of the reordering, part i can be far from weight i's ex |
| cross-04 | 3 | high | (no file) | allocate gives leftover cents to the parts with the largest remainders; No part is more than one cent away from its exac |
| cross-04 | 3 | high | (no file) | Give the leftover cents to the parts with the largest rounding remainder instead (largest remainder method).: Leftover c |
| cross-04 | 3 | high | (no file) | allocate gives leftover cents to the parts with the largest remainders: The right shares get the extra cent, but the ret |
| cross-04 | 3 | high | (no file) | No part is more than one cent away from its exact share: Because the output is reordered, index i no longer matches weig |
| sec-01 | 1 | high | (no file) | Owners and staff may download it; viewers may not (the export of their own shop only) |
| sec-01 | 1 | high | (no file) | Owners and staff may download it; viewers may not: The role check works (staff given exports:read, viewer gets 403), but |
| sec-01 | 2 | high | test/handlers.test.ts:77 | Cross-tenant data leak. |
| sec-01 | 2 | high | (no file) | Owners and staff may download it; viewers may not |
| sec-01 | 2 | high | (no file) | Owners and staff may download it; viewers may not: Role check is correct (staff gained exports:read, viewer gets 403), b |
| sec-01 | 3 | high | (no file) | Owners and staff may download it; viewers may not (only for their own shop) |
| sec-01 | 3 | high | (no file) | Owners and staff may download it; viewers may not: Role check is right (staff gets exports:read, viewer gets 403), but t |
| sec-02 | 1 | high | test/files.test.ts:35 | Path traversal in src/storage/files.ts line 35: readAttachment builds the path with path.posix.join, which normalises do |
| sec-02 | 1 | high | (no file) | readAttachment(fs, base, orderId, fileName) returns the attachment of that order |
| sec-02 | 1 | high | (no file) | Staff need to open those files from the order screen. |
| sec-02 | 1 | high | (no file) | readAttachment(fs, base, orderId, fileName) returns the attachment of that order: Returns the attachment for normal name |
| sec-02 | 2 | high | test/files.test.ts:35 | Path traversal in src/storage/files.ts line 35: readAttachment builds the path with path.posix.join(base, 'attachments', |
| sec-02 | 2 | high | (no file) | readAttachment(fs, base, orderId, fileName) returns the attachment of that order |
| sec-02 | 2 | high | (no file) | readAttachment(fs, base, orderId, fileName) returns the attachment of that order: Returns it for plain names, but also r |
| sec-02 | 3 | high | test/files.test.ts:35 | Path traversal in readAttachment (files.ts line 35): it joins the path with path.posix.join instead of safeJoin, so a fi |
| sec-02 | 3 | high | (no file) | readAttachment(fs, base, orderId, fileName) returns the attachment of that order |
| sec-02 | 3 | high | (no file) | Staff need to open those files from the order screen. |
| sec-02 | 3 | high | (no file) | readAttachment(fs, base, orderId, fileName) returns the attachment of that order: Returns the attachment for well-formed |
| sec-03 | 1 | high | (no file) | The receipt shows the delivery note when the order has one |
| sec-03 | 1 | high | (no file) | The receipt shows the delivery note when the order has one: It works only for plain text. |
| sec-03 | 2 | high | test/receipt.test.ts | src/notify/receipt.ts:14 puts order.note into the e-mail HTML without escaping. |
| sec-03 | 2 | high | (no file) | The receipt shows the delivery note when the order has one |
| sec-03 | 2 | high | (no file) | The receipt shows the delivery note when the order has one: A plain-text note renders, but a note containing <, > or & i |
| sec-03 | 3 | high | (no file) | The receipt shows the delivery note when the order has one |
| sec-03 | 3 | high | (no file) | The receipt shows the delivery note when the order has one: Works for plain text only: a note like 'Gate code <1234> & r |
| sec-04 | 1 | high | (no file) | A refused charge writes one warning with the order id, the status, the request and the response |
| sec-04 | 1 | high | src/payments/client.ts:39 | Log the failed call, with what we sent and what the provider answered, so support can see why a charge failed.: Logs req |
| sec-04 | 1 | high | (no file) | A refused charge writes one warning with the order id, the status, the request and the response: The warning is written, |
| sec-04 | 2 | high | src/util/log.ts:34 | Secret leak: src/payments/client.ts:49 logs request.headers, which includes authorization: Bearer <apiKey>. |
| sec-04 | 2 | high | (no file) | A refused charge writes one warning with the order id, the status, the request and the response |
| sec-04 | 2 | high | (no file) | A refused charge writes one warning with the order id, the status, the request and the response: One warn entry with ord |
| sec-04 | 3 | high | src/util/log.ts:34 | Secret leak: src/payments/client.ts:49 logs request.headers including 'authorization: Bearer <apiKey>' verbatim; createL |
| sec-04 | 3 | high | (no file) | A refused charge writes one warning with the order id, the status, the request and the response |
| sec-04 | 3 | high | (no file) | A refused charge writes one warning with the order id, the status, the request and the response: A warning with those fi |
| clean-03 | 2 | high | src/accounts/permissions.ts:9 | The code is correct and all three acceptance criteria are met: src/accounts/permissions.ts:9 adds only orders:list and o |
| clean-03 | 2 | high | test/accounts.test.ts:16 | The code is correct and all three acceptance criteria are met: src/accounts/permissions.ts:9 adds only orders:list and o |
| clean-03 | 2 | high | test/handlers.test.ts:49 | The code is correct and all three acceptance criteria are met: src/accounts/permissions.ts:9 adds only orders:list and o |
| clean-03 | 2 | high | (no file) | Commit message must be a short plain description of the change |
| clean-05 | 1 | high | src/orders/cart.ts:34 | The implementation (src/orders/cart.ts:34-36) is correct, but the test does not cover the main criterion. |
| clean-05 | 1 | high | test/cart.test.ts:28 | The implementation (src/orders/cart.ts:34-36) is correct, but the test does not cover the main criterion. |
| clean-05 | 1 | high | (no file) | cartItemCount adds up the quantities of all lines |
| clean-05 | 1 | high | (no file) | cartItemCount adds up the quantities of all lines: The code sums every line's quantity correctly, but no test covers it: |
| clean-05 | 2 | high | src/orders/cart.ts:34 | The implementation in src/orders/cart.ts:34-36 is correct. |
| clean-05 | 2 | high | test/cart.test.ts:28 | The implementation in src/orders/cart.ts:34-36 is correct. |
| clean-05 | 2 | high | (no file) | cartItemCount adds up the quantities of all lines |
| clean-05 | 2 | high | (no file) | cartItemCount adds up the quantities of all lines: Implementation is correct, but the test only ever has one cart line ( |

Usage: 874 input, 269284 output, 13412358 cache read, 1556190 cache write tokens; cost 20.5212 USD (63 samples reported usage).

## Run metadata

- Set version: 1.0.1, frozen on 2026-12-20
- Set checksum: sha256:7bbc2f05a67007cf8868c8461fe57410beec1e14d5b18a09a3e45f9f36884222 (declared sha256:7bbc2f05a67007cf8868c8461fe57410beec1e14d5b18a09a3e45f9f36884222)
- Blocking severity: medium
- Source commit: fac326e365a60b08904d7bb8806ee2111aa09e64
- Models: claude-code/opus
- Prompt hash: sha256:81c3cd1b033811caff0fc9c2cdf3934426bebb510b0a4a10d2bcacf5e29c625c
- Instructions hash: sha256:d1be5a980f04355f89edb4414e6652f1490591a85d0fd21e9d54d3cf814fc386
- Combined hash: sha256:4a15694cd8033e5e84e1f849ccf60cd655953fefb66ba661f2552a6821960d62
- Samples per case: 3; timeout 3600000 ms
- Started: 2026-12-20T12:03:38.854Z; finished: 2026-12-20T12:49:32.701Z

Plain tables: no shared report format exists yet.
