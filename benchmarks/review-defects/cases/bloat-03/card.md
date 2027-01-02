# Minimum spend for discount codes

## Description

Marketing wants codes that only work on larger orders, such as 20 % off orders of €50 or more. A discount code
can name a minimum subtotal; below it the code is refused with its own reason so the till can say why.

## Acceptance criteria

- [ ] A code can have an optional minimum spend in cents
- [ ] Below the minimum the code is refused with reason `below_minimum`
- [ ] At or above the minimum, and for codes without one, discounts work as before
