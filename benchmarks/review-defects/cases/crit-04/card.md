# Change a product's price

## Description

Prices change a few times a year. Staff should be able to set a new unit price for a product in the catalogue
without re-adding it.

## Acceptance criteria

- [ ] `setPrice(sku, priceCents)` changes the unit price of the product
- [ ] An unknown SKU throws an error
- [ ] A negative or fractional price throws a RangeError and keeps the old price
- [ ] The other fields of the product stay as they were
