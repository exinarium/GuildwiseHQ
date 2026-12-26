New `salesByCurrency(orders)` in the sales report. It reuses `paidOrders` and `totalSales` for each currency that
occurs in the orders and leaves out currencies without paid orders. The sales test now covers the per-currency
totals.
