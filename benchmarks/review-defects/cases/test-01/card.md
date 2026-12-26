# Cap percentage discounts at 50%

## Description

Marketing sometimes creates percentage codes by mistake with a very high value. Percentage codes must never take more than half of the subtotal, whatever their value.

## Acceptance criteria

- [ ] A percentage code above 50% gives a 50% discount
- [ ] Codes at or below 50% and fixed codes work as before
- [ ] The cap is covered by a test
