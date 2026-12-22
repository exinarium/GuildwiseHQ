Adds `src/reports/csv.ts` with `salesCsv(orders, currency)`, built on `paidOrders` from the sales report. Output is
a header line plus one line per paid order (id, UTC day, total in cents). Tests for the export and the empty case.
