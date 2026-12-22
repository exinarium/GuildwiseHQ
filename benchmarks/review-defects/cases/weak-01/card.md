# Say "unavailable" for inactive products at the till

## Description

Staff found the word "inactive" confusing when a product cannot be sold. When a cart line is refused because the
product is switched off, the reason should read `unavailable`.

## Acceptance criteria

- [ ] Adding an inactive product to the cart is refused with reason `unavailable`
- [ ] The cart stays unchanged when the line is refused
- [ ] The other refusal reasons stay as they are
