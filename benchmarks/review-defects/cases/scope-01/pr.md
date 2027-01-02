Product search now matches the SKU as well as the name, so typing `tea-0` at the till finds both teas.

- `searchProducts` checks `p.sku` next to `p.name`, case-insensitive; the order by name is unchanged.
- New test for SKU queries.
