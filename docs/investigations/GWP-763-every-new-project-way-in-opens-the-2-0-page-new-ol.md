# GWP-763: every "New project" way in opens `/new`; the old form stays behind "Fill in the form yourself"

Base: `aeb0ac9b4` (origin `development`). Repository: GuildwiseHQ (`apps/web`, `apps/server`, help docs, tests).

## 1. Question

The 2.0 page `/new` (one sentence, Ada drafts the plan, with starters and existing code as other ways in) can only be
reached from the empty Projects page. Every other "New project" way in opens the old form at `/projects?new=1`. Point
them all to `/new`, keep the old form behind one plain link "Fill in the form yourself" on `/new`, and make `/new` hold
the owner/admin rule for a member who types the address.

## 2. Findings

### 2.1 Every link to the old form (grep of `/projects?new=1` and `NEW_PROJECT_PATH`)

| Place | Line | Today | Gated for members today? |
|---|---|---|---|
| `apps/web/src/components/shell/Sidebar.tsx` | 172 | `{ to: '/projects?new=1', label: 'New project' }` | yes, `canCreateProject` prop (members get New card) |
| `apps/web/src/components/shell/MobileTabBar.tsx` | 256 | `<Link to="/projects?new=1" data-testid="chooser-new-project">` | yes, `{canCreateProject && ...}` |
| `apps/web/src/components/palette/CommandPalette.tsx` | 163 | `onSelect={go('/projects?new=1')}` | yes, `ctx.canCreateProject` |
| `apps/web/src/components/home/words.ts` | 37-38 | `NEW_PROJECT_PATH = '/projects?new=1'` + "until a dedicated route exists" comment; used only by `home/sections.tsx:274` (`HomeEmpty`) | **no**: `HomeEmpty` shows "Start your first project" to everyone |
| `apps/web/src/pages/Projects.tsx` | 149-155 | header `<Button onClick={() => setOpen(true)}>New project</Button>` (opens the inline dialog) | yes, `canCreate` |
| `apps/web/src/pages/Projects.tsx` | 197-208 | empty state `<ButtonLink to="/new" data-testid="start-first-project">` (already `/new`) | **no**: shown to members too |
| `apps/server/src/queries/setup-hub.ts` | 65 | `HUB_LINKS.project = '/projects?new=1'` | yes: `link: actionable ? HUB_LINKS[id] : null`, actionable = `viewer.manager` |
| `apps/server/src/queries/setup-checklist.ts` | 311, 323, 353 | project step (software), repository step when there is no project yet, project step (business) | yes: `manager && ...` |

Nothing else in `apps/web/src` or `apps/server/src` links to `/projects?new=1`. The only remaining product text is the
comment in `Projects.tsx:131`, which explains the `?new=1` load behaviour (that stays). `e2e/tests/local-code.spec.ts:88`
opens `/projects?new=1` directly to test the old form. That is right and stays.

So two existing ways in are shown to members today: Home's "Start your first project" and the Projects empty state's
"Start your first project". Acceptance criterion 5 ("A member does not see any of these ways in") needs both gated.

### 2.2 `/new` and the role rule

- `pages/new-project/NewProject.tsx` has no role check. Its hooks (`usePlanDraft`, three `useState`) run first, then it
  branches on the draft state.
- The server already refuses members on every write: `commands/project-plan.ts` `assertManager` (`canCreateProject`)
  is called in start, answer, retry, redraft, edit, discard and start-from-plan (403 "only the organization Owner and
  Admins can create projects"). Only `GET /api/project-plan` (the caller's own draft) is open, and a member can never
  have one. So the gap is the web page only: a member sees the form, types a sentence and gets a 403 error box.
- The way the app denies a page to a role: `pages/Ceo.tsx:28-35`:
  `if (role && !manager) return <EmptyState icon={UserCog} title="The CEO page is for Owners and Admins" description="Ask an Owner or Admin of the organization about the CEO." />`.
  `SettingsAda.tsx` does the same with an `EmptyState` (member title, line and a back link). This card follows that pattern.
- Role helpers: `lib/orgRole.ts` has `useActiveOrgRole()` and `useCanManageOrg()` (owner or admin). Use them; no new helper.
- `me` is loaded before any page renders: `RequireAuth` (`components/Layout.tsx`) waits for `useMe()`. In the app the
  role is known when `/new` first renders. `role === null` after that means "no active organization" (a guest), who
  cannot create a project either.
- `/new/:jobId` (`SettingUp.tsx`) shows a setup job that an owner or admin started. A member has no job id to open, and
  the job routes are server-side. It is **out of scope**: no gate is needed there.

### 2.3 The Projects header button

`Projects.tsx` keeps `?new=1`: `useState(() => params.get('new') === '1' && canCreate)` opens the dialog on load. In
the app `me` is already loaded, so `/projects?new=1` from the new link opens the form. Only the header button changes,
to a link to `/new`. The dialog (`NewProjectDialog`, ~line 480 on) is not touched.

Ledger fcf7c081 (GWP-240, point 4) kept this button on the old dialog and left the move to the shell card. This card
is that move, ordered by the owner.

### 2.4 Help text

- `apps/web/src/help/articles/projects.md` line 12 ("Go to **Projects** and click **New project**", then the name/key
  form steps), line 27 ("With no projects yet ... or open `/new`") and line 36 ("The **New project** button and dialog
  above work as before": no longer true).
- `apps/web/src/help/articles/getting-started.md` line 20 ("on **Projects**, **New project** with a name and a short key").
- `apps/web/src/help/page-help-content.ts`: `'/projects'` control "New project" ("Create a project with a name, a key and a
  workflow") and `'/new'` (no control for the new link).
- `apps/server/src/assistant/pack/topics/projects.md` and `topics/getting-started.md` are **generated** from the help
  articles (`apps/server/src/assistant/pack-builder.ts`). `apps/server/test/assistant-pack.test.ts` fails when the committed
  copy is stale. Do not hand-edit them: regenerate with `pnpm --filter @aom/server assistant:pack`.
- `whats-new.md` entries stay as they are.

### 2.5 Tests that will break (all must be updated by the builder, except the e2e specs)

Unit, the old address:
- `apps/web/src/test/nav-shell.test.tsx:219`, `palette.test.tsx:222`, `home.test.tsx:127`, `mobile-shell.test.tsx:194`
- `apps/server/test/setup-hub.test.ts:79`, `setup-checklist.test.ts:33`, `:132` (and check every `'/projects?new=1'`
  in these two files for the repository step when there is no project)

Unit, clicking the Projects header **button** `'New project'` to open the dialog (it becomes a link to `/new`):
- `business-mode-projects.test.tsx:75`, `office-refusals.test.tsx:181,193`, `project-ranking.test.tsx:261,285`,
  `commit-as-up-front.test.tsx:74,95`.
  Change: mount Projects at `MemoryRouter initialEntries={['/projects?new=1']}` and **seed `me` in the query cache before
  render** (`qc.setQueryData(meKey, me)`, as `industry-bundles.test.tsx` and `business-terms-walk.test.tsx` do). The
  `useState` initialiser reads `canCreate` on the first render, and in these tests `me` arrives by async fetch, so
  without the seed the dialog stays closed. RequireAuth gives the same guarantee in the app. Do **not** change
  `Projects.tsx` to make these tests pass.

Unit, the `/new` page tests mock `/api/auth/me` with nothing usable: `new-project-plan.test.tsx` (falls to `json({})`)
and `bring-in-existing-code.test.tsx:124` (`{ user: { id } }`, no `activeOrg`). After the gate these render the denial.
Give both an owner `me` (a full `MeResponse` with `activeOrg: { ..., role: 'owner' }`, like `project-ranking.test.tsx`'s
`me(role)`), or seed it with `setQueryData(meKey, ...)`.

E2E (tester only; recorded with `aom e2e-change`):
- `e2e/tests/setup-hub.spec.ts:55,66-67` (already recorded by planning)
- `e2e/tests/org-designer.spec.ts:391`, `project-plan.spec.ts:508-510`, `guide-screenshots.spec.ts:2424`: they click the
  header button and expect the dialog. Open `/projects?new=1` instead (or go `/new` and click "Fill in the form yourself").
- `e2e/tests/org-members.spec.ts:44`: asserts `button 'New project'` count 0 for a member. That still passes, but only
  trivially, now that the owner's control is a link. Assert `link 'New project'` count 0 as well, and add a `/new`
  denial check.

## 3. Options

**Where to gate `/new`.**
- (A) A wrapper: `NewProject` checks the role and renders the existing flow (renamed `PlanFlow`) only for owner/admin.
  The draft query never runs for a member, the Rules of Hooks are safe, and there is one return point.
- (B) An early return inside today's `NewProject` after its hooks. It works, but `usePlanDraft` still fetches for a
  member, and the check sits between hook calls and render branches.
- (C) A route-level guard in `router.tsx`. The app has no such guard component (`RequireAuth` is auth only). It would be
  a new pattern, which the constraint "no new check" argues against.

Recommendation: **(A)**.

**Where the "Fill in the form yourself" link sits.**
- (A) In the page frame of `NewProject`, under `{body}`, so it is on every state of `/new` (describe, plan, question,
  failed, waiting, starter pick, bring in). One link, always reachable.
- (B) Only in the Describe step. Then an owner with an open draft would never see it.

Recommendation: **(A)**. The old form does not touch the draft, so leaving through it is safe.

**What a member sees on the empty Home / empty Projects.** Hide the "Start your first project" action for non-managers.
Keep the card's heading and text. No new words are needed: `EmptyState.action` is optional.

## 4. Design

### 4.1 Web

1. `components/home/words.ts`: `export const NEW_PROJECT_PATH = '/new';` with the comment reworded to
   `/** Where every "New project" way in goes: the 2.0 page (a project from one sentence). */`. Then use
   `NEW_PROJECT_PATH` in Sidebar, MobileTabBar, CommandPalette and the Projects header and empty state, so there is one
   constant. If importing a `home/` constant into the shell or palette feels wrong, a literal `'/new'` is fine too: the
   router already uses it as a literal. The builder decides, but should be consistent.
2. `components/shell/Sidebar.tsx:172`: `to: NEW_PROJECT_PATH`.
3. `components/shell/MobileTabBar.tsx:256`: `to={NEW_PROJECT_PATH}`.
4. `components/palette/CommandPalette.tsx:163`: `go(NEW_PROJECT_PATH)`.
5. `components/home/sections.tsx` `HomeEmpty`: render the `<Link>` only when `useCanManageOrg()` is true.
6. `pages/Projects.tsx`:
   - header: `canCreate && <ButtonLink to="/new" variant="primary" data-testid="projects-new">New project</ButtonLink>`
     (`ButtonLink` is already imported).
   - empty state: `action={canCreate ? <ButtonLink to="/new" ...>{W_EMPTY_ACTION}</ButtonLink> : undefined}`.
   - comment at :131: "`/projects?new=1` ("Fill in the form yourself" on /new) opens the New project form."
   - Nothing else changes. The `open` state, `setOpen`, `?new=1` and the dialog stay as they are.
7. `pages/new-project/words.ts`: add, in the undrawn-words block at the end (ledger fcf7c081 rule):
   ```ts
   export const W_FILL_FORM = 'Fill in the form yourself';
   export const W_MEMBER_TITLE = 'Starting a project is for Owners and Admins';
   export const W_MEMBER_LINE = 'Ask an Owner or Admin of the organization to start one.';
   ```
8. `pages/new-project/NewProject.tsx`:
   ```tsx
   export function NewProject() {
     const role = useActiveOrgRole();
     const manager = useCanManageOrg();
     if (!manager)
       return (
         <EmptyState icon={FolderLock /* or FolderKanban */} title={W_MEMBER_TITLE} description={W_MEMBER_LINE}
           data-testid="new-project-denied" />
       );
     return <PlanFlow />;
   }
   function PlanFlow() { /* today's NewProject body, unchanged */ }
   ```
   `role` is shown only for clarity: `manager` is enough because `me` is loaded under RequireAuth. A guest (null role)
   also gets the denial. `EmptyState` accepts `data-testid` (checked).
   In the frame of `PlanFlow`, under `{body}`:
   ```tsx
   <p className="text-sm text-muted">
     <Link to="/projects?new=1" className="text-brand-text underline-offset-2 hover:underline" data-testid="plan-fill-form">
       {W_FILL_FORM}
     </Link>
   </p>
   ```
   Use a plain `Link` (not a ButtonLink): the card says "one plain link". The class is the one Login's "Forgot
   password" link uses (`pages/Login.tsx:284`).
   `Navigate` on `state === 'started'` returns early before the frame. That is fine: the page leaves.
9. Help (`page-help-content.ts`):
   - `'/projects'` control `New project`: "Opens the page where you describe the project in one sentence and Ada drafts
     the plan. To fill in the name, key and workflow yourself, click Fill in the form yourself there. Available to the
     Owner and Admins."
   - `'/new'`: add a control `{ name: 'Fill in the form yourself', text: 'Opens the New project form: a name, a key and a workflow, with or without a repository.' }`.

### 4.2 Server

- `queries/setup-hub.ts:65`: `project: '/new'`.
- `queries/setup-checklist.ts:311, 323, 353`: `'/new'`. On line 323 (the repository step with no project yet) `/new` is
  right too: the 2.0 page asks where the code lives.
- No API change. `commands/project-plan.ts` already refuses members (no change).

### 4.3 Docs

- `help/articles/projects.md`:
  - `## Creating a project`, step 1: "Click **New project** (on **Projects**, in the sidebar, the command palette or the
    plus on a phone; Owner and Admin only). It opens the page where you describe the project in one sentence (see
    [A project from one sentence](#from-one-sentence)). To fill in a form instead, click **Fill in the form yourself**
    at the bottom of that page." Then steps 2-4 describe the form as today.
  - line 27: "**New project** and **Start your first project** open it (Owner and Admin only); a Member who opens `/new`
    is told it is for Owners and Admins."
  - line 36: replace "The **New project** button and dialog above work as before." with "**Fill in the form yourself**
    opens the form described above."
- `help/articles/getting-started.md:20`: "**Create a project:** **New project** opens the page where you describe it in
  one sentence and Ada drafts the plan; **Fill in the form yourself** there opens the form with a name and a short key."
- Regenerate the assistant pack: `pnpm --filter @aom/server assistant:pack`, then commit `pack/index.md` and
  `pack/topics/*.md` as they come out.

## 5. Acceptance criteria to design

| AC | How it is met | Evidence |
|---|---|---|
| 1. Each way in opens `/new` (computer) | 4.1 items 1-6, 4.2 | unit: nav-shell, palette, home, projects header test (new: `projects-new` link href `/new`), setup-hub, setup-checklist; browser check by the tester |
| 2. Same on a phone | MobileTabBar item 3; the setup hub is the same server link | unit: mobile-shell; browser check by the tester |
| 3. No other link to `/projects?new=1` | grep in 2.1; only `plan-fill-form` remains in product code | the handoff repeats the grep |
| 4. "Fill in the form yourself" opens the old form, which works as before | item 8 frame link; the dialog is not touched | new unit test in new-project-plan: the link href is `/projects?new=1` in the describe and plan states; old-form tests (business-mode, office-refusals, ranking, commit-as) still pass via `?new=1`; e2e `local-code.spec.ts` (no repository) unchanged |
| 5. Members do not see the ways in; `/new` refuses | existing gates + item 5 (Home) + item 6 (empty state) + item 8 | new unit: `/new` as member shows `new-project-denied` and no `plan-sentence`, and no `/api/project-plan` request; home member: no "Start your first project" link; projects empty as member: no `start-first-project`. Server 403 already covered |
| 6. E2E setup page -> project step -> `/new` | tester (new spec, plus the recorded setup-hub.spec change) | tester |
| 7. Help text updated | 4.3, page help 4.1 item 9, pack regenerated | `assistant-pack.test.ts` passes; `help.test.tsx` passes |
| 8. Existing unit tests updated and passing | 2.5 list | builder runs web and server unit suites |

## 6. Risks and traps

- **Hidden test breakage**: four web test files click the header button to open the dialog (2.5). Switch them to
  `?new=1` and seed `me`. Do not change Projects' `useState` initialiser.
- **`/new` tests and `me`**: `new-project-plan.test.tsx` and `bring-in-existing-code.test.tsx` need an owner `me`, or
  every case renders the denial.
- **Generated pack**: never hand-edit `apps/server/src/assistant/pack/**`. Regenerate it after the help article edits.
- **Rules of Hooks**: do not put the role return between `NewProject`'s existing hooks; use the wrapper.
- **GWP-764** (same group, next) changes `components/setup/hubCopy.ts`, `SettingsSections.tsx`, `ai-capacity/words.ts`
  and `device-words.ts`. None of those is touched here. Do not change those five texts on this card.
- **Real-browser acceptance**: per ledger 33af3ff1 / 42c14180, the browser e2e is not a merge gate when Playwright
  cannot run in the shift. The builder covers it with unit tests and the tester runs the browser checks.
