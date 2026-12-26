# Subtract amounts

## Description

Refunds and corrections need to take one amount from another. The money module has `add`, but no way to subtract.

## Acceptance criteria

- [ ] `subtract(a, b)` returns a minus b in the same currency
- [ ] The result can be negative
- [ ] Amounts in different currencies cannot be subtracted and throw an error
