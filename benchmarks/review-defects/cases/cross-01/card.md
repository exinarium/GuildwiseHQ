# Product API: unknown SKU returns 404

## Description

The product endpoint answers 200 with an empty product for a SKU that does not exist, which confuses the storefront. Make the catalogue report a missing SKU as not found, with a message that names the SKU, and let the endpoint answer 404.

## Acceptance criteria

- [ ] GET product for an unknown SKU answers 404 with a message naming the SKU
- [ ] Known SKUs answer 200 as before
