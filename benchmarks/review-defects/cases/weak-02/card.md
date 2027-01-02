# Discount labels for the till

## Description

The till shows the raw code when a discount is applied. It should show a short label for the code instead, such
as "10% off" for a percentage code or "5.00 off" for a fixed amount.

## Acceptance criteria

- [ ] `describeDiscount` returns "<value>% off" for percentage codes
- [ ] `describeDiscount` returns the amount with two decimals followed by "off" for fixed codes
- [ ] Applying codes works as before
