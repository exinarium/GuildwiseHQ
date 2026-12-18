# Product API returns a numeric price for the storefront

## Description

The storefront shows the price of a product and wants it as a plain number in the main currency unit (12.5 for €12.50) instead of cents. Add the price to the product endpoint.

## Acceptance criteria

- [ ] GET product answers the product and price, e.g. 12.5 for a product of €12.50
- [ ] An unknown SKU still answers 200 with product null
