# Change the quantity of a cart line

## Description

At the till, staff correct quantities with the plus and minus buttons. The cart needs a way to set the quantity
of a line directly instead of adding another line.

## Acceptance criteria

- [ ] `setQuantity(cart, sku, quantity)` sets the quantity of the line for that SKU
- [ ] Setting the quantity to 0 removes the line from the cart
- [ ] Negative or fractional quantities are refused with `invalid_quantity` and leave the cart unchanged
- [ ] A SKU that is not in the cart is refused with `no_line`
