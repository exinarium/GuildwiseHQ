# Percentage of an amount

## Description

Several places compute a percentage of an amount by hand (service charge, deposits). The money module should offer
one helper for it that rounds to whole cents like `multiply` does.

## Acceptance criteria

- [ ] `percentOf(amount, percent)` returns that percentage of the amount in the same currency
- [ ] The result is rounded to whole cents, half up
- [ ] The other money helpers behave as before
