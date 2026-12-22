New `setQuantity(cart, sku, quantity)` in the cart module. It replaces the quantity of the matching line and
refuses bad quantities (`invalid_quantity`) and SKUs that are not in the cart (`no_line`). Covered by a cart test.
