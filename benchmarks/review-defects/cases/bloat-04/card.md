# Export paid orders as CSV

## Description

The bookkeeper imports sales into a spreadsheet each month. The sales report should give the paid orders of one
currency as CSV text with a header line.

## Acceptance criteria

- [ ] `salesCsv` returns a header line `order,date,total_cents` and one line per paid order in the currency
- [ ] The date is the order's UTC day (YYYY-MM-DD) and the total is in cents
- [ ] With no paid orders the output is the header line only
