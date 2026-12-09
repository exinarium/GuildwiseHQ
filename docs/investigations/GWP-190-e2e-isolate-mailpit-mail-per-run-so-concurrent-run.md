# GWP-190: isolate Mailpit mail per E2E run

Backlog item eae1b287-82de-437b-89ef-7f463b7052b6 (sibling card GWP-191 covers ade14177-daf5-4b90-b11d-b73bd040d344).

## Question

Concurrent E2E runs share one Mailpit and fixed addresses (`member@e2e.test`, ...). GWP-166 filters reads by the run's
server origin, but `deleteMailFor()` in `e2e/support/mail.ts` deletes every message to an address, including another
run's unread mail. How should each run's mail be told apart so deletes and reads touch only the run's own messages, in
a way that also works in a tester shift (one shared Mailpit from `test-services.env`, no containers)?

## Findings

### Current code

- `e2e/support/mail.ts`
  - `deleteMailFor(to)` calls `DELETE /api/v1/search?query=to:<to>`. Mailpit's `to:` filter is
    `ToJSON LIKE '%<term>%'` (substring, from `internal/storage/search.go`). It deletes every message to that address
    from every run, and also every message to any address that contains it (`to:other@e2e.test` also matches
    `retother@e2e.test`).
  - `waitForMail` / `waitForMailMatching` search `to:<to>` and skip mail that `isOtherRunsMail(text)` flags.
  - `isOtherRunsMail` has a prefix bug: `text.includes(BASE_URL)` is true for `http://localhost:4321` inside
    `http://localhost:43210/...`, so another run's mail is taken as ours when one port is a prefix of the other.
- `e2e/support/env.ts`: the persona constants are fixed addresses. `PORT` shows the pattern to copy: the first process
  that loads env.ts (the Playwright main process, via `playwright.config.ts` / `video/playwright.video.config.ts`) picks
  a value and puts it in `process.env.AOM_E2E_RUN_PORT`. Workers and child processes inherit it.
- Mail that specs read or delete (complete list, from a grep of `waitForMail|deleteMailFor|MAILPIT_API`):

  | Where | Address | Source of the address |
  |---|---|---|
  | auth.spec | `MEMBER` | env.ts |
  | org-members.spec | `ORGMEM` | env.ts |
  | platform.spec | `NEWORG`, `BIZORG` | env.ts |
  | ranking.spec | `RANKMEM` | env.ts |
  | schedules.spec | `SCHEDULER` | env.ts |
  | desk.spec:330-334 | `MEMBER` (reads Mailpit directly with `fetch`) | env.ts |
  | devops-cancel.spec:32 | `cancelmem@e2e.test` | spec-local constant |
  | workstation-retire.spec:17,19 | `retmem@e2e.test`, `retother@e2e.test` | spec-local constants |
  | storage-direct.spec:833 | `direct-offline-<ms>@client.example` | spec-local |
  | combined/specs/e-live | `person(slug).email` = `<slug>@e2e.test` | `e2e/combined/support/flow.ts` |
  | guide-screenshots.spec, guide-global-setup | `*@demo.local`, `support@example.com` | `support/guide.ts`, literals |
  | video/governance, organization, overview | `*@demo.local` | literals |
  | global-setup.ts:132-157 | 22 fixed addresses, most never read | literals + env.ts |

  `e2e/combined/global-setup.ts` does not call the mail helpers; it calls `global-setup.ts`.
- Guide screenshots and help videos show the demo addresses on screen (people lists, invitation lists, a typed
  `chris.taylor@demo.local`). A tag in those addresses would change published images and videos.
- Seeded accounts: `seed.ts` / `defaultAccounts()` seed only `ADMIN` and `SUPER`, and the docs name them
  (`admin@e2e.test`, `platform@e2e.test`; `pnpm -C e2e seed` against a hosted database). Nobody reads their mail.
  `SCHEDULER`, `RETMEM`, `person()` etc. are created per run through `inviteAndAccept` (the `admin-create` CLI) or by
  invitation, in the run's own database. A pinned `AOM_E2E_DB` is dropped and created at every setup, so tagged
  accounts do not pile up there.
- Server acceptance of plus addresses: invitations use `z.email()` (zod 4), which accepts `member+r1a2b3c4@e2e.test`
  and `direct-offline-1+r1a2b3c4@client.example` (checked against the installed zod). Schedules use
  `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`. The browser's `type="email"` accepts `+`. The server lower-cases addresses
  (`normalizeEmail`), so the tag must be lower case.
- Mailpit facts that matter:
  - `to:` is a substring `LIKE` match (see above). `to:member@e2e.test` does not match `member+tag@e2e.test`
    (`@` follows `member` only in the untagged form), so an old-style delete from an unmodified branch cannot hit
    tagged mail.
  - `DELETE /api/v1/messages` with an empty body or empty `IDs` **deletes all messages** (`server/apiv1/messages.go`).
  - Mailpit auto-tags plus addresses (`name+tag@` gets tag `tag`) and honours an `X-Tags` header, both on by default
    but switchable off (`--tags-disable`). The design does not depend on tagging.
  - `encodeURIComponent` turns `+` into `%2B`. A hand-built query string with a raw `+` would become a space.
- `apps/server/test/helpers/mailpit.ts` (out of scope) only reads (`messagesTo`, `waitForMessages`, `messageText`,
  `latestInviteToken`); it has no delete, so it does not share the delete problem. Nothing to report beyond that.

## Options

| Option | Tester shift | Production code | Guide/video images | Verdict |
|---|---|---|---|---|
| A. Mailpit per run | no: one shared Mailpit, no containers | none | unchanged | rejected (requirement 1 forbids it there) |
| B. Plus tag per run (`member+<tag>@e2e.test`) | yes | none | would show `+tag` if applied to demo addresses | **chosen for every `@e2e.test` and spec-made address** |
| C. `X-Tags` header from a test-only server setting | yes | a gated header in `apps/server/src/mail/*` | unchanged | rejected: touches the production sender, AC3 still sees fixed addresses in specs |
| D. Origin scope only (mail must link to the run's `BASE_URL`) | yes | none | unchanged | **used only for display addresses** (demo.local etc.); alone it cannot place mail without a link |

## Recommendation

Use **B for every address the suite makes up** and **D for display addresses** that appear in guide screenshots and
videos. One rule in `mail.ts` decides the mode from the address, so specs need no flag:

- The address carries the run tag (`<local>+<tag>@<domain>`): **address scope**. Only messages whose `To` contains
  exactly that address are this run's. Reads also keep the GWP-166 check (`isOtherRunsMail`) as a second guard.
- The address ends in `@e2e.test` without the run tag: **refused** with a clear error
  (`member@e2e.test is shared between runs: use runEmail('member')`). This enforces AC3 at run time.
- Any other address (`@demo.local`, `@example.com`): **origin scope**. A message is this run's only when its text links
  to this run's `BASE_URL` with a port boundary. Messages without such a link are never returned and never deleted.

The tag is random per run (fresh each run, so a run has no stale mail at all), so no delete of another run's mail is
possible: a delete names exact message IDs, all of which carry our tag or our origin.

## Design

### `e2e/support/env.ts` (builder)

```ts
import { randomBytes } from 'node:crypto';
// Mail tag: AOM_E2E_MAIL_TAG wins (pin it to reuse a run's accounts); else picked once by the first process that loads
// this file (the Playwright main process) and handed to workers and children in AOM_E2E_RUN_MAIL_TAG (internal).
if (!process.env.AOM_E2E_MAIL_TAG && !process.env.AOM_E2E_RUN_MAIL_TAG)
  process.env.AOM_E2E_RUN_MAIL_TAG = `r${randomBytes(4).toString('hex')}`;
export const MAIL_TAG = (process.env.AOM_E2E_MAIL_TAG || process.env.AOM_E2E_RUN_MAIL_TAG || '').toLowerCase();
if (!/^[a-z0-9]{1,24}$/.test(MAIL_TAG)) throw new Error(`AOM_E2E_MAIL_TAG must be 1-24 of [a-z0-9] (got "${MAIL_TAG}")`);

/** This run's own address for `local`: `local+<tag>@domain`. Mail to it can only be this run's. */
export const runEmail = (local: string, domain = 'e2e.test'): string => `${local}+${MAIL_TAG}@${domain}`;
```

- Change the six mail personas to `runEmail(...)`: `MEMBER` (`member`), `ORGMEM`, `NEWORG`, `BIZORG`, `RANKMEM`,
  `SCHEDULER`. Leave `ADMIN`, `SUPER` and every persona whose mail nobody reads unchanged (seeded/hosted accounts and
  docs stay as they are; requirement 5). Specs that use these constants (auth, org-members, platform, ranking,
  schedules, and the many `apiAs(MEMBER...)` logins) need no change.
- Do not derive the tag from `AOM_TEST_RUN_ID`: a shift can run the suite more than once with the same id, and a fresh
  tag means no stale mail. The tag is printed on the stack line instead (below).

### `e2e/support/mail.ts` (builder)

Restructure around a small factory so a unit test can run two "runs" against one fake Mailpit:

```ts
export interface MailRun { api: string; tag: string; baseUrl: string; port: number; fetch?: typeof fetch }

export function mailbox(run: MailRun) {
  const f = run.fetch ?? fetch;
  const ownsOrigin = (text: string) => new RegExp(`${escapeRe(run.baseUrl)}(?![0-9])`).test(text);
  const isOtherRuns = (text: string) => { /* GWP-166 rule, with the same port-boundary fix */ };
  const scope = (to: string): 'address' | 'origin' => {
    const a = to.trim().toLowerCase();
    if (a.split('@')[0]!.endsWith(`+${run.tag}`)) return 'address';
    if (a.endsWith('@e2e.test')) throw new Error(`${to} is shared between runs: use runEmail('${a.split('@')[0]}')`);
    return 'origin';
  };
  /** This run's messages to `to`, newest first: exact To match, then the scope rule. */
  async function messages(to: string): Promise<{ id: string; subject: string; text: () => Promise<string> }[]> {
    // GET `${api}/api/v1/search?query=${encodeURIComponent(`to:${a}`)}&start=<n>&limit=200`, page until done;
    // keep m where m.To.some(t => t.Address.toLowerCase() === a)
    // address scope: keep all; origin scope: keep where ownsOrigin(text)
  }
  return {
    async waitForMail(to, timeoutMs = 15_000) { /* first of messages(to) whose text !isOtherRuns */ },
    async waitForMailMatching(to, subject, timeoutMs = 20_000) { /* same, subject filter first */ },
    /** This run's messages to `to` now (no waiting), for "nothing was mailed" checks. */
    async runMail(to) { /* [{ subject, text }] */ },
    async deleteMailFor(to) {
      const ids = (await messages(to)).map((m) => m.id);
      if (ids.length === 0) return; // an empty IDs list deletes ALL mail in Mailpit
      await f(`${api}/api/v1/messages`, { method: 'DELETE', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ IDs: ids }) });
    },
  };
}
const own = mailbox({ api: MAILPIT_API, tag: MAIL_TAG, baseUrl: BASE_URL, port: PORT });
export const { waitForMail, waitForMailMatching, runMail, deleteMailFor } = own;
export function isOtherRunsMail(text: string): boolean { /* keep the export, fixed port boundary */ }
```

Rules (put them in the file's doc comment):

- Never call `DELETE /api/v1/search` and never call `DELETE /api/v1/messages` without IDs.
- Deletes in origin scope fetch the text of each candidate; the lists are small (`limit=200`, a run sends tens).
- Keep the exported names and signatures, so specs that call them need no change.

### Global setups (builder)

- `e2e/global-setup.ts`: replace the 22-address list with the run's mail personas only:
  `[MEMBER, ORGMEM, NEWORG, BIZORG, RANKMEM, SCHEDULER].map((p) => deleteMailFor(p.email))`. With a fresh tag this
  finds nothing; it matters only when `AOM_E2E_MAIL_TAG` is pinned. Print the tag on the stack line:
  `e2e stack: database <db> (<source>), server <url>, mail tag <tag>`.
- `e2e/guide-global-setup.ts`: keep its `deleteMailFor` list; it now runs in origin scope and removes only mail that
  links to this run's `BASE_URL` (the guide's pinned port), which is exactly the stale mail of an earlier guide run on
  that port. Same stack-line addition.
- `e2e/combined/global-setup.ts`: no change (it calls `global-setup.ts`).
- `e2e/combined/support/flow.ts`: `person(slug).email` becomes `runEmail(slug)` (a harness helper, not a spec).
- `e2e/combined/support/guards.ts`: update the comment that says the combined run cannot run next to a normal run
  because of mail (the guard code itself stays).
- `e2e/support/summary.ts`: optional, add the tag to the `stack:` line if it reads it from the setup output.

### Specs (tester, recorded with `aom e2e-change`)

1. `e2e/tests/devops-cancel.spec.ts:32`: `MEM.email` = `runEmail('cancelmem')`.
2. `e2e/tests/workstation-retire.spec.ts:17,19`: `RETMEM.email` = `runEmail('retmem')`, `RETOTHER.email` =
   `runEmail('retother')`.
3. `e2e/tests/storage-direct.spec.ts:~833`: the address becomes
   ``runEmail(`direct-offline-${Date.now()}`, 'client.example')``.
4. `e2e/tests/desk.spec.ts:330-334`: replace the direct Mailpit `fetch` with
   `expect((await runMail(MEMBER.email)).filter((m) => /desk/i.test(m.subject))).toHaveLength(0)` and drop the
   `MAILPIT_API` import.

No change: auth, org-members, platform, ranking, schedules (constants from env.ts), e-live (flow.ts), guide-screenshots
and the three video specs (display addresses in origin scope; their mail is invitation mail with this run's link).
Until changes 1 and 2 are made, those two specs fail on the new "shared between runs" error, which is the intended
guard.

### Unit test (builder): `e2e/support/mail.test.ts`

Runs in `pnpm -C e2e test:unit` with no Mailpit: a fake Mailpit as an injected `fetch` that implements
`GET /api/v1/search` (substring `to:` like Mailpit, `start`/`limit`), `GET /api/v1/message/:id` and
`DELETE /api/v1/messages` **with the real empty-IDs = delete-all behaviour**. Two mailboxes, run A (`tag a1`, port 4321)
and run B (`tag b2`, port 43210), share it. Cases:

- mail to `member+a1@`, `member+b2@`, `member@e2e.test` and `xmember+a1@`: A's `deleteMailFor(member+a1)` removes only
  `member+a1` messages; every B message and the untagged one remain.
- A's `waitForMail` / `waitForMailMatching` / `runMail` never return a B message; B's never return an A message.
- origin scope: `sam@demo.local` mail linking to `:4321` and to `:43210`; A sees and deletes only the `:4321` one
  (port-prefix case), and a demo message with no link is neither returned nor deleted.
- `deleteMailFor` with no matching message sends no DELETE at all.
- `member@e2e.test` (untagged) throws the "shared between runs" error in every helper.
- `runEmail('member')` matches `^member\+[a-z0-9]+@e2e\.test$`.

Optional live mode: when `AOM_E2E_MAIL_LIVE=1`, run the first two cases against `MAILPIT_API` using Mailpit's
`POST /api/v1/send` to create the messages (skip with a message if it answers 404 on an old Mailpit). This is the
scripted check of test plan step 1 for the tester.

### `e2e/README.md` (builder): new section "Mail of a run" after "Database and port of a run"

Short, in the existing style: every run has a mail tag (`AOM_E2E_MAIL_TAG` pins it, else random per run, printed on
the stack line); `runEmail('<name>')` gives the run's address; the helpers in `support/mail.ts` act only on the run's
mail (address scope for tagged addresses, origin scope for display addresses such as `@demo.local`, which guide
screenshots and videos show and so carry no tag); an untagged `@e2e.test` address is refused; no helper deletes all
mail or all mail for a shared address, and specs never call the Mailpit API directly. Why: a tester shift shares one
Mailpit, so a Mailpit per run was rejected; a server header was rejected because it changes the production sender.
Also say the Mailpit API/SMTP come from `AOM_MAILPIT_API` / `AOM_E2E_SMTP_URL` (the shift's shared Mailpit from
`test-services.env`).

## Risks and traps

- **Empty `IDs` deletes everything.** The guard `if (ids.length === 0) return` is the most important line; the unit
  test's fake must reproduce Mailpit's behaviour so a regression fails the test.
- **`+` in URLs.** Always build queries with `encodeURIComponent`.
- **Case.** The server lower-cases addresses; Mailpit stores what the server sends. Compare lower-cased.
- **Display addresses depend on the link.** Origin scope finds only mail that links to `BASE_URL`. All current
  display-address mail is invitation mail with such a link. A future spec that needs link-less mail must use
  `runEmail`.
- **Guide/video pinned port.** Two guide runs on the same pinned port cannot run at once anyway (bind fails).
- **Browser E2E in shifts.** Per the ledger, browser specs do not run in tester shifts; the unit test (and the live
  mode where Mailpit is reachable) is the evidence there. The two-runs-at-once check (AC1) needs a machine with a
  browser.
- **Sibling GWP-191** also edits `env.ts` and `README.md`; same builder, sequential, no overlap in content.

## Acceptance criteria mapping

| AC | Design |
|---|---|
| 1. Two concurrent runs pass auth and org-members; no setup removes the other's mail | Random tag per run; `MEMBER`/`ORGMEM` tagged; setup deletes only the run's tagged addresses by exact ID |
| 2. Test: A's delete leaves B's mail; A's reads never return B's | `e2e/support/mail.test.ts` with two mailboxes on a fake Mailpit (plus optional live mode) |
| 3. No delete-all / shared-address delete; no spec with a fixed shared address for mail | Delete by explicit non-empty IDs only; `@e2e.test` without the tag throws; four spec changes; display addresses origin-scoped |
| 4. A single full run passes as before | Exported helper names unchanged; `ADMIN`/`SUPER`/seeding unchanged; server accepts plus addresses |
| 5. README section | "Mail of a run" section as above |

Size: about 150-200 changed lines (mail.ts rewrite, test, env.ts, setups, README), not large.
