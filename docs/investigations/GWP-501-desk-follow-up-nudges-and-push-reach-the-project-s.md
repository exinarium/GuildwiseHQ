# GWP-501: Desk follow-up nudges and push reach the project's person owners when the card owner is an API key operator

## Question

A Desk question on a card that an API key created reaches nobody. Who should get the follow-up nudge and the decision
push for such an item, and how do the follow-up sweep and the push notifier share one rule so they cannot drift apart?

## Findings

### 1. Two copies of the same recipient rule

- `apps/server/src/commands/follow-up.ts`, `recipientsOf(db, r)` (about line 158). Order: addressee, card owner,
  active project owners, active org Owner/Admins. Used twice per item by `followUpSweep`: once for the snooze check
  (`everyone`) and once for the nudge (`recipients`, which is also stored in the `DeskItemNudged` payload).
- `apps/server/src/push/notifier.ts`, `onDeskItem` (about line 235), the "decision for me" branch at the end. The
  same order is written out inline, with `orgManagers(ctx, orgId)` as the last fallback.

Neither looks at `users.kind`.

### 2. A key-created card is owned by the operator

`POST /api/v1/cards` runs as the key's operator user (`commands/org-key-actions.ts` `operatorOf`), so
`cards.owner_user_id` is the operator (`public-api-cards.test.ts` checks `card.createdBy === operator`). The operator
is `users.kind = 'operator'` (`auth/operator.ts`). Both call sites therefore stop at step 2 and pick the operator.

- Push: `push/sender.ts` `sendToUser` refuses operators, and an operator has no push subscription anyway, so nothing is
  sent. Nobody else is tried.
- Follow-up: the `DeskItemNudged` event records `recipients: [operatorId]`, then `notifyUsers` sends nothing.

There is no mail path for Desk nudges: `followUpSweep` only appends `DeskItemNudged` (projected in
`projections/agent-ux.ts`: the "reminded" mark on the item) and calls `notifyUsers` (push). "Nudge mail" in the card
means this nudge; no mail code needs to change.

### 3. The operator can also be a project owner (important trap)

`projections/api-keys.ts` (`OrgApiKeyCreated`) inserts the operator into `project_members` with
`role = 'owner'` when the key has `cardAccess: 'all'` (`'manager'` otherwise), status `active`. So the existing
project-owner fallback SQL (`role='owner' AND status='active'`) **returns the operator** for such keys. Skipping only the
card owner is not enough: the project-owner query must exclude operators too, otherwise the operator still appears in
the `DeskItemNudged.recipients` list (acceptance criterion 4).

In `org_members` the operator is always `role = 'member'`, so the org Owner/Admin fallback never returns it today. The
exclusion is still added there for defence (it costs nothing).

### 4. Existing exclusion pattern

The codebase already filters operators out of owner lookups with
`AND user_id NOT IN (SELECT id FROM users WHERE kind='operator')` (`hygiene.ts` `PROJECT_OWNER_SQL`,
`schedule-actions.ts`, `spec-card.ts`, `qa-flow.ts`, `size-exception.ts`, `pr-size-check.ts`, `pr-only.ts`). Reuse
that shape.

### 5. Tests today

- `apps/server/test/follow-up.test.ts` drives `followUpSweep` with `createWorld` and a mocked `web-push`; items are
  raised with project-less scope and no card, so only the org-manager fallback is covered.
- `apps/server/test/push.test.ts` `describe('routing')` covers addressee and org-level routing through
  `store.append` + `services.push.flush()`. Nothing covers card owner or project owner routing, and nothing reaches
  `recipientsOf` with a card.

## Options

| | Option | For | Against |
|---|---|---|---|
| A | Filter the final list: after the old rule, drop operators with one `SELECT id FROM users WHERE id = ANY($1) AND kind <> 'operator'` | Smallest change | An extra query on every item; an operator card owner still blocks the fallback (result empty, nobody notified): does not fix the bug |
| B | Shared helper; the operator checks for addressee and card owner come from the item row the caller already loads (two scalar sub-selects on `users` by primary key), and the owner/admin fallback SQL excludes operators | No extra round trip for the common path; one rule; fixes the bug | Both callers must select the two extra columns (one shared SQL fragment makes that one line) |
| C | Shared helper that loads everything itself in one query (addressee kind, card owner kind, owners) | Callers pass only ids | Changes the cost profile for the common case (today addressee/owner cost no query) |

## Recommendation: option B

### New module `apps/server/src/queries/desk-recipients.ts`

`queries/` is where `desk.ts` and `desk-attention.ts` (`DESK_WAITING_SQL`, also a shared SQL fragment) live, and both
call sites already import from `queries/`. Suggested shape (sketch, the builder owns the final code):

```ts
import type { FastifyBaseLogger } from 'fastify';
import { one, type Queryable, rows } from '../db/sql.ts';

/**
 * The kinds of the two people an item may name, for `deskRecipients`. Needs the aliases `d` (desk_items) and `c`
 * (cards, LEFT JOINed): add it to the SELECT list of the item row.
 */
export const DESK_RECIPIENT_COLUMNS = `(SELECT u.kind FROM users u WHERE u.id = d.addressee_user_id) AS addressee_kind,
  (SELECT u.kind FROM users u WHERE u.id = c.owner_user_id) AS card_owner_kind`;

const NOT_OPERATOR = `user_id NOT IN (SELECT id FROM users WHERE kind='operator')`;

export interface DeskRecipientRow {
  id: string;
  org_id: string;
  project_id: string | null;
  addressee_user_id: string | null;
  card_owner: string | null;
  /** From DESK_RECIPIENT_COLUMNS; undefined when the caller did not select it (then it is looked up). */
  addressee_kind?: string | null;
  card_owner_kind?: string | null;
}

/**
 * Who is told about a Desk item (follow-up nudge and decision push): the person it is addressed to, else the card's
 * owner, else the project's active owners, else the organization's Owner and Admins. An API key's operator user is never
 * a recipient: an operator addressee or card owner is skipped as if absent, and operators are left out of the owner lists.
 * Empty when nobody is left (logged).
 */
export async function deskRecipients(
  db: Queryable,
  r: DeskRecipientRow,
  log?: Pick<FastifyBaseLogger, 'warn'>,
): Promise<string[]> {
  if (r.addressee_user_id && (await isPerson(db, r.addressee_user_id, r.addressee_kind)))
    return [r.addressee_user_id];
  if (r.card_owner && (await isPerson(db, r.card_owner, r.card_owner_kind))) return [r.card_owner];
  if (r.project_id) {
    const owners = await rows<{ user_id: string }>(
      db,
      `SELECT user_id FROM project_members WHERE project_id=$1 AND status='active' AND role='owner' AND ${NOT_OPERATOR}`,
      [r.project_id],
    );
    if (owners.length) return owners.map((o) => o.user_id);
  }
  const managers = await orgManagerIds(db, r.org_id);
  if (!managers.length) log?.warn({ deskItemId: r.id, orgId: r.org_id }, 'desk item has no person to notify');
  return managers;
}

/** Active org Owner and Admins, never an operator. */
export async function orgManagerIds(db: Queryable, orgId: string): Promise<string[]> { ... same SQL + NOT_OPERATOR ... }

/** kind from the row when selected; one lookup only when the caller did not select it. */
async function isPerson(db: Queryable, userId: string, kind: string | null | undefined): Promise<boolean> {
  if (kind !== undefined) return kind !== 'operator';
  const u = await one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id=$1', [userId]);
  return u?.kind !== 'operator';
}
```

Notes on the decisions:

- **Operator addressee is skipped too** (falls through to card owner / project owners). Requirement 3 says never send
  to an operator, even when it is the only candidate; falling through is what makes the item still reach a person.
  Today no path addresses a Desk item to an operator, so this is defence only.
- **Fail closed if a caller forgets the columns**: `isPerson` looks the kind up instead of assuming "person". The two
  call sites in this card select the columns, so they never pay that query.
- **Nobody left**: the helper returns `[]` and logs a warning; callers send nothing. In the sweep the
  `DeskItemNudged` event is still appended with `recipients: []` (same as today when an org has no managers), so the
  item shows "reminded" and the sweep does not retry and log every tick.
- `NOT IN (SELECT id FROM users WHERE kind='operator')` is the established shape (finding 4). There is a
  `users.kind` column on every row; no schema change.

### `apps/server/src/commands/follow-up.ts`

- Delete `recipientsOf`; import `deskRecipients`, `DESK_RECIPIENT_COLUMNS` from `../queries/desk-recipients.ts`.
- In the per-item SELECT inside `followUpSweep` add `, ${DESK_RECIPIENT_COLUMNS}` to the column list (aliases `d`
  and `c` already match).
- Replace both `recipientsOf(tx, r)` calls with `deskRecipients(tx, r, ctx.log)`. Pass the logger only on the nudge
  call (the snooze-check call would log the same item twice); or pass it on both, either is acceptable.
- Cost: two primary-key sub-selects inside the query that already runs per item; no extra round trip. The owner
  queries keep their count (one for project owners, one more only when there are none).

### `apps/server/src/push/notifier.ts`

- Add `, ${DESK_RECIPIENT_COLUMNS}` to `DECISION_SQL` (aliases `d` and `c` match; `releaseHeldPushes` also uses it,
  harmless).
- In `onDeskItem` replace the inline block

  ```ts
  let who: string[] = [];
  if (d.addressee_user_id) who = [d.addressee_user_id];
  else if (d.card_owner) ...
  if (who.length === 0) who = await orgManagers(ctx, d.org_id);
  ```

  with `const who = await deskRecipients(ctx.pool, d, ctx.log); if (who.length === 0) return;`.
- `orgManagers` (used for platform bugs, deploy approvals, runner alerts, budget, pause) may delegate to
  `orgManagerIds(ctx.pool, orgId)`; optional, behaviour for persons is identical because operators are never org
  Owner/Admin.
- Leave the `sendToUser` operator guard in `push/sender.ts` as it is (second line of defence).

### Data model / API

No schema change, no event change, no API change. `DeskItemNudged.recipients` simply never contains an operator id.

## Tests

Server tests (they use the test database, like the rest of `apps/server/test`; no other services).

`apps/server/test/follow-up.test.ts` (new `describe('recipients')` or cases in the existing describe):

1. **Key-created card nudges the person owner** (AC 1, AC 4). Mint a key with `cardAccess: 'all'` (so the operator is
   also a project owner: covers finding 3) and scopes `['cards:write']` via `POST /api/org/api-keys` (see
   `test/helpers/org-keys.ts` `mintOrgKey`; add `cardAccess` to its body or call the route directly). Create a card
   with `POST /api/v1/cards` (Bearer secret + `idempotency-key`). Raise a `QuestionRaised` with
   `projectId: w.projectId, cardId: <card id>` and a project scope. Age it 3 days + 1 s, sweep. Assert
   `desk_follow_ups`/`DeskItemNudged` payload `recipients` equals `[w.owner.id]` and does not contain the operator
   id (read it from `org_api_keys.operator_user_id`); one push went to the owner's subscription.
2. **Person-owned card is unchanged** (AC 3). A card owned by a second person (`addMember` + a card created by them,
   or `UPDATE cards SET owner_user_id=` in the test); nudge `recipients` is exactly `[thatPerson]`, the project owner
   is not added.
3. **No person to notify** (requirement 3, edge). Make the operator the only candidate, e.g. an org-scoped item whose
   org has no active person owner/admin (set the owner's `org_members.status`/`project_members.status` away from
   `active` inside the test, or raise in a fresh project where the only project owner is the operator and set the org
   owner membership inactive). Assert `recipients` is `[]`, no `send` call, and the operator never appears.

`apps/server/test/push.test.ts` `describe('routing')` (or a new small file using `createWorld` if the bare
`createTestApp` there makes creating a project and key awkward):

4. **Push for the same Desk item goes to the person owner** (AC 2, AC 4). Same key-created card; raise a blocking
   `QuestionRaised` routed to the manager on that card; subscribe the owner; after `services.push.flush()` exactly one
   `sendNotification` call to the owner's endpoint. Spy or assert that no `push_deliveries` row exists for the
   operator (`notifyUsers` claims a delivery row before `sendToUser`, so a row for the operator would prove it was a
   recipient).
5. **Person-owned card push regression** (AC 3): the card owner gets it, the project owner does not.

AC 5 (one shared helper) is met by construction: both files import `deskRecipients` and `recipientsOf` and the inline
block are deleted. A unit test that calls `deskRecipients` directly with rows (operator addressee, operator card
owner, operator among project owners) is a cheap extra.

## Acceptance criteria mapping

| Criterion | Design | Test |
|---|---|---|
| Key-created card: nudge goes to the project's person owner(s) | `deskRecipients` skips the operator card owner; project-owner SQL excludes operators | follow-up test 1 |
| Push for the same Desk item goes to person owner(s) | `onDeskItem` uses `deskRecipients` | push test 4 |
| Person-owned card notifies that person only | card-owner step unchanged for `kind <> 'operator'` | follow-up test 2, push test 5 |
| Operators never in nudge or push recipient lists | every step of the helper excludes operators; fail-closed lookup | tests 1, 3, 4 |
| One shared helper | `queries/desk-recipients.ts` imported by both | code review (both old copies removed) |

## Risks

- `cardAccess: 'all'` keys making the operator a project owner (finding 3) is the easy one to miss; test 1 must use
  such a key.
- `DECISION_SQL` and the sweep query must keep the `d`/`c` aliases for the shared column fragment.
- Behaviour change for an item whose only person-ish candidate was an operator: it now falls back to person owners
  (intended). Person-owned items: no change in order or result.
- Size: small (one new module of about 60 lines, two call sites, tests).
