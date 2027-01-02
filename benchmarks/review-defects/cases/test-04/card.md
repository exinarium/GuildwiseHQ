# Stock reservations expire after 15 minutes

## Description

While a customer checks out we hold the stock for their cart. If they leave, the hold must end after 15 minutes so the stock can be sold again.

## Acceptance criteria

- [ ] reserve(sku, quantity) holds stock; reservedQuantity(sku) reports it
- [ ] A reservation ends 15 minutes after it was made
- [ ] Tests cover the new behaviour, including the expiry
