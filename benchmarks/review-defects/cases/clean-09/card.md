# List the discount codes that can be used now

## Description

The till should show which codes are running today. The discount module needs a list of the codes that are valid
at a given moment.

## Acceptance criteria

- [ ] `activeCodes(codes, now)` returns the codes whose validity window contains `now`
- [ ] A code is valid from `validFrom` and no longer valid at `validUntil`, as in `applyDiscount`
- [ ] The codes keep their original order
