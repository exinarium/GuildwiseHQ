# Invitation-mail helper counts every mail (race in workstation-serving.test.ts)

## Question

Core CI run 52669762644 (commit ae26091fa) failed in `apps/server/test/workstation-serving.test.ts`, in the test
'a new organization of your own is served by all your workstations unless you untick them'. The second
`accept-existing` call returned 404 'invitation is invalid or expired'. Why does this happen, and what is the smallest
test-only fix that makes the invitation helpers count the right mails?

## Findings

### The helper (`apps/server/test/helpers/mailpit.ts`)

```ts
export async function latestInviteToken(email: string, origin: string, count = 1): Promise<string> {
  ...
  for (;;) {
    const msgs = await waitForMessages(email, count);          // counts EVERY mail to the address
    const newest = [...msgs]
      .filter((m) => m.Subject !== NEW_WORKSTATION_SUBJECT)    // filters notices only when picking
      .sort((a, b) => b.Created.localeCompare(a.Created))[0];
    ...
  }
}
```

- The wait (`waitForMessages(email, count)`) counts every mail, including the notice 'A new computer was added to your
  account' (`NEW_WORKSTATION_SUBJECT`, sent by `newWorkstationMail` in `apps/server/src/mail/security-notices.ts` on
  every pairing).
- The pick filters those notices out. So count and pick measure different things.

### The failing test (workstation-serving.test.ts, about line 174-217)

1. Pairs two computers: two notices.
2. Super admin invitation 1, `latestInviteToken(email, ORIGIN)`, accept. Mailbox: 2 notices + 1 invitation.
3. Super admin invitation 2, then `latestInviteToken(email, ORIGIN, 2)`.
   The mailbox already holds 3 mails, so the wait for 2 ends at once. If invitation 2 has not been delivered yet, the
   newest non-notice mail is invitation 1, whose token was already used. The accept returns 404.

The cause is in the test helper. The product is not at fault.

### Every caller that passes a count, or computes 'before'

| Caller | What it does now | Paired computers? | Change |
| --- | --- | --- | --- |
| `workstation-serving.test.ts` `inviteMember` (about line 61-66) | `before = (await messagesTo(email)).length`, then `latestInviteToken(email, ORIGIN, before + 1)` | yes (`joiner` pairs `boxes` computers before inviting) | **yes**: `before` must count invitation mails only, or with the fixed helper it would wait for an invitation that never comes (2 notices + 1 → waits for 3 invitations) |
| `workstation-serving.test.ts` line about 207 (`latestInviteToken(email, ORIGIN, 2)`) | the failing call | yes (2) | **no edit needed**: fixed by the helper change (now waits for 2 invitation mails) |
| `local-step-serving.test.ts` `joinA` (about line 89-107) | `before = (await messagesTo(u.email)).length`, then `latestInviteToken(u.email, ORIGIN, before + 1)` | yes (`freshComputer` pairs one) | **yes**: same reason as `inviteMember` |
| `invitations.test.ts` line about 157-158 (`waitForMessages(email, 2)`, then `latestInviteToken(email, ORIGIN, 2)`) | resend test: invitation + resent invitation | no (`startOrg` for a fresh address, no `userSession`, no pairing) | **no**: both mails are invitations, so both counts are 2. The `waitForMessages(email, 2)` on line 157 still counts all mails and stays correct here (no notices). The owner's expectation is confirmed. |

Callers with the default `count = 1` (no edit, checked): `blocklist.test.ts` 185/186, `member-reset-multi-org.test.ts` 48,
`invitations.test.ts` 33/103/120/136/152/181/257/285/359, `org-members.test.ts` 395/431,
`two-factor-enforcement.test.ts` 143, `org-inboxes.test.ts` 39, `platform-notify.test.ts` 35, `org-mode.test.ts` 313,
`involvement-storage.test.ts` 131, `workstation-serving.test.ts` 186/509. With the fix each one waits until at least
one invitation-type mail exists. Before the fix, a notice could end the wait, but the pick then found no link and polled
again. So the fixed helper returns in every case where the old one returned a valid link. The only change is that it no
longer returns early with a stale link.

The other importers of `helpers/mailpit.ts` (session-audit, forms-offline-desk, forms-offline-flow, invite-super-admin,
log-secrets, login-lockout, password-reset, password-reset-2fa, share-super-admin, two-factor-reset-recheck) use only
`messagesTo` / `waitForMessages` / `messageText` / `replyToOf`. Those functions are not changed, so these files are
not affected.

### Second, smaller defect in the same pick: `localeCompare` on `Created`

Mailpit (CI pins `axllent/mailpit:v1.31.3`) returns `Created` as a Go RFC3339Nano timestamp. That format drops trailing
zeros in the fraction, so the strings have different lengths, for example `...:01.5Z` (= .500) and `...:01.51Z`.
`localeCompare` uses locale collation, where digits sort before letters, so `".5Z" > ".51Z"` and the older mail sorts as
newer. Comparing `Date.parse(...)` values fixes this. JS `sort` is stable, so equal times keep Mailpit's own order
(newest first). This is the same "pick the newest invitation" requirement as AC1 and AC4, and the fix is one line, so
fold it in.

## Options

**A. Count invitations in the wait (recommended).** Add one private predicate (`isInvitationMail`: subject is not
`NEW_WORKSTATION_SUBJECT`) and one exported reader (`invitationMailsTo(email)`). `latestInviteToken` polls that list
directly: it waits until `count` invitation mails exist, then reads the newest one. A new exported
`invitationCount(email)` returns the length of the same list. The wait, the pick and the callers' 'before' all go
through the same filter, so they always measure the same thing.

**B. Keep `waitForMessages` and add a `filter` parameter to it.** This changes a function that 13 files use, and it
keeps the double loop (the old helper could take up to 60 s: 30 s in `waitForMessages`, then 30 s more in its own loop).
Rejected.

**C. Wait for the invitation row in the database, or compare the token with the stored hash.** This needs DB access in
a mail helper and changes the helper's contract. Rejected as out of scope.

**D. Sleep or retry the accept on 404.** Forbidden by the card, and it hides the cause. Rejected.

## Recommendation / design (option A)

### `apps/server/test/helpers/mailpit.ts`

Keep `messagesTo`, `waitForMessages`, `messageText`, `NEW_WORKSTATION_SUBJECT` and `replyToOf` as they are. Replace
`latestInviteToken` and add the helpers. Sketch (the builder writes the real code):

```ts
/** Every mail to `email` except new-workstation notices: the mails an invitation link can be in. */
const isInvitationMail = (m: MailpitMessage) => m.Subject !== NEW_WORKSTATION_SUBJECT;

export async function invitationMailsTo(email: string): Promise<MailpitMessage[]> {
  return (await messagesTo(email)).filter(isInvitationMail);
}

/** How many invitation mails `email` has received (new-workstation notices not counted); `before` for `latestInviteToken`. */
export async function invitationCount(email: string): Promise<number> {
  return (await invitationMailsTo(email)).length;
}

/** The invitation token from the newest invitation mail to `email`, once at least `count` invitation mails arrived. */
export async function latestInviteToken(email: string, origin: string, count = 1): Promise<string> {
  const link = new RegExp(`${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/invite/([A-Za-z0-9_-]+)`);
  const start = Date.now();
  let text = '';
  for (;;) {
    // every pairing mails the account too (release-readiness O3): that notice is never the invitation, and it may
    // arrive before or after it, so it counts neither toward `count` nor as the newest mail
    const msgs = await invitationMailsTo(email);
    if (msgs.length >= count) {
      const newest = [...msgs].sort((a, b) => Date.parse(b.Created) - Date.parse(a.Created))[0]!;
      text = await messageText(newest.ID);
      const m = link.exec(text);
      if (m) return m[1] as string;
    }
    if (Date.now() - start > 30_000)
      throw new Error(`no invite link in ${count} invitation mail(s) to ${email}: ${text}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
```

Notes:
- Signature `latestInviteToken(email, origin, count = 1)` is unchanged.
- The overall limit stays 30 s with a 100 ms poll, the same values the helper already uses. No new sleeps or longer
  timeouts.
- Keep the release-readiness O3 comment: it explains why notices are skipped.
- Naming follows the file (`messagesTo`, `waitForMessages`). `invitationCount` is the name the callers use.
  `invitationMailsTo` may stay unexported if the builder prefers. Only `invitationCount` is required by AC2.
- The `!` on `[0]` is safe because `msgs.length >= count >= 1`. Biome's `noNonNullAssertion` is off in this
  repository, and the test files already use `!` widely.

### `apps/server/test/workstation-serving.test.ts`

`inviteMember`: `const before = await invitationCount(email);` (the rest unchanged). Update the import line:
`import { invitationCount, latestInviteToken } from './helpers/mailpit.ts';`. `messagesTo` then has no other use in
this file, so drop it from the import, or biome will flag it. The line about 207 needs no edit.

### `apps/server/test/local-step-serving.test.ts`

`joinA`: `const before = await invitationCount(u.email);`. Change the import the same way (`messagesTo` is used only on
that line).

### New test: `apps/server/test/mailpit-helper.test.ts`

This is a pure unit test with no Mailpit and no app. It stubs `fetch` with an in-memory mailbox, following the pattern of
`blog-social-client.test.ts`: `vi.stubGlobal('fetch', ...)` with `afterEach(() => vi.unstubAllGlobals())`.
`vi.stubGlobal` matches `PATCHES_SHARED_STATE` in `test/file-groups.ts`, so the file runs in an isolated worker
automatically. No registration is needed.

The stub serves:
- `GET {API}/search?query=to:<addr>` → `{ messages: mailbox }` (each with `ID`, `Subject`, `To: [{ Address }]`,
  `Created`). Count the search calls and resolve a promise on the Nth call (a "poll seen" signal).
- `GET {API}/message/<ID>` → `{ Text }` for that ID. Invitation texts contain `${ORIGIN}/invite/<token>`. Use
  `ORIGIN` from `helpers/app.ts`, or a literal `http://aom.test`; importing `helpers/app.ts` may load the app, so a
  local constant is lighter.

Match on `url.includes('/search?')` / `url.includes('/message/')` so the test does not depend on `MAILPIT_API`.

Cases:
1. **Waits for the second invitation and returns its token (AC4).** The mailbox starts with invitation 1 (token
   `tok-1`, oldest `Created`) and two `NEW_WORKSTATION_SUBJECT` notices that are newer than it.
   `const p = latestInviteToken(addr, ORIGIN, 2)`. Then
   `await Promise.race([p.then(() => 'returned'), thirdSearch.then(() => 'waiting')])` must be `'waiting'`. Because the
   race uses the stub's own call count, this does not depend on timing. The old helper settles on its first poll with
   `tok-1`, so it fails this check at once instead of hanging. Then push invitation 2 (`tok-2`, newest `Created`) and
   expect `await p` to be `'tok-2'`. Also assert that `/message/` was never requested for a notice ID.
2. **`invitationCount` ignores notices.** Same mailbox: `1` before invitation 2, `2` after, and the two notices are
   never counted.
3. **Newest by time, not by string (hardening).** Two invitations with `Created` `2026-12-30T10:00:01.5Z` (older) and
   `2026-12-30T10:00:01.51Z` (newer). `latestInviteToken(addr, ORIGIN, 2)` returns the newer token. This case fails with
   `localeCompare`.
4. Optional: the default `count = 1` with only notices present keeps waiting (same race pattern), then returns once one
   invitation arrives.

Each case uses a unique address. The 100 ms poll means about 0.3 s per case, well under the test timeout.

## Acceptance criteria → design

| AC | Where |
| --- | --- |
| latestInviteToken ignores notices when counting and when picking | `invitationMailsTo` is the only source for both in `latestInviteToken` |
| New exported count helper, used by `inviteMember` and local-step `before` | `invitationCount`. Edits in `workstation-serving.test.ts` `inviteMember` and `local-step-serving.test.ts` `joinA` |
| Every count caller checked, PR lists them | Caller table above. The builder copies it into the PR description (changed: `inviteMember`, `joinA`; fixed by helper, no edit: workstation-serving about 207; unchanged and confirmed: `invitations.test.ts` 157-158) |
| Helper test: 2 notices + 1 invitation, count 2, keeps waiting, then returns the second token | `mailpit-helper.test.ts` case 1 (+ case 2 for the counter) |
| workstation-serving, local-step-serving, invitations pass | Run them (they need Postgres and Mailpit, as in CI). Run workstation-serving several times |
| Lint and type checks for apps/server | `pnpm lint` (biome + plain words; `apps/server/test` is outside the plain-words scope) and `pnpm --filter @aom/server typecheck`; `test/` is in the server tsconfig |
| Only files under apps/server/test/ | Three edits + one new file, all in `apps/server/test/` (this report is on the card branch under `docs/`, written in design) |

## Risks

- **'Invitation mail' means 'not a new-computer notice'** (as the card asks). Any other mail to the address, such as a
  sign-in notice or a password reset, still counts. None of the count callers' addresses gets such a mail between
  'before' and the invitation, so the counts stay right. If that changes later, narrow `isInvitationMail` (for example
  to the invitation subjects in `apps/server/src/mail/templates.ts`). Do not do that now: the card fixes the filter.
- **`messagesTo` and `waitForMessages` stay as they are.** Several tests assert exact totals with them (for example
  `forms-offline-desk` `toHaveLength(4)`). Changing them would break those tests.
- **Mailpit search pagination.** Mailpit returns at most 50 messages per search by default. A test address never gets
  close to that. No change.
- The helper test must not import `helpers/app.ts` or the app. Keep it pure so that it is fast and deterministic.
