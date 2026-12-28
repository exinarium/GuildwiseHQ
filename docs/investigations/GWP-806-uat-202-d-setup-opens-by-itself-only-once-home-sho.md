# GWP-806: the setup opens by itself only once; Home then shows "Finish setting up" and "Start your first project"

Part D of UAT item 202. Repository GuildwiseHQ, branch `development`. Base commit `717ded846`.

## 1. The question

Today a person whose organization has no project is sent from `/` to `/start` on every visit. They never see the empty
Home (board w-01: "Finish setting up" plus "Start your first project"). GW2-01-SPEC S3 says: "The user can leave at any
point and resume. Home shows 'Finish setting up' until the four steps are done."

Wanted: `/start` opens by itself only the first time a person arrives with no project. After that, `/` shows the empty
Home. "First time" is stored on the server per person (like the tour), so it holds across reloads, sign-outs and
browsers. People who already have a project see no change.

## 2. Findings (how it works today)

| What | Where | Fact |
|---|---|---|
| The only automatic redirect to `/start` | `apps/web/src/router.tsx:113` `RootRedirect` (route `/`, and `/home` goes to `/`) | `if (setup.data?.hub?.landOnStart) return <Navigate to="/start" replace />` |
| `landOnStart` | `apps/server/src/queries/setup-hub.ts:255` (`buildSetupHub`, pure) | `!allRequiredDone && !projectDone`. This is org state only: it has no per-person part, so it is true on every visit until a project exists. |
| Hub query | `apps/server/src/queries/setup-checklist.ts` `getSetupChecklist` | Already reads one per-user column (`users.setup_checklist_dismissed`, the deprecated hide flag) at the top of the function. |
| Hub schema | `packages/shared/src/api/setup.ts:117` | `landOnStart: z.boolean()` with the comment "A new organization: sent to `/start` instead of the board." |
| RequireAuth | `apps/web/src/components/Layout.tsx` | No redirect to `/start`. Deep links are never redirected today, and this design keeps it that way (Req 6). |
| Home | `apps/web/src/pages/Home.tsx` | Already renders `<FinishSetupCard/>` and, with no project, `<HomeEmpty/>`. Both match w-01 word for word ("Finish setting up", "n of 4 steps done", "Continue" to `/start`; "Your organization is empty, for now", "Start your first project" to `NEW_PROJECT_PATH`, managers only). **No Home change is needed.** The redirect is the only thing that hides them. |
| FinishSetupCard | `components/setup/FinishSetupCard.tsx` | Hidden when `!hub \|\| hub.allRequiredDone` (Req 5 is already met). |
| `/start` frame | `components/setup/SetupFrame.tsx`, `pages/SetupHub.tsx` | A bare frame: no menu. The logo is an `<img>`, not a link. "Go to Home" (`hub-go-home`) shows only when all steps are done. **While setup is open, the page has no way out** except the browser's back button or the address bar (Req 3). |
| Tour coupling | `apps/web/src/api/queries/setup.ts` `holdTourAt` | Reads `hub.landOnStart`. GWP-800 (same group, in build) widens it to "hold the tour on every address while `landOnStart`". |
| Per-user flag precedent | tour: migration `1321_tour.sql`, `UserTourStateChanged`, `projections/users.ts`, `me.ts tourOf`, `PUT /api/auth/tour` in `routes/reporting.ts`, command `setTourState` in `commands/reporting.ts`; rebuild keeps the migration value: `projections/rebuild.ts:266,311-316` | The users table is a projection. A value set by migration with no event is lost on a projection rebuild unless `rebuild.ts` saves and restores it, as it does for `tour_status`. |
| Suspended-org guard | `apps/server/src/orgs/guard.ts:18,22` | The per-user preference events (`UserTourStateChanged`, `UserWhatsNewSeen`, ...) are allowed while an organization is suspended or cancelled. |
| Audit export | `apps/server/src/governance/audit-export.ts:38` | Event types that end in `Seen` are already left out (regex). Nothing to change. |
| Web cache on user events | `apps/web/src/ws/invalidate.ts:193` | A `user` stream event invalidates `['me']`, but not `['setup-checklist']`. |

## 3. Options

### Where the "already sent" state lives

| Option | For | Against |
|---|---|---|
| **A. Server column `users.setup_start_seen_at` (chosen)** | The card requires it (Req 4, AC4). Follows the tour and what's-new pattern. Holds across devices. | Needs a migration, an event, a projection and a rebuild restore. |
| B. Browser storage | Trivial | Fails Req 4 and AC4 (another browser). |
| C. Reuse `users.setup_checklist_dismissed` | No migration | The column has another meaning and holds existing values. It cannot meet the migration rule (existing users = seen) without corrupting the old flag. |

### Where `landOnStart` takes the flag into account

| Option | For | Against |
|---|---|---|
| **1. Server: `landOnStart = !seen && !allRequiredDone && !projectDone` (chosen)** | One source of truth. `RootRedirect` and `holdTourAt` stay as they are. No extra query on the client. | `landOnStart` becomes per viewer (it was already computed per request and per viewer). Docs must say so. |
| 2. Client: `RootRedirect` also reads `me.user.setupStartSeen` | The server hub stays pure org state | Two sources, and `holdTourAt` would need the same change. GWP-800 also edits `holdTourAt`. |

### When the flag is set

| Option | For | Against |
|---|---|---|
| **i. When the setup hub page `/start` is shown with `hub.landOnStart` true (chosen)** | Covers every way of arriving: the redirect from `/`, a sign-up that ends on `/start`, or "Continue" on the Finish card before any redirect happened. The person really saw the setup. | Needs care with the web cache: see Risk R1. |
| ii. In `RootRedirect` just before it navigates | Close to the decision | Misses arrivals at `/start` that do not go through `/`. Then a later `/` would redirect a second time. |
| iii. On the server during `GET /api/setup-checklist` | No client code | A GET with a side effect. Help, Home and the sidebar fetch the same query, so a person who deep-links to `/desk` first would use up the flag without ever seeing setup. That fails AC1. |

## 4. Recommendation and design

Use **A + 1 + i**. The builder also makes the setup frame leavable: the logo links to Home, and "Go to Home" shows while
setup is still open.

### 4.1 Data model and migration

New file `apps/server/migrations/3080_setup_start_seen.sql`. If 3080 is taken when the card is built, use the next free
number.

```sql
-- The setup hub opens by itself once per person (UserSetupStartSeen): when this user was first shown /start while
-- their organization had no project. NULL: never shown, so `/` sends them to /start once. Everyone who exists when
-- this migration runs has already found their way around, so they count as seen. A rebuild of the projections keeps
-- that for users with no event (projections/rebuild.ts).
ALTER TABLE users ADD COLUMN setup_start_seen_at timestamptz;
UPDATE users SET setup_start_seen_at = now() WHERE setup_start_seen_at IS NULL;
```

`apps/server/src/projections/rebuild.ts`:
- Add `setup_start_seen_at` to the `_save_users` SELECT (line 266).
- After the tour restore (line 311-316), add:

```ts
// Users marked seen by migration 3080 (before it had events) keep that; an event replayed above wins.
await exec(tx, `UPDATE users u SET setup_start_seen_at = s.setup_start_seen_at FROM _save_users s
  WHERE u.id = s.id AND u.setup_start_seen_at IS NULL AND s.setup_start_seen_at IS NOT NULL`);
```

### 4.2 Event and projection

`packages/shared/src/events/user.ts`, next to `UserWhatsNewSeen`:

```ts
/** The setup hub (/start) was shown to the user while their organization had no project: `/` no longer sends them there by itself. */
defineEvent('UserSetupStartSeen', z.object({ userId: Id })),
```

`apps/server/src/projections/users.ts`:

```ts
UserSetupStartSeen: async (tx, e) => {
  const p = (e.event as EventOf<'UserSetupStartSeen'>).payload;
  await exec(tx, 'UPDATE users SET setup_start_seen_at = COALESCE(setup_start_seen_at, $2) WHERE id=$1', [p.userId, e.createdAt]);
},
```

`apps/server/src/orgs/guard.ts`: add `UserSetupStartSeen` to both allow-lists (lines 18 and 22), the same as
`UserWhatsNewSeen`.

### 4.3 Command and endpoint

`apps/server/src/commands/reporting.ts`, next to `markWhatsNewSeen`:

```ts
/** The setup hub was shown to the user once; `/` stops sending them to it. Appends nothing when already set. */
export async function markSetupStartSeen(ctx: Ctx, user: AuthSession['user']): Promise<void> {
  const r = await one<{ seen: boolean }>(ctx.pool,
    'SELECT setup_start_seen_at IS NOT NULL AS seen FROM users WHERE id=$1', [user.id]);
  if (r?.seen) return;
  await ctx.store.append([{ streamId: streamId.user(user.id),
    event: { type: 'UserSetupStartSeen', payload: { userId: user.id } },
    actor: userActor(user.id), scope: userScope(user.id) }]);
}
```

Endpoint: **`PUT /api/setup-checklist/start-seen`** (no body) in `apps/server/src/routes/setup-checklist.ts`, with
`requireOrg` like the GET. It answers with the fresh `SetupChecklistSchema.parse(await getSetupChecklist(...))`, the
same shape the existing `PUT /api/setup-checklist` returns, so the web can put the new hub straight into its cache.

This deliberately differs from the `/api/auth/*` routes that answer with `me`: the caller needs the new hub, and the hub
exists only for org members. Guests get `hub: null` and the hub page never shows for them, so `requireOrg` is right.

### 4.4 Hub computation

- `apps/server/src/queries/setup-hub.ts`:
  - Add `startSeen?: boolean` to `HubViewer`, with default `false` so existing callers and tests keep compiling.
  - Change line 255 to `landOnStart: !viewer.startSeen && !allRequiredDone && !projectDone`.
- `apps/server/src/queries/setup-checklist.ts`:
  - Extend the first users query to `SELECT setup_checklist_dismissed AS d, setup_start_seen_at IS NOT NULL AS s FROM users WHERE id=$1`.
  - Pass `startSeen` into the `buildSetupHub` viewer.
- `packages/shared/src/api/setup.ts`: update the `landOnStart` comment to: "A new person in an organization with no project, never shown the setup: `/` sends them to `/start` once."

### 4.5 `me` (Req 4, test plan "me returns the flag")

- `packages/shared/src/api/auth.ts` `UserDtoSchema`: add
  `/** Only on me. The setup hub has opened by itself once (server-side, so it does not return on another device). */ setupStartSeen: z.boolean().optional()`.
- `apps/server/src/queries/me.ts` `buildMe`: add `setupStartSeen: (u as Record<string, any>).setup_start_seen_at != null` next to `whatsNewSeen`.

The web never needs this field for the redirect, because `landOnStart` already includes it. It is there for clients and
tests, and it is the flag the card asks `me` to carry.

### 4.6 Web

1. `apps/web/src/api/queries/setup.ts`: add `useMarkSetupStartSeen()`:

   ```ts
   export function useMarkSetupStartSeen() {
     const qc = useQueryClient();
     return useMutation({
       mutationFn: () => put('/setup-checklist/start-seen', {}, SetupChecklistSchema),
       onMutate: async () => {
         await qc.cancelQueries({ queryKey: setupKey }); // a refetch in flight must not bring landOnStart back
         qc.setQueryData<SetupChecklist>(setupKey, (c) => (c?.hub ? { ...c, hub: { ...c.hub, landOnStart: false } } : c));
         qc.setQueryData<MeResponse | null>(meKey, (me) => (me ? { ...me, user: { ...me.user, setupStartSeen: true } } : me));
       },
       onSuccess: (c) => qc.setQueryData(setupKey, c),
     });
   }
   ```

   Check how `put` serialises an empty body. `{}` matches the other PUTs. Fastify needs a JSON body when
   `content-type: application/json` is sent. If the route has no body schema, `{}` is fine.
2. `apps/web/src/pages/SetupHub.tsx`: after the hub loads, mark it once when it says the person was sent here.

   ```ts
   const mark = useMarkSetupStartSeen();
   const marked = useRef(false);
   useEffect(() => {
     if (hub?.landOnStart && !marked.current) { marked.current = true; mark.mutate(); }
   }, [hub?.landOnStart]);
   ```

   Put the hooks before the early returns, as with the existing `useEffect`.
3. `apps/web/src/components/setup/SetupFrame.tsx`: wrap `<Logo/>` in `<Link to="/" aria-label="Home">`. The logo's own
   `aria-label` is the brand name, so give the link the name "Home". This affects `/start` and `/start/involvement`.
4. `SetupHub.tsx`: show "Go to Home" (`HUB_COPY.goHome`, test id `hub-go-home`) in both states:
   - All done: the primary button, as today.
   - Setup open: a quiet `variant="link"` (or `secondary`) under the step list.

   Keep the text "Go to Home" (fr-19 wording, already in `hubCopy.ts`). Do not add new copy. The lead already says
   "You can stop anywhere and carry on later."
5. `RootRedirect` (`router.tsx`): **no code change**. Update its doc comment: "a person who was never shown the setup
   and whose organization has no project goes to the setup hub once; everyone else gets Home."
6. `holdTourAt`: **no code change.** After the first visit, `landOnStart` is false, so the first tour may open on the
   normal menu (Home with HomeEmpty) once the person leaves setup. That is what GWP-800 wants ("only on the normal menu,
   never over setup"). The tour is still held while the person is about to be sent to `/start`. Update the comment
   wording if GWP-800's version mentions "the organization's next step". Expect a small merge in
   `setup.ts`/`setup-hub.test.tsx` with GWP-800, which touches the `holdTourAt` describe block. This card touches the
   `landing` block.
7. Optional, small: in `ws/invalidate.ts`, add `['setup-checklist']` to the `user` case, so another open tab of the same
   person picks up the new `landOnStart` on the event instead of within 60 s.

### 4.7 Docs (builder)

- `docs/ARCHITECTURE.md` line 2487 (Setup hub paragraph): `landOnStart` is now "never shown the setup (per person,
  `users.setup_start_seen_at`, `UserSetupStartSeen`, `PUT /api/setup-checklist/start-seen` sent by `/start`), setup open
  and no project". Add the logo link and the "Go to Home" exit.
- Near line 2479 (the what's-new paragraph): one sentence on the rebuild restore, like the tour's.

## 5. Acceptance criteria to design

| AC | Design |
|---|---|
| A brand-new person with no project is taken to the setup page once | New user: `setup_start_seen_at` NULL, so `landOnStart` true and `RootRedirect` goes to `/start`. `SetupHub` marks it (4.3, 4.6.2). |
| After that, Home with no project shows the empty Home with "Finish setting up" and "Start your first project", no redirect | `landOnStart` false (4.4), so `RootRedirect` renders `Home`. `Home` already renders `FinishSetupCard` and `HomeEmpty` (section 2). |
| The person can leave the setup at any step and reach Home and other pages | Logo link and "Go to Home" in the frame (4.6.3, 4.6.4). The flag was set on arrival, so `/` does not bounce back. The redirect used `replace`, so browser back is not trapped. Deep links were never redirected (RequireAuth). |
| The state survives reload, sign-out and sign-in, and another browser | Server column plus event (4.1-4.3). The rebuild keeps the migration value. |
| "Finish setting up" links back into the setup; "Start your first project" starts project creation | Existing: `FinishSetupCard` has "Continue" to `/start`, and `HomeEmpty` links to `NEW_PROJECT_PATH`. Opening `/start` again later does not re-mark (the flag is already set) and does not re-redirect. |
| People who already have a project see Home as before | `projectDone`, so `landOnStart` was already false for them. Unchanged. The migration marks every existing user as seen. |
| Automated tests cover the first-visit redirect, no redirect later, the empty Home content and the persisted flag | Section 6. |

Requirement 5 (setup complete, no "Finish setting up") is already met by `FinishSetupCardView`. Keep its test.
Requirement 6 (deep links) holds because the only redirect is on `/`.

## 6. Tests

**Server** (`apps/server/test`, unit, vitest with the test DB, as `tour.test.ts`):
- New `setup-start-seen.test.ts`, modelled on `tour.test.ts`:
  - (a) A new user with a fresh org and no project: `GET /api/setup-checklist` gives `hub.landOnStart === true`, and `me.user.setupStartSeen === false`.
  - (b) `PUT /api/setup-checklist/start-seen` returns `hub.landOnStart === false`. Then `GET` gives false, `me` gives true, and a second session (a new sign-in) also gives false.
  - (c) A second PUT appends no second event (count `UserSetupStartSeen` events for the user).
  - (d) The flag of one user does not touch another member of the same org.
  - (e) A rebuild keeps a migration-style value: set the column with SQL and no event, run `rebuildProjections`, and the value is still set. A replayed event wins.
  - (f) A guest or no-org caller gets the `requireOrg` refusal, as in `setup-checklist.test.ts` "needs a signed-in organization member".
- `setup-hub.test.ts`:
  - Fresh facts with `startSeen: true` give `landOnStart` false.
  - Fresh facts without it give true (the existing case keeps passing).
  - All done gives false either way.
- `setup-checklist.test.ts:130`: the Member assertion stays false.
- The migration's "existing users = seen" rule: assert in the rebuild test, or check that a user created before the PUT
  in a world where the test seeds via SQL counts as seen. The migration SQL itself runs in every test DB setup.

**Web** (`apps/web/src/test`, vitest):
- `setup-hub.test.tsx` `landing` block:
  - Keep "sends a new organization from / to /start" (`landOnStart: true`).
  - Add: with `landOnStart: false` and no project, `/` renders the child or Home, not the hub.
- `setup-hub.test.tsx` `the setup hub page`:
  - When the hub says `landOnStart: true`, the page sends exactly one `PUT /api/setup-checklist/start-seen` (extend `mockFetch` to record the method and URL). After that, the cached hub has `landOnStart: false`.
  - With `landOnStart: false`, it sends no PUT.
  - "Go to Home" is shown while setup is open and links to Home.
  - The frame's logo is a link named "Home".
- Leaving mid-way: render a `MemoryRouter` with `/start` (SetupHub) and `/` (RootRedirect with a "home page" child).
  Mock the hub as `landOnStart: true` on the first GET and `false` after the PUT. Click "Go to Home" and expect
  "home page", not the hub.
- `home.test.tsx`:
  - Existing "empty organization: the w-01 card" and "seen by a Member" cases already cover the empty Home content. Keep them.
  - If they render `Home` without `FinishSetupCard` data, add a case with a hub at 1 of 4 that shows `finish-setup-card` together with `home-empty` and the "Start your first project" link.
- `FinishSetupCard` "is gone once the four are done" stays (AC5).
- `holdTourAt` tests need no change from this card.
- `bootstrap-setup.test.tsx` does not use `landOnStart`. Run it as a regression check only.

Run: the full web and server unit suites. Leave E2E to the tester.

## 7. E2E specs that assume the redirect on every visit (tester)

Recorded with `aom e2e-change`. Builders do not edit these.
- `e2e/tests/setup-hub.spec.ts`:
  - Tests 2-5 sign in again and expect `/start`. After this change they land on `/` (Home). Replace the expectation with `page.goto('/start')`, or expect Home and then go to `/start`.
  - Line 157-160: "Home itself sends this organization to /start" becomes: `/` stays on Home and shows `home-empty`, `finish-setup-card` "3 of 4 steps done" and the "Start your first project" link (the new AC2 check).
  - Test 5 line 167: same as tests 2-4.
- `e2e/tests/home.spec.ts`:
  - Test 1 stays (the first visit redirects).
  - Test 2 "/home follows the same landing as /" becomes: `/home` now shows the empty Home: `home-empty`, `finish-setup-card`, "Start your first project", and the URL is not `/start`.
- `e2e/tests/auth.spec.ts:59`: after signing out and back in, the member lands on `/` (Home). Widen the regex to also accept the root (`/\/(start|desk|projects)?$/` or similar).
- Check, no change expected:
  - `tour.spec.ts:49`: first sign-in, still `/start`.
  - `platform.spec.ts:85,152`: first sign-in, still `/start`.
  - `involvement-setup.spec.ts`: explicit `goto('/start')`.
  - `video/getting-started.spec.ts`: via the health line.
- New E2E (tester): sign in as a fresh user and land on `/start`. Click the logo or "Go to Home" and land on Home (empty, Finish card). Reload and stay on Home. Sign in from a new browser context and land on Home.

## 8. Risks

- **R1, cache race:**
  - The problem: `SetupHub` uses the live query (`refetchOnMount: 'always'`). A refetch that started before the PUT
    could write `landOnStart: true` back after the optimistic update. Then the logo goes to `/` and bounces back to `/start`.
  - The fix: `cancelQueries` in `onMutate`, then `setQueryData` from the PUT response. Test it with the "leave mid-way" web test.
- **R2, projection rebuild:** without the `rebuild.ts` restore, every user created before the migration would be
  redirected once after a rebuild. Covered by server test (e).
- **R3, a new org for an existing person:** the flag is per person, as the card says. An existing user who creates or
  joins a second organization with no project is not sent to `/start` by itself. "Finish setting up" on Home and the
  "Setup not finished" health line still lead there. Accepted by the card ("per person").
- **R4, the tour (GWP-800):** after the first setup visit, the first tour can open on Home while setup is still open.
  This is intended (see 4.6.6). The builder works GWP-800 first in the group and should keep `holdTourAt` reading
  `landOnStart` only.
- **Out of scope:** setup steps, project creation, menu colours, "Ask DevOps" and the command palette.
