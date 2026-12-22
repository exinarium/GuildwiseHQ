# Sales of the last days on the dashboard

## Description

Shop owners want to see how the past week went without exporting anything. The sales report needs a total of the
paid orders of the last few days, counted back from now.

## Acceptance criteria

- [ ] `recentSales` returns the total of the paid orders created in the given number of days before `now`
- [ ] An order created exactly `days` days before `now` is counted; an order created at `now` is not
- [ ] Refunded orders and orders in other currencies are not counted
