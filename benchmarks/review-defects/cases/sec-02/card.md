# Download an order attachment

## Description

Customers can attach a file to an order (a logo for an engraving, for example). Staff need to open those files from the order screen. Attachments are stored per order in the attachments folder of the shop storage.

## Acceptance criteria

- [ ] readAttachment(fs, base, orderId, fileName) returns the attachment of that order
- [ ] A missing attachment is reported as not found
