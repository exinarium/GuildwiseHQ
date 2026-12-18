# Lock an account after 5 failed sign-ins

## Description

To slow down password guessing, an account is locked for 15 minutes after the fifth failed sign-in in a row. A successful sign-in already resets the counter.

## Acceptance criteria

- [ ] recordFailedSignIn counts the failure
- [ ] The fifth failure in a row locks the account for 15 minutes; four failures do not
- [ ] Tests cover the new behaviour
