# Refund an order from the order store

## Description

Support staff refund orders by hand today. The order store should mark an order as refunded so the sales report
stops counting it.

## Acceptance criteria

- [ ] `refund(id)` marks a paid order as refunded and returns true
- [ ] Unknown order ids return false
- [ ] Only paid orders can be refunded: open or already refunded orders are left unchanged and the call returns false
