New `recentSales(orders, currency, now, days)` in the sales report: the paid orders of the last `days` days, start
included, `now` excluded. Reuses `totalSales` for the filtering by status and currency. Tests cover the window edges
and refunded orders.
