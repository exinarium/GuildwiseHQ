# Tillbook

Back-office library for a small shop: prices, the product catalogue, carts and orders, invoices, simple sales
reports, staff accounts, request handlers, file storage, receipt e-mails and a payment provider client.

TypeScript, ES modules, no dependencies. Node runs the sources directly.

```
npm test            # node --test test/*.test.ts
npm run typecheck   # tsc --noEmit
```

| Folder | What it holds |
|---|---|
| `src/money` | Amounts in cents per currency, formatting, splitting an amount over weights |
| `src/catalog` | Products, lookup by SKU, search |
| `src/orders` | Carts, discount codes, the order store, invoices |
| `src/reports` | Sales figures for the dashboard |
| `src/accounts` | Users, roles and permissions |
| `src/api` | Request handlers (framework-free) |
| `src/storage` | Exports and other files in the shop's storage folder |
| `src/notify` | Receipt e-mails |
| `src/payments` | Client for the payment provider |
| `src/util` | Errors, logging, HTML and date helpers |

Amounts are always whole cents. Every handler checks that the signed-in user belongs to the shop in the request.
