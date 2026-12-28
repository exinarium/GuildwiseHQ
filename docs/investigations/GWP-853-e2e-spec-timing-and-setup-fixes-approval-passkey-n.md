# GWP-853: e2e spec timing and setup fixes (approval-passkey, navigation-shell, phone-pairing, involvement)

## Question

Four e2e specs fail on development because of the test itself (items 3-6 of the owner's card 224). For each: confirm
the cause from the code, decide whether it is a test fault or a product fault, and design a fix that changes only e2e
files, adds no skip, removes or weakens no assertion, raises no time limit and uses a real readiness or save signal
instead of a fixed sleep.

## Findings

All four are test faults. None of them shows a product fault.

### Item 3: approval-passkey.spec.ts:324 (retry test), cause confirmed

- `openLastLink()` (`e2e/tests/approval-passkey.spec.ts:158`) calls `user.goto(url)` on the one `user` page, with
  `url = http://localhost:<port>/#passkey-new=<token>`.
- The approvals page reads the fragment **only at start-up**: `start()` in `apps/runner/src/window/static/window.js:1551`
  matches `#passkey-new=…`, then `history.replaceState(null, '', location.pathname)` takes it out of the address bar.
  There is no `hashchange` listener in `window.js`.
- First call (cancelled test, line 310): the page is at `about:blank`, so the goto is a full load and `start()` runs.
  Afterwards the address is `http://localhost:<port>/`.
- Second call (retry test, line 329): the new URL differs from the current one only after `#`. A goto like that is a
  same-document fragment navigation: no load, `start()` does not run, the page still shows "The passkey was not
  created.", and `getByRole('button', { name: 'Create approval passkey' })` never appears. The file is
  `mode: 'serial'`, so the five tests after it (approve, refuse, request-bound, terminal pairing, removal) are skipped.
- In real use the desktop app's `openUrl` hands the link to the operating system, which opens it in a new browser tab.
  That is a full load, so the product works; the test does not reproduce what a person does.

**Trap: the virtual authenticator is per tab.** The CDP session and the virtual authenticator (`WebAuthn.enable`,
`WebAuthn.addVirtualAuthenticator`) are created on the `user` page in `beforeAll` (lines 262-278). Chromium scopes
virtual authenticators to the target (tab) whose CDP session added them. A new page from `userContext.newPage()` has
**no** authenticator, so `navigator.credentials.create` on it would not use the virtual one. The new tab needs its own
CDP session and authenticator, and `authenticatorId` and the `__cdp` handle used by `cdpOf()` must follow it. The passkey
made in the retry test lives on that tab's authenticator, so every later test must use that tab. It works when the new
tab becomes `user`.

### Item 4: navigation-shell.spec.ts:136 (palette test), cause confirmed

- The Ctrl+K listener is `useGlobalShortcuts` (`apps/web/src/lib/shortcuts.ts:37-78`), a `window` `keydown` listener
  added in a `useEffect`. It handles `ctrl/meta + k` first, also while typing. The planning note missed it because the
  `k` branch is the first `if`.
- The hook is called inside `Shell` (`apps/web/src/components/shell/AppShell.tsx:216`). `Shell` is rendered by
  `Layout` (`apps/web/src/components/Layout.tsx:86`) only after `useMe()` has data. While `me.isPending`, `Layout` renders
  only `<PageSkeleton label="Loading session" />` (line 47), so nothing listens for Ctrl+K yet.
- The spec does `page.goto('/desk')`, which resolves on the `load` event, while `/api/me` may still be in flight. Then
  `find('Home', …)` presses `Control+k` at once (line 144). If the press lands before `Shell` has mounted, it is lost, the
  palette never opens and `search.fill(query)` waits for the combobox. The project sets no `actionTimeout`
  (`e2e/playwright.config.ts:35-36`: `timeout: 120_000`, `expect.timeout: 30_000`), so `fill` waits until the 120 s
  test timeout. That is the two-minute wait in the report.
- A second, smaller weakness: the palette is a toggle (`palette: () => setPalette((o) => !o)`), and `find()` never
  checks that it opened before filling. Checking it gives a clear failure within the expect timeout instead of a
  two-minute wait.
- The sibling test in the same file (tablet rail, line 172) already waits for
  `page.getByRole('navigation', { name: 'Main' })` after `goto('/desk')`. That is the readiness signal the convention
  uses, and `Shell` renders it in the same commit as the effect that adds the listener.

### Item 5: phone-pairing.spec.ts:248, cause confirmed

- Line 249: `request.newContext({ baseURL: process.env.BASE_URL })`. `BASE_URL` is not an environment variable: it is
  computed in `e2e/support/env.ts:19` (`http://localhost:${PORT}`) and passed to Playwright as `use.baseURL`
  (`e2e/playwright.config.ts:42`). Nothing sets `process.env.BASE_URL`, so the context has no base URL and
  `anon.post('/api/devices/pairings')` fails on a relative URL.
- It is the only `process.env.BASE_URL` in `e2e/`. Every other spec imports `BASE_URL` from `../support/env.ts`, and
  this file already imports `MEMBER` from there (line 5).

### Item 6: involvement.spec.ts:698, cause confirmed

- The test "a save from the Authority tab omits the level; reset to defaults keeps the governed rows" clicks
  `ceo-policy-save` (line 698), then `await expect(page.getByRole('alert')).toHaveCount(0)` (line 699), then reads
  `getPolicy(newOwner)` (line 700).
- The Save button calls `save.mutate({ policy: policyToSave(draft) })` (`AuthorityTab.tsx:357`), which is an async
  `PUT /api/ceo/policy` (`useSaveCeoPolicy`, `apps/web/src/api/queries/ceo.ts:99`). `click()` returns as soon as the click
  is dispatched.
- `toHaveCount(0)` on the alert is true at once, before the request has even been sent (there is no alert before a
  save), so it waits for nothing. `getPolicy` then races the PUT and often reads the old policy, which still has
  `working_branch` delegated, so line 701 fails.
- The UI does show a saved state (the button's `loading={save.isPending}`, and `ceo-policy-version` changes after the
  refetch), but the precise signal is the PUT's response.

## Options compared

| Item | Option | Verdict |
|---|---|---|
| 3 | a) `user.goto('about:blank')` before the link (forces a load in the same tab) | Rejected: the card asks for a new tab, as a person gets. |
| 3 | b) `user.reload()` after the goto | Rejected: same reason, and it hides the start-up path the test is meant to exercise. |
| 3 | c) **New tab in `userContext`, with its own CDP session and virtual authenticator, which becomes `user`** | **Chosen.** Matches real use and keeps one authenticator in play. |
| 3 | d) Product: a `hashchange` listener in `window.js` | Out of scope (no product code), and the product works for the real flow. |
| 4 | a) Raise the timeout, or add `actionTimeout` | Rejected by the card. |
| 4 | b) `waitForTimeout` before the press | Rejected (fixed sleep). |
| 4 | c) **Wait for `navigation` "Main" to be visible after `goto('/desk')`, and assert the palette is visible after each press before filling** | **Chosen.** A real readiness signal, and it follows the file's own convention. |
| 4 | d) Retry the press in `expect(...).toPass()` | Not needed. It also risks toggling the palette closed when an open is slow. |
| 6 | a) `expect.poll(getPolicy)` until `working_branch` is gone | Workable (the file uses `expect.poll` elsewhere), but it waits on the result instead of the save. |
| 6 | b) **`page.waitForResponse` for the `PUT /api/ceo/policy`, set up before the click, and assert 200** | **Chosen.** It is exactly "the save has finished" and gives a clear failure if the save is refused. |

## Recommendation and design

Only these files change: `e2e/tests/approval-passkey.spec.ts`, `e2e/tests/navigation-shell.spec.ts`,
`e2e/tests/phone-pairing.spec.ts`, `e2e/tests/involvement.spec.ts`. No change to `e2e/support/*` is needed; `env.ts` is
only imported, so there is no conflict with GWP-852, which edits `e2e/support/*`.

### 3. approval-passkey.spec.ts

1. Move the tab and authenticator set-up out of `beforeAll` into a helper, then use it in `beforeAll` and in
   `openLastLink()`:

```ts
/** A new tab in the person's browser, with this computer's platform authenticator (a virtual one is per tab). */
async function openUserTab(): Promise<Page> {
  const tab = await userContext.newPage();
  const cdp = await userContext.newCDPSession(tab);
  await cdp.send('WebAuthn.enable');
  // the person's first touch is cancelled (user verification fails), as when they close the Windows Hello prompt
  const a = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: false,
      automaticPresenceSimulation: true,
    },
  });
  authenticatorId = a.authenticatorId;
  (tab as unknown as { __cdp: typeof cdp }).__cdp = cdp;
  return tab;
}

/** The link the app opened last, opened as the default browser opens it: in a new tab, which loads the page. */
async function openLastLink(): Promise<string> {
  await expect.poll(() => opened.length, { message: 'the app opened the runner link' }).toBeGreaterThan(0);
  const url = opened.at(-1) as string;
  expect(url).toMatch(new RegExp(`^http://localhost:${port}/#passkey-new=[A-Za-z0-9_-]+$`));
  const tab = await openUserTab();
  await tab.goto(url);
  const previous = user;
  user = tab;
  await previous.close();   // the earlier tab (and its authenticator) is done; userContext.close() in afterAll closes the rest
  return url;
}
```

   In `beforeAll`: `userContext = await browser.newContext(); user = await openUserTab();` in place of lines 263-278.
2. Retry test: the authenticator that is touched now belongs to the tab `openLastLink()` opens, so move
   `await cdpOf().send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: true });` from line 325 to just
   after `await openLastLink();` (line 329), before clicking "Create approval passkey". Every other step and assertion
   stays as it is. You may also add `await expect.poll(() => new URL(user.url()).hash).toBe('');` after the link, as in
   the cancelled test, to show that the page really loaded. That is optional, and it makes the test stronger, not weaker.
3. No change to the five later tests. They use the module-level `user`, which by then is the retry tab that holds the
   passkey. `signInUser()` goes to `http://localhost:<port>/` without a fragment, which is a full load.
   `user.route`/`user.on` are bound when they are called, so they bind to the right tab.
4. Clean-up: `afterAll` already calls `userContext.close()`, which closes any tab still open. The earlier tabs are
   closed in `openLastLink()`.

### 4. navigation-shell.spec.ts

In the palette test (line 136):

```ts
await page.goto('/desk');
// the shortcuts listen once the shell is on screen (it waits for the session first)
await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
const palette = page.getByTestId('command-palette');
const search = palette.getByRole('combobox');
const find = async (query: string, option: string) => {
  await page.keyboard.press('Control+k');
  await expect(palette, `${query}: the palette opened`).toBeVisible();
  await search.fill(query);
  …unchanged…
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();   // closed before the next toggle
};
```

Also add `await expect(palette).toBeVisible();` after the last `Control+k` (the "choosing one goes there" part). The
first test of the file already asserts `getByRole('navigation', { name: 'Main' })` visible at 1280×800 on `/desk`
(line 42), so the same locator applies. No timeout changes.

### 5. phone-pairing.spec.ts

Line 5: `import { BASE_URL, MEMBER } from '../support/env.ts';`. Line 249: `baseURL: BASE_URL`. You may replace the
dynamic `(await import('@playwright/test')).request` with a static `request` import on line 2. That is optional and
changes no behaviour.

### 6. involvement.spec.ts

Around line 697:

```ts
await page.getByRole('button', { name: /Take back: Choosing which branch/ }).click();
const saved$ = page.waitForResponse(
  (r) => r.request().method() === 'PUT' && new URL(r.url()).pathname === '/api/ceo/policy',
);
await page.getByTestId('ceo-policy-save').click();
const put = await saved$;
expect(put.status(), await put.text()).toBe(200);
await expect(page.getByRole('alert')).toHaveCount(0);
const saved = await getPolicy(newOwner);
…unchanged…
```

`waitForResponse` uses the expect/test timeout and is not a fixed sleep. Set up the promise before the click so a fast
response is not missed.

## Risks

- Item 3: Chromium scopes virtual authenticators per tab. If a tab is opened without its own authenticator, creating
  the passkey fails or hangs. The helper above covers this. If the builder sees the WebAuthn prompt fail on the new tab,
  check that the CDP session targets the new tab and not the old `user`.
- Item 3: closing the previous tab must happen after `user` is reassigned. Otherwise `cdpOf()` would read a closed
  page.
- Item 4: `Shell` adds the listener in a `useEffect` right after the commit that renders the nav. The gap is well
  under a Playwright round trip. The `toBeVisible()` on the palette after each press turns any leftover race into a
  clear 30 s failure, not a hidden two-minute wait.
- Item 6: if the PUT ever answers 409 (`involvement_governed`), the new `expect(put.status()).toBe(200)` shows it.
  That would be a real finding, not a test fault: report it on the card and leave the test.
- Overlap: GWP-852 edits `e2e/support/*`. This design changes no support file.

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| approval-passkey passes 3×, second link opens in a new tab and loads, five later tests run and pass | §3: `openLastLink()` opens a new tab with its own authenticator, and `user` follows it. The serial chain is no longer broken, so the five tests run. Run 3× and check 0 skipped. |
| navigation-shell passes 3×, waits for shell ready before Ctrl+K, no longer timeout | §4: wait for the Main nav, and assert the palette is visible after each press. No timeout touched. |
| phone-pairing passes 3× with BASE_URL unset, imports from env.ts | §5. |
| involvement passes 3×, policy read only after the save finished | §6: `waitForResponse` on `PUT /api/ceo/policy`, then `getPolicy`. |
| Cause for items 4 and 6 confirmed on the card before the fix | Confirmed in this report (Findings §4, §6). The builder should quote it on the card. |
| Nothing skipped, removed or weakened, no time limit only made longer | Only waits and assertions are added. One step moves (`setUserVerified`, to the tab that is touched). No timeouts. |
| Only e2e files change, no product code | Four spec files. `env.ts` only imported. |

The specs run with the `e2e:run` script against an existing build (vault decision 2026-12-28). `approval-passkey` needs
`apps/desktop` built, and it is skipped inside an agent session (`IN_AGENT_SESSION`), so DevOps or a tester outside the
agent sandbox must run it.
