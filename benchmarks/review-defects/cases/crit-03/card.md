# Discount codes for selected shops

## Description

Shop owners with several shops want local promotions: a code that only works in the shops it was made for. When
a customer tries such a code in another shop, the till should tell them it is a code for another shop.

## Acceptance criteria

- [ ] A code can list the shops it works in; codes without a list work in every shop
- [ ] `applyDiscount` takes the shop the sale happens in
- [ ] In a shop that is not on the list the code is refused with reason `other_shop`
- [ ] Unknown codes are still refused with `unknown_code`
