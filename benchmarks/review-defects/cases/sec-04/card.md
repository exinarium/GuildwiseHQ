# Log failed payment calls for support

## Description

When the payment provider refuses a charge, support has nothing to go on. Log the failed call, with what we sent and what the provider answered, so support can see why a charge failed.

## Acceptance criteria

- [ ] A refused charge writes one warning with the order id, the status, the request and the response
- [ ] Successful charges log nothing new
