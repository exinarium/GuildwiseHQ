# Daily sales for a day in the shop's time zone

## Description

The dashboard shows yesterday's sales. Shops are in different time zones, so a day must be the shop's calendar day, from local midnight to local midnight. Add a report for one day with the number of paid orders, the total and a readable label.

## Acceptance criteria

- [ ] salesForDay(orders, day, timeZone, currency) counts the paid orders placed on that calendar day in the shop's time zone
- [ ] The result has the day, a label such as "Tuesday 10 March", the number of orders and the total
- [ ] Orders in other currencies are left out
