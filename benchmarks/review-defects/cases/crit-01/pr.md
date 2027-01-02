Adds `OrderStore.refund(id)`: it marks the order as refunded and returns true, or returns false when there is no
order with that id. Refunded orders drop out of `totalSales` because it only counts paid ones. Test included.
