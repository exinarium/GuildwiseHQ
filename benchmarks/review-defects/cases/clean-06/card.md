# Take a product out of the catalogue

## Description

Products that are no longer sold should be taken out of the catalogue entirely, not only switched off.

## Acceptance criteria

- [ ] `remove(sku)` takes the product with that SKU out of the catalogue and returns true
- [ ] A SKU that is not in the catalogue returns false
- [ ] Surrounding spaces in the SKU are ignored, as in `findBySku`
