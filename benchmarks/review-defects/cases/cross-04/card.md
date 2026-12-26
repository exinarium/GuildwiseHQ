# Fairer rounding when splitting amounts

## Description

When an amount is split in proportion, the cents left after rounding all go to the first parts, even when another part was much closer to the next cent. Give the leftover cents to the parts with the largest rounding remainder instead (largest remainder method).

## Acceptance criteria

- [ ] allocate gives leftover cents to the parts with the largest remainders
- [ ] No part is more than one cent away from its exact share
- [ ] The parts still add up to the total
