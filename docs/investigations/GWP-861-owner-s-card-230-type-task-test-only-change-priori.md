# GWP-861: open Desk items by title in all remaining specs, scope catalogue queries to the organisation

Only files under `e2e/` change. No product code.

Revision 2 (assumption review after GWP-858, GWP-852 and later commits landed; base `b3ac9612c`):

- All four assumptions about GWP-858 and GWP-852 hold (see "Assumption review" at the end).
- Line numbers were moved to the landed code. The site list is the same. Moved sites: the org-designer SQL lines (GWP-858
  removed the local helper there, so each is about 10 lines higher), guide-screenshots `item()` (:2376), hr (:342-349)
  and operator-floor (:230/:418).
- The owner added scope on the card thread (backlog item b2f98462). There are two new sections: **F**, the absence
  checks become list-scoped, and **G**, the `desk-journey` figure of the guide is redone for the Desk that shows one open
  item. These were follow-ups in revision 1. They are now part of this card.
- Owner's instruction: leave `killRunner` (`e2e/support/runner.ts`) alone. GWP-852 owns it.

## Question

1. Which specs go to the Desk and then read, assert on or act on an item without first choosing it? On a computer the
   Desk opens the first item of its order by itself, so any other item that sorts first (a tool-install approval, a
   workstation notice) breaks them. GWP-858 added `openDeskItem(page, title)` in `e2e/support/ui.ts` and fixed the
   sites it names. This card covers every other site.
2. Which test queries read `workflow_versions` or `role_definitions` by key without `org_id`?
3. (Owner, added.) Which absence checks on the open article pass only because the item is not the one that is open?
   And how should the guide's `desk-journey` figure look on the present Desk?

## How the Desk chooses its open item (from the code)

`apps/web/src/pages/Desk.tsx`:

- `/desk/<id>`, `#desk-item-<id>` and `#<uuid>` choose an item by id (`deskTargetId`). With no target, a computer opens
  `ordered[0]`. A phone opens nothing until a row is tapped.
- A list row is `<button data-testid="desk-card-<id>" aria-label={title} aria-current="true" when selected>`
  (`DeskListRow`, :742). Its title is also in `<span data-testid="desk-row-title">` (:761).
- The open item is `<article data-testid="desk-item-<id>" aria-label={title}>` with the title again in an `<h2>`
  (`DeskItem`, :849). It is rendered only in `desk-item-pane` (computer, :517), or on its own page (phone).
- `desk-list` (:452) and `desk-empty` (:626) are both drawn only once the list has loaded (`hasList`, :194).
  `nothingOpen` (:319) needs `hasList`, so exactly one of the two is on the page after loading, and neither is there
  before. Section F relies on this.

So:

- `getByRole('article', { name })` or `getByTestId('desk-item-<id>')` after a bare `goto('/desk')` only works when that
  item happens to be first. This is the defect.
- A page-wide `getByText(title)` without `.first()` matches the row's span and, when the item is open, the article's
  `<h2>`. That is a strict-mode violation, so the check depends on the order too.
- An absence check on an article (`toHaveCount(0)`) passes whenever the item is not the open one. It never fails
  because of the order, but it proves nothing. Section F adds a list check.
- Clicking `desk-card-<id>`, a row by its title, `/desk/<id>` or `#desk-item-<id>` already chooses the item.

## The landed helper (GWP-858)

`e2e/support/ui.ts:58`:

```ts
export async function openDeskItem(page: Page, title: string | RegExp): Promise<Locator> {
  const exact = typeof title === 'string';
  const row = page.getByTestId('desk-list').getByRole('button', { name: title, exact });
  await row.click();
  await expect(row).toHaveAttribute('aria-current', 'true');
  const item = page.getByTestId('desk-item-pane').getByRole('article', { name: title, exact });
  await expect(item).toBeVisible();
  return item;
}
```

Its callers today: bootstrap:292, hygiene:359, interests:296/307/551, interests-migration:173, org-designer:246/255/
259/325/328/504, phases:301/338/409/457/477, project-convert:356, ranking:318. None passes a third argument.

## Searches (run before the change; the builder runs them again after)

All from the repository root.

| # | Pattern | Folders | What it finds |
|---|---|---|---|
| S1 | `grep -rnE "goto\([^)]*/desk" e2e --include=*.ts` | all of `e2e/` | every navigation to a Desk route |
| S2 | `grep -rnE "openPage\([^,]+, '/desk'\)\|open\([a-zA-Z]+, '/desk'\)\|name: /\^Desk/\|'/desk'," e2e --include=*.ts` | all of `e2e/` | Desk opened through a local helper (ci-gate `openPage`, guide `open`), the sidebar link (video), or a route list |
| S3 | `grep -rnE "getByRole\('article'\|locator\('article\|getByTestId\(\`desk-item-\|desk-item-pane\|data-testid\^=\"desk-item-\"" e2e --include=*.ts` | all of `e2e/` | every read of an open Desk item |
| S4 | `grep -rnE "workflow_versions\|role_definitions" e2e` | all of `e2e/` (support, global setup, seeds, specs, video) | every query on the two tables |

Each S1/S2 hit was read with the 10 lines after it. Each S3 hit was checked for a choosing step before it. S3 was run
again on `b3ac9612c`. It gives 76 lines, and every one is in a table below.

`e2e/combined/specs` (d-patch, d-hands-off-repair) use only `/api/desk` (REST), never the Desk page, so they have no
site. `e2e/support/db.ts`, `e2e/support/seed.ts`, `e2e/video/seed.ts` and `e2e/global-setup.ts` have no Desk read and
no query on the two tables (S4: no match).

## Findings: Desk sites to change

### A: reads an item without choosing it

The fix is always the same: keep `goto('/desk')` (or the existing way to the Desk), then
`const item = await openDeskItem(page, <title>)`, and keep every assertion that follows. Where the existing locator is
by id (`desk-item-<id>`), add the `openDeskItem` call and keep the id locator as it is, so the assertions stay the same.

| Site (line of the read) | Project | Title to pass | Note |
|---|---|---|---|
| `e2e/tests/devops.spec.ts:327` | devops | `'DevOps needs approval: install docker'` | the old name was a substring match: check the full title (see trap 1) |
| `e2e/tests/devops.spec.ts:499` | devops | `/Vault sync conflict/` | |
| `e2e/tests/devops.spec.ts:524` | devops | `` `Mock question for ${ref}?` `` | keep the `{ timeout: 90_000 }` wait: see trap 3 |
| `e2e/tests/devops-cancel.spec.ts:481` | devops-cancel | `desk[0]?.title as string` | the title comes from the DB row |
| `e2e/tests/hygiene.spec.ts:189` | hygiene | `/Which branch is the working branch of notes-app \(HYG\)\?/` | hygiene:359 is GWP-858's |
| `e2e/tests/hygiene.spec.ts:207` | hygiene | `/Which branch is the working branch of notes-app/` | |
| `e2e/tests/intake.spec.ts:362` | intake | `` `Mock question for ${c.ref}?` `` | |
| `e2e/tests/interests.spec.ts:334` | interests | `'Add a taste rule for Firearm news?'` | after the rating closes, the next item opens by itself, whichever it is |
| `e2e/tests/involvement-routing.spec.ts:289` | involvement-routing | `` new RegExp(`${at.ref} would finish without`) `` | |
| `e2e/tests/outbox.spec.ts:236` | outbox | title of `itemId` (`SELECT title FROM desk_items WHERE id=$1`) | keep `getByTestId(\`desk-item-${itemId}\`)` |
| `e2e/tests/outbox.spec.ts:273` | outbox | same | same |
| `e2e/tests/outbox.spec.ts:315` | outbox | same | same |
| `e2e/tests/research.spec.ts:273` | research | `` `Mock question for ${ref}?` `` | |
| `e2e/tests/requirement-gap.spec.ts:298` | requirement-gap | `title` | |
| `e2e/tests/requirement-gap.spec.ts:380` | requirement-gap | `held.title` | |
| `e2e/tests/requirement-gap.spec.ts:420` | requirement-gap | `open.title` | |
| `e2e/tests/requirement-gap.spec.ts:615` | requirement-gap | `open.title` | after `setViewportSize(1280x900)`, so the pane is shown |
| `e2e/tests/ci-gate-two-repos.spec.ts:463-465` | ci-gate-two-repos | `/is blocked: CI fails in core on/` | keep `expect(articles).toHaveCount(1)` and `articles.first()` exactly as they are |
| `e2e/tests/ci-gate-two-repos.spec.ts:482` | ci-gate-two-repos | same | |
| `e2e/tests/ci-gate-two-repos.spec.ts:534-536` | ci-gate-two-repos | same | |
| `e2e/tests/guide-screenshots.spec.ts:2376-2387` | guide (`AOM_E2E_GUIDE=1`) | each title of the `shots` list | in the loop: `const el = await openDeskItem(pPage, title)` instead of `item(title)`, keep `expect(el, name).toBeVisible()`, then delete the local `item` (it has `.first()`) |
| `e2e/tests/guide-screenshots.spec.ts:2685` | guide | the title of the open `manual_qa` item of the seed (read from `desk_items`) | open it first, then the existing `qa-desk-item` locator |

### B: inline "row or card" workarounds (they choose only sometimes)

These were written before the helper. They check `isVisible()`, which does not wait, and click the row only if the
article is not open yet. Replace each block with the helper.

| Site | Project | Change |
|---|---|---|
| `e2e/tests/hr.spec.ts:342-349` | hr | `const card = await openDeskItem(page, /^Add a standing order/);` replaces `row`, `card`, the `or()` wait, the `if` and the `toBeVisible` (the helper checks it). The `fill`, `Approve` and the ledger checks after it stay. GWP-852's edit in this file (:142-148, the bird name) is already in and is not touched. |
| `e2e/tests/outbox.spec.ts:345-349` | outbox | `const alertCard = await openDeskItem(page, /^Could not post the update to GitHub acme\/toy#15/);` then the existing `toContainText('HTTP 502')`. |

### C: page-wide text that also matches the open article (order-dependent strict-mode match)

These only check that the item is on the Desk. They do not read the item. Scope them to the list, so the open article
can never be a second match. The text, the matcher and the timeout stay as they are.

| Site | Project | Change |
|---|---|---|
| `e2e/tests/budgets.spec.ts:166` | budgets | `page.getByTestId('desk-list').getByText('BUD has used 80% of its monthly budget')` |
| `e2e/tests/project-convert.spec.ts:270` | convert | `page.getByTestId('desk-list').getByText(/working branch of toy \(RLD\)/)`, still with `{ timeout: 60_000 }` |

### D: a local copy of the helper

`e2e/tests/desk.spec.ts:70-76` defines `deskItem` and `openItem(title)`. GWP-858 removed the copies in org-designer and
phases, and this is the last one. Delete `openItem` and call `openDeskItem(page, title)` at :105, :141, :243 and :283
(check with `grep -n "openItem(" e2e/tests/desk.spec.ts`). **Keep `deskItem`**, because :132 uses it
(`toBeInViewport`). The tests keep their steps and assertions.

### E: video specs (pointer-driven clicks)

The video walk-throughs click through `click(page, locator)` from `e2e/video/captions.ts`, which moves the visible
pointer before it clicks. A bare `row.click()` would jump without a pointer. Three of them read an item by id that
was never chosen:

| Site | Title | Change |
|---|---|---|
| `e2e/video/governance.spec.ts:184-186` | the approval's title (add `title` to the query at :164) | open it, then the existing `scrollIntoView` on the returned item |
| `e2e/video/overview.spec.ts:419-432` and `:733-736` | the title the seed gives `qId` (seed at :249-261) | `itemEl` / `item` become the item `openDeskItem` returns |
| `e2e/video/getting-started.spec.ts:271-286` | `DESK_QUESTION.title` | after the existing `click(page, nav(page, /^Desk/))`, open it, then the existing `toBeVisible` |

To keep the pointer, give `openDeskItem` one optional argument. It is additive, and the default is today's behaviour,
so none of the 19 existing callers changes:

```ts
export async function openDeskItem(
  page: Page,
  title: string | RegExp,
  opts: { click?: (row: Locator) => Promise<void> } = {},
): Promise<Locator> {
  const exact = typeof title === 'string';
  const row = page.getByTestId('desk-list').getByRole('button', { name: title, exact });
  await (opts.click ? opts.click(row) : row.click());
  await expect(row).toHaveAttribute('aria-current', 'true');
  const item = page.getByTestId('desk-item-pane').getByRole('article', { name: title, exact });
  await expect(item).toBeVisible();
  return item;
}
```

Video call: `await openDeskItem(page, title, { click: (row) => click(page, row) })`. Add one sentence about the option
to the helper's doc comment. No other change to the helper.

Fallback, if the reviewer or the owner does not want the helper touched: leave the three video sites as they are and
explain why in the hand-off. The recommendation is the option. The video seed also runs the real runner, so a
tool-install item can sort first there as well.

### F: absence checks become list-scoped (owner's addition, backlog b2f98462 point 1)

Today these assert that no **open article** has the title. That passes whenever the item is simply not the open one.
The stronger check is that the **row** is not in `desk-list`, once the list has been drawn. Before loading, `desk-list`
is not on the page, so `toHaveCount(0)` would pass at once. That is why the helper waits for the list or the empty
Desk first (see "How the Desk chooses", `hasList`).

Add one shared helper next to `openDeskItem` in `e2e/support/ui.ts` (do not write it locally in a spec):

```ts
/**
 * The Desk has drawn its list (or its empty state) and no row has this title: the item is not on the Desk at all,
 * not merely not the open one. Same title rules as openDeskItem (a string is exact).
 */
export async function expectNotOnDesk(page: Page, title: string | RegExp): Promise<void> {
  await expect(page.getByTestId('desk-list').or(page.getByTestId('desk-empty'))).toBeVisible();
  await expect(
    page.getByTestId('desk-list').getByRole('button', { name: title, exact: typeof title === 'string' }),
  ).toHaveCount(0);
}
```

Each site calls it right after its `goto('/desk')` (or `openPage`) and **keeps its existing article assertion** below
it. The AC says every assertion stays, and the existing assertion still holds, so nothing is lost:

| Site | Project | Call |
|---|---|---|
| `e2e/tests/involvement-routing.spec.ts:255` | involvement-routing | `await expectNotOnDesk(page, /Held for Ada\|would finish without/);` |
| `e2e/tests/ci-gate-two-repos.spec.ts:595` | ci-gate-two-repos | `await expectNotOnDesk(page, /is blocked: CI fails in core on/);` after the existing heading check |
| `e2e/tests/intake.spec.ts:337` | intake | `` await expectNotOnDesk(page, `Mock question for ${c.ref}?`); `` |
| `e2e/tests/devops-cancel.spec.ts:436` | devops-cancel | see below |

`devops-cancel:436` (AC8, a Member sees no Cancel or Retry) is different. It checks a button inside the item, not the
item. The item for `openForRights` may well be on the Member's Desk: `listDesk` (`apps/server/src/queries/desk.ts:750`)
lists the organisation's items to any member through `deskScopeSql`. So "not in the list" is the wrong claim. The
meaningful check is that **when the item is open**, it has no Cancel and no Retry:

1. Before `mp.goto('/desk')`, read the open Desk item of the request with the same query AC1 uses (:472-475), plus the
   `id`: `SELECT id, title FROM desk_items WHERE status='open' AND data->>'devopsRequestId'=$1`.
2. After `goto` and the existing `main` check, wait until the list is drawn
   (`page.getByTestId('desk-list').or(page.getByTestId('desk-empty'))`).
3. If there is such an item and its row `desk-card-<id>` is in the member's `desk-list`, then
   `const it = await openDeskItem(mp, title)` and `expect(it.getByTestId(\`devops-cancel-${openForRights}\`)).toHaveCount(0)`,
   and the same for `devops-retry-`. If the item exists but the row is not listed, then `expectNotOnDesk(mp, title)`.
   If there is no item (the request waits in the queue, the case AC1 also handles), only the existing check runs.
4. Keep the existing line :436 and the Workstations-page checks after it.

The builder first finds out which branch applies on a normal run (one run, or `deskScopeSql` plus the item's
`routed_to`). If one branch always applies, write that branch without the `if` and name the choice in the hand-off.
Never add a wait or a timeout to make a branch apply.

`interests:528` is on `/interests`, not on the Desk, so it is out of scope (left alone).

### G: the guide's `desk-journey` figure (owner's addition, backlog b2f98462 point 2)

`e2e/tests/guide-screenshots.spec.ts:2772-2797` reads two item ids (the gate of `instance:gate` and the item of
`instance:wait`), expects **both** `desk-item-<id>` visible at once and clips a box around both. The present Desk shows
one open item, so this cannot pass. The guide's caption (`docs/USER-GUIDE.md:1198`) is "A journey approval on the
desk", which is one item, the gate.

Redo it the same way as the other Desk shots of the guide (:2385-2388):

```ts
await open(pPage, '/desk');
const gate = (await q<{ id: string; title: string }>(
  `SELECT id, title FROM desk_items WHERE status='open' AND data->>'instanceId'=$1 ORDER BY created_at DESC LIMIT 1`,
  [S.ids['instance:gate']],
))[0];
const link = /* same query for S.ids['instance:wait'], also with title */;
expect(gate, 'a desk item for the approval gate').toBeTruthy();
// the second journey item is on the Desk too (it was in the old two-item figure); check it, then show the gate
if (link) await openDeskItem(pPage, link.title);
const el = await openDeskItem(pPage, gate!.title);
await snap(pPage, 'desk-journey', { sel: el });
```

- The `boxes` / `clip` code and the `items` array go away. The existing `toBeTruthy` stays. The old "both visible"
  check becomes: each item is opened by its title, one after the other, and each is checked by the helper.
- The figure name stays `desk-journey`, so `docs/USER-GUIDE.md` needs no change. The image is written again when the
  guide project runs. That run is outside the sandbox (below). The builder does not edit `docs/guide/assets` by hand.
- If the two titles are the same (both journeys use the same journey name), pass the exact full title and check that
  each matches one row. Otherwise anchor a RegExp. Never use `.first()`.

## Left alone, with the reason (the hand-off lists these)

| Site(s) | Reason |
|---|---|
| phases.spec.ts (all Desk sites), hygiene:359, interests:296/307/551, interests-migration:173, ranking:318, project-convert:356, org-designer:246/255/259/325/328/504, bootstrap:292 | fixed by GWP-858 (already call `openDeskItem`) |
| desk-mark-read:121/126, desk.spec:333-335, merge-check-queue:574-576 and :921-923, intake:503-509 (`alertRow.click()`) | already click their row by title in `desk-list`, or a `desk-card-*` row filtered by the title |
| test-loop:220-226, :365-371, :418-424, :431-437, :603-609; intake:488-494; video governance:202-208 | already click their row, filtered by the title text (`desk-card-*` with `hasText`) |
| operator-loop:612/:647/:675; desk-level:74/:79; journey-waits:100-104 (`openOnDesk`) and :399-403; video desk.spec:317-323 (`openItem(id)`) | already click their row by id (`desk-card-<id>`) |
| budgets:211-212, desk.spec:372-373, desk-chat:448, desk-video-manual-post:38-39, operator-floor:230/418, release-docs-prep:243/365/528/595/651, operator-loop:735 (link to `/desk/<id>`), toolbox:330/336/367/384 (the Decide link, `#desk-item-<id>`), intake:257 (the "Pick the project" link, `#desk-item-`), owner-word:536 (`ownerWordItemLink` = `/desk/<id>`) | choose by id through the URL |
| desk.spec:351-366, :379 | tests the default itself ("the first by default"), then Previous and Next |
| mobile:93-104 and :167-169, release-docs-prep:510-513, requirement-gap:608-611 | phone width: nothing opens until a row is tapped, and they tap their row by title or id. `openDeskItem` needs the computer pane. |
| interests:528 | on `/interests`, not on the Desk |
| housekeeping:413/:504, org-webhooks:430, desk-mark-read:62/:116 | presence checks with `.first()` (the list row comes first in the page) or scoped to a Desk section: order-independent |
| every other S1/S2 hit (auth, chat, ceo-chat, polish, journeys, tour, navigation-shell, menu-colours, pairing, org-members, org-api-keys, ada-api-messages, settings-health, platform, mobile-nav, business-terms, design-v2-prototype, intake:168/:442, desk:103/137/193/242/272 before the helper call, guide:1279/1302/2332/2578, the video intros, and the specs added since revision 1: plain-words-*, settings-deep-link) | the Desk is only a start page (navigation, chat drawer, tour, palette, health line, words check): no item is read |
| `e2e/support/runner.ts` `killRunner` | the owner's instruction: GWP-852 fixes it |

Before the hand-off the builder runs S1 to S3 again over the new specs (`plain-words-ceo-name`, `plain-words-installer`,
`settings-deep-link`, `deploy-setup`). On `b3ac9612c` none of them reads a Desk item (no S3 hit).

## Findings: catalogue queries without `org_id`

S4 on `b3ac9612c` finds 16 lines, all in two specs.

- `e2e/tests/business-card-types.spec.ts:117` reads built-ins on purpose (`org_id IS NULL AND project_id IS NULL`), and
  :130 already filters by the project's `org_id`. Leave both alone. They are scoped, and the first is about built-ins.
- `e2e/tests/org-designer.spec.ts:232` (triager) was fixed by GWP-858 (`AND org_id=$1`). `:481` reads by `id`, which is
  unique. Leave both.
- Change in `e2e/tests/org-designer.spec.ts` (`orgId` is set in `beforeAll` at :153-158 from the owner's organisation):

| Line | Today | Change |
|---|---|---|
| 253 | `SELECT 1 FROM workflow_versions WHERE key='support' AND status='active'` | `AND org_id=$1`, `[orgId]` |
| 264 | `... WHERE key='support'` | same |
| 318, 333 | `... WHERE key='press_note'` | same |
| 361, 367, 369 | `... WHERE key='bad_flow'` | same |
| 498, 509 | `... WHERE key='support' ORDER BY version` | `WHERE key='support' AND org_id=$1 ORDER BY version` |
| 524 | `... WHERE key='support' AND version=2` | `AND org_id=$1` |
| 640 | `... WHERE key='support' AND status='active'` | `AND org_id=$1` |
| 644 | `SELECT 1 FROM role_definitions WHERE key='sneaky'` | see below |

Follow GWP-858's style at :232: `` `... WHERE key='x' AND org_id=$1` ``, `[orgId]`.

Line 644 is an absence check ("nothing of the owner's catalogue changed"). With only the owner's `org_id` it would
stop seeing a `sneaky` role written into the guest's own organisation, which would make it weaker. Scope it to both
organisations this test touches: `WHERE key='sneaky' AND org_id = ANY($1::uuid[])`, `[[orgId, guestOrgId]]`. Look up
`guestOrgId` in `beforeAll` the same way as `orgId` (:153-158), from `DESIGNGUEST.email`. If the guest has no
organisation of its own, the lookup is empty. Then use `[orgId]` and say so in the hand-off. Never hard-code an id.

After the change no line filters by key alone.

## Options compared

| Topic | Option A | Option B | Choice |
|---|---|---|---|
| Sites that click a row filtered by text with `.first()` (test-loop, intake:488) | switch to `openDeskItem` | leave | **Leave.** They already choose their item by its title. The strict helper could find two rows where `.first()` copes today, and test-loop runs only outside a shift. |
| Inline row-or-card blocks (hr, outbox:345) | leave, since they sometimes choose | switch | **Switch.** `isVisible()` does not wait, so they can read the wrong item. |
| Page-wide `getByText` presence checks (budgets, convert:270) | `openDeskItem` | scope to `desk-list` | **Scope.** The test only says "it is on the Desk". Scoping keeps that meaning and its 60 s timeout. |
| Absence checks (F) | replace the article check with a list check | add a list check, keep the article check | **Add and keep.** The owner asked for the list check. Keeping the old line satisfies the "every assertion stays" AC and costs nothing. |
| devops-cancel AC8 | list absence | open the item if the member sees it, then check its buttons | **Open if listed.** The test is about the buttons, and the member may see the item. |
| Absence helper | inline in each spec | shared `expectNotOnDesk` in `ui.ts` | **Shared.** Four sites, and the "list drawn" wait is easy to get wrong. |
| `desk-journey` figure | two shots | one shot of the gate | **One shot.** It matches the caption, and the other Desk shots use the same pattern. |
| Video sites | helper plus optional `click` | leave and explain | **Optional `click`**, with the fallback written above. |
| desk.spec `openItem` | keep | replace with the shared one | **Replace**, and keep `deskItem` for :132. |

## Design: files and steps

1. `e2e/support/ui.ts`: the optional `opts.click` on `openDeskItem` (E), and the new `expectNotOnDesk` (F). Nothing
   else.
2. A: one `openDeskItem` call per site as listed. Import from `../support/ui.ts` (the same path works from `e2e/tests`
   and `e2e/video`), and add to an existing import line where there is one. For outbox, read the title of `itemId`
   with the spec's own `q`.
3. B: hr:342-349, outbox:345-349.
4. C: budgets:166, project-convert:270.
5. D: desk.spec `openItem` removed, call sites switched, `deskItem` kept.
6. E: the three video specs (or the fallback).
7. F: the four absence sites.
8. G: guide `desk-journey`.
9. SQL: the org-designer lines as in the table, plus `guestOrgId`.
10. Run S1 to S4 again. Every S3 hit must now sit after a choosing step, or be in the "Left alone" table. Paste the
    final S3 and S4 output in the hand-off, with the leave-alone reason next to each remaining hit.

No `test.skip`, `fixme`, `only`, sleep, retry or longer timeout is added. Existing skips and waits stay as they are.

### Traps

1. **String titles are exact in the helper.** `getByRole('article', { name: 'x' })` matched a substring before. When
   the old name was a plain string without `exact`, confirm the full title (from the `desk_items` row the test makes,
   or the product's title builder) and pass it exactly. If it has a variable tail, pass a RegExp of the old text
   anchored at the start (`/^DevOps needs approval: install docker/`). Never use `.first()`.
2. **Strict rows.** If the helper finds two rows (for example two CI-blocked items, or two mock questions with the same
   ref), tighten the title. Do not take the first.
3. **Long waits.** devops:525 waits up to 90 s for the item to appear. The helper's `row.click()` waits until the test
   timeout (no `actionTimeout` in `playwright.config.ts`), so the wait is not shortened. Do not add a timeout to the
   helper call. If it fails, report it.
4. **`expectNotOnDesk` with a RegExp** matches any row whose title contains it. That is intended for an absence check.
   Keep the patterns exactly as the old article checks have them.
5. Do not touch `killRunner` or the other GWP-852 parts of `e2e/support/runner.ts`.

## Risks

- Strict title matches can fail where an old substring or `.first()` coped (traps 1 and 2). That is the intended
  strictness. Fix the title, never loosen it.
- The new list checks (F) can find a real item that the old article check missed. That would be a real failure: report
  it with its output, do not weaken the check.
- The video seed and the guide seed are not run by `pnpm e2e`. Their changes are checked by the typecheck, plus a run
  where the stack allows it (below).
- Several changed projects need a local approval or a scripted CI runner, so they cannot run fully in an agent shift
  (below).

## Test plan

1. `pnpm -C e2e typecheck` (covers tests, support and video).
2. Each changed spec from a clean start, each on its own: `pnpm -C e2e e2e:run --project=<name>`. Its configured
   dependencies run with it, and global setup gives a fresh database. Use `e2e:run`, not `e2e`, when node_modules is
   read-only (vault decisions of 26 and 28 December). The projects: `devops`, `devops-cancel`, `hygiene`, `intake`,
   `interests`, `involvement-routing`, `outbox`, `research`, `requirement-gap`, `ci-gate-two-repos`, `hr`, `desk`,
   `budgets`, `convert`, `org-designer`. Record pass/fail and skip counts per project. Also run one project that
   already uses `openDeskItem` without changes (for example `ranking` or `phases`) to show that the optional argument
   changes nothing for GWP-858's sites.
3. Cannot run in the agent sandbox. Name these in the hand-off as **not run**, never as passed, with the command:
   - Local-approval projects (`LOCAL_APPROVAL_TEST_PROJECTS` in `e2e/support/outside-session.ts`): devops,
     devops-cancel, hygiene, research, interests, convert. Inside a shift their local-approval tests skip, as they do
     today. Run the full files outside: `pnpm -C e2e outside-shift`, or `pnpm -C e2e exec playwright test --project=<name>`.
   - `ci-gate-two-repos`: its scripted CI runner needs a unix socket that the sandbox refuses (ledger de449aa2).
     Outside: `pnpm -C e2e exec playwright test --project=ci-gate-two-repos`.
   - guide: `AOM_E2E_GUIDE=1 pnpm -C e2e exec playwright test --project=guide`. This also writes the new
     `desk-journey` image.
   - video: `AOM_VIDEO_SLUG=<governance|overview|getting-started> pnpm -C e2e video` (needs a build first, see the video
     config header).
   - If the Playwright browser is missing in the shift, say so plainly and list every spec as not run (ledger 7624b672
     and the decisions it cites).
4. Desk check (test plan point 5): for `outbox` (or `requirement-gap`), let another item sort first. With a temporary,
   **uncommitted** edit in the spec's setup, insert an open blocking item for the test's organisation, the way
   `desk-mark-read.spec.ts:27` does (`INSERT INTO desk_items (id, org_id, project_id, kind, title, blocking, ...)` with
   `kind='tool'`, `blocking=true`). Run the project, confirm it still opens its own items and passes, then remove the
   edit. Record it in the hand-off.
5. Run S1 to S4 again and paste the result (step 10 of the design).

## Acceptance criteria mapping

| AC | Design |
|---|---|
| No spec reads a Desk item without choosing it, or the hand-off says why | sections A, B, D, E, G changed; C scoped; F list checks; "Left alone" table with reasons (and the video fallback explained if it is used) |
| Hand-off lists the searches, changed sites, sites left alone, and the final empty result | searches S1 to S4, the site tables, design step 10 |
| No query on workflow_versions / role_definitions filters by key without org_id | org-designer table (12 lines), plus the two-organisation scope at :644; business-card-types:117 is a deliberate built-in read (`org_id IS NULL`) |
| Every assertion kept, no waits, sleeps, retries, longer timeouts or skips added | each change inserts a choosing step, narrows a locator, or adds a list check; the assertion lines stay (F keeps the article checks; G's "both visible" becomes "each opened and visible"); traps 1 to 3 |
| Only `e2e/` changes | files: `e2e/support/ui.ts`, the specs above, three video specs |
| Each changed spec passes once from a clean start with its own --project | test plan 2 |
| Runner specs that cannot run in the sandbox are named as not run | test plan 3 |
| e2e typecheck passes | test plan 1 |
| (owner) backlog b2f98462 | F (four absence checks) and G (`desk-journey`) |

## Assumption review (revision 2, on `b3ac9612c`)

1. **Holds.** `openDeskItem(page: Page, title: string | RegExp): Promise<Locator>` is exported from
   `e2e/support/ui.ts:58`. It is strict (no `.first()`, and the doc comment says so), `exact` when the title is a
   string, clicks the row in `desk-list`, checks `aria-current="true"` and returns the article in `desk-item-pane`.
2. **Holds.** GWP-858 (`1b78353fc`) fixed its named sites: phases (all, local helper removed), hygiene:359,
   interests:296/307/551, interests-migration:173, ranking:318, project-convert:356, org-designer (local helper removed,
   :232 role query and the desk_items query scoped). It also fixed bootstrap:292, which was not on either list and is
   left alone here. No named site is left unfixed.
3. **Holds.** None of the 19 callers passes a third argument, so an optional `opts.click` that defaults to
   `row.click()` changes nothing for them.
4. **Holds.** GWP-852 changed `e2e/tests/hr.spec.ts` only at :142-148 (the bird-name wait). The Desk block is untouched
   at :342-349. There is no conflict.

Changes beyond the assumptions come from the owner's comment on the card (F, G, `killRunner`) and from line drift.
