Discount codes can now carry `minSpendCents`. `applyDiscount` refuses such a code with `below_minimum` when the
subtotal is lower; at the minimum it applies. Test with a 20 % code that needs €50.
