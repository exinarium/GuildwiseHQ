# A project whose setup stopped has no way back into the setup

## Question

When a project's setup (bootstrap) job is not done (running, waiting on the person, or failed), the only way back into the setup wizard (`/new/<jobId>`) is the card on Home. The project list, every project page and the new-project flow show an ordinary project. How do we offer the way back everywhere, reuse the existing card and data, and enforce "only the starter or a manager may continue" on the server?

## Findings

- `apps/web/src/components/bootstrap/BootstrapProgressCard.tsx`: `BootstrapProgressCard` (fetches `useOpenBootstrapJobs`, one view per job) and `BootstrapProgressCardView` (one job, `null` when done, the failed step as "`<title>` needs you", Continue as `ButtonLink` to `/new/<id>`). Only `pages/Home.tsx` uses it.
- `apps/web/src/api/queries/bootstrap.ts`: `useOpenBootstrapJobs` is `GET /api/bootstrap-jobs`, key `OPEN_BOOTSTRAP_KEY`, polled every 5 s, always enabled.
- `apps/server/src/routes/bootstrap.ts` `GET /api/bootstrap-jobs` returns full DTOs only for jobs the viewer **started**, or every open job of the org for an org **manager** (`isOrgManager`, i.e. Owner/Admin). Other project members get nothing, so today the client cannot show them "Setting up". The job read and step actions (`own()`) use the same rule and answer 404 to anyone else.
- `bootstrap_jobs` (migration 3052) has `project_id UNIQUE`, `started_by` and a projected `state` (`running|failed|done`, kept in sync by `projections/bootstrap.ts` using `jobStateOf`), with a partial index on open jobs. `bootstrap_steps.waiting_on_desk` tells whether a running step waits on a Desk answer. Reading "is there an open job for these projects" is one cheap query.
- Project list: `GET /api/projects` → `listProjects` (`apps/server/src/queries/misc.ts:200`) returns `ProjectDto[]` for the viewer's project memberships. It already loads extra data per request (budgets, card counts). The web reads it with `useProjects()` (key `['projects']`, default staleTime 15 s, refetch on focus). It is also what the shell (`useCurrentProject`) and the new-project plan (`PlanView`) already load.
- There is **no shared project layout**. Every project page is a flat route under `RequireAuth` → `AppShell` (`apps/web/src/router.tsx:170-194`): `/p/:projectKey`, `/p/:projectKey/board`, `/stack`, `/where-it-runs`, `/archive`, `/backlog`, `/pull-requests…`, `/research`, `/phases/:number`, `/environments`. Project settings is `/projects/:id/settings` (by id, not key). The one place that wraps all of them is `AppShell`'s `<main>`, where `OrgBanner` already renders above `<Outlet />` (`apps/web/src/components/shell/AppShell.tsx:423-431`). The shell already has the project list (`useCurrentProject()` → `projects`).
- Project list UI: `pages/Projects.tsx` shows the organization's own projects with `ProjectRankList` and projects shared from other organizations with the local `ProjectCard`. Both need the status.
- New project: `/new` drafts a plan and `PlanView` (`pages/new-project/PlanView.tsx`) shows and edits its `name`, then Start. The "Fill in the form yourself" dialog (`NewProjectDialog` in `pages/Projects.tsx`) has its own name field. The key of a project being set up is already taken, so `checkPlan` already refuses the same key. Nothing offers the open job.
- Bootstrap events are not mapped in `apps/web/src/ws/invalidate.ts`, so freshness comes from polling and the normal refetch.

## Options

**A. Client only: filter `useOpenBootstrapJobs` by `projectId`.** This is enough for starters and managers, but it cannot meet AC4: other members get an empty list and would see nothing at all, not "Setting up". It also adds a 5 s poll to every project page for every viewer, including people who get nothing back (AC6).

**B. Widen `GET /api/bootstrap-jobs` with stub entries (projectId only) for other members.** This changes the array Home maps over. Home would need a filter, which breaks "Home unchanged", and the poll still runs for everyone.

**C. (Recommended) One extended server response: an optional `setup` on `ProjectDto` from `GET /api/projects`, plus the existing open-jobs query for step detail, enabled only when it applies.**
- The server decides what each viewer may see. A project with an open job carries `setup: {}` for everyone. For the starter and managers it also carries `jobId` and `needsYou`. The job id and step detail are never sent to anyone else.
- The list needs no extra request: it is already loaded, one request for all projects.
- Project pages and the new-project offer reuse `useOpenBootstrapJobs`, and only when some project in the list has `setup.jobId`. Only people the server already allows make the request, so it cannot fail for others. Projects without a job make no new request (AC6).
- Home is untouched: same hook, same key. The new `enabled` flag defaults to on.

## Recommendation / design

### 1. Shared (`packages/shared`)

`src/api/projects.ts`, `ProjectDtoSchema`, add:

```ts
/**
 * The project's setup job while it is not done (absent otherwise). `jobId` and `needsYou` only for whoever may
 * continue it (its starter and the organization's Owner and Admins); everyone else gets an empty object.
 */
setup: z.object({ jobId: z.uuid().optional(), needsYou: z.boolean().optional() }).optional(),
```

`src/bootstrap/words.ts`, add to `BOOTSTRAP_WORDS` (exact wording from the card):

```ts
settingUp: 'Setting up',
setupNeedsYou: 'Setup needs you',
continueSetup: 'Continue the setup',
```

(`homeContinue` 'Continue' already exists. GWP-933 also edits this file: keep the additions together at the end of the object so a merge is trivial.)

### 2. Server (`apps/server/src/queries/misc.ts`, `listProjects`)

After the card counts, make one query for all listed projects:

```sql
SELECT j.id, j.project_id, j.org_id, j.started_by, j.state,
       EXISTS (SELECT 1 FROM bootstrap_steps s
                WHERE s.job_id = j.id AND s.state = 'running' AND COALESCE(s.waiting_on_desk, 0) > 0) AS desk_wait
  FROM bootstrap_jobs j
 WHERE j.project_id = ANY($1::uuid[]) AND j.state <> 'done'
```

May continue = `started_by === userId || isOrgManager({ orgRole })`. Use the same rule as `routes/bootstrap.ts`. Get the org role with `orgRoleOf(ctx.pool, userId, orgId)`, once per org (cache it in a Map the way `budgetsFor` does). Then set:

```ts
...(job ? { setup: may ? { jobId: job.id, needsYou: job.state === 'failed' || job.desk_wait } : {} } : {})
```

Optional cleanup: move the "may continue" rule into a small helper (for example `canContinueJob(job, userId, manager)` in `apps/server/src/bootstrap/`) and use it in both `own()`/`GET /api/bootstrap-jobs` and `listProjects`, so the rule has one source. Do not change what the bootstrap routes return. `getProjectDetail` stays as it is (the UI reads `setup` from the list only).

### 3. Web data (`apps/web/src/api/queries/bootstrap.ts`)

- `useOpenBootstrapJobs(opts?: { enabled?: boolean })` passes `enabled: opts?.enabled ?? true`. Same key and interval. Home calls it without arguments, so nothing changes there.
- New hook `useProjectSetups(projects: readonly ProjectDto[])` returns `(p: ProjectDto) => ProjectSetup | null`:

```ts
export type ProjectSetup =
  | { canContinue: false }
  | { canContinue: true; jobId: string; needsYou: boolean; job?: BootstrapJobDto };

export function useProjectSetups(projects: readonly ProjectDto[]) {
  const qc = useQueryClient();
  const mine = projects.some((p) => p.setup?.jobId);
  const open = useOpenBootstrapJobs({ enabled: mine });
  const byProject = new Map((open.data ?? []).map((j) => [j.projectId, j]));
  // the job finished (or started) since the project list was read: refresh both once
  const stale = mine && open.isSuccess && projects.some((p) => p.setup?.jobId && !byProject.has(p.id));
  useEffect(() => {
    if (!stale) return;
    qc.invalidateQueries({ queryKey: ['projects'] });
    qc.invalidateQueries({ queryKey: OPEN_BOOTSTRAP_KEY });
  }, [stale, qc]);
  return (p: ProjectDto): ProjectSetup | null => {
    const s = p.setup;
    if (!s) return null;
    if (!s.jobId) return { canContinue: false };
    const job = byProject.get(p.id);
    if (open.isSuccess && !job) return null; // done since the list was read: gone at once
    return {
      canContinue: true,
      jobId: s.jobId,
      needsYou: job ? job.state === 'failed' || job.steps.some((st) => !!st.needsYou) : !!s.needsYou,
      ...(job ? { job } : {}),
    };
  };
}
```

Freshness (AC3): for starters and managers the 5 s open-jobs poll removes the card and the list status as soon as the job is done, and `['projects']` is then refreshed. For other members the projects query refreshes on navigation and focus (staleTime 15 s), and card events (the handover step creates cards) already invalidate `['projects']`. That matches the card's "normal navigation/refetch".

### 4. The card (`apps/web/src/components/bootstrap/BootstrapProgressCard.tsx`)

- Keep `BootstrapProgressCard` and `BootstrapProgressCardView` exactly as they are (Home and the existing tests).
- Move the section's class string into a `const CARD = '…'` and add a minimal sibling in the same file for people who may not continue. It has no button, no link, no step detail and no project name beyond the page:

```tsx
export function BootstrapSettingUpNotice({ className }: { className?: string }) {
  return (
    <section aria-label={BOOTSTRAP_WORDS.settingUp} data-testid="bootstrap-setting-up" className={cx(CARD, className)}>
      <p className="font-semibold text-fg">{BOOTSTRAP_WORDS.settingUp}</p>
    </section>
  );
}
```

- New `ProjectSetupBanner` (same folder, for example `ProjectSetupBanner.tsx`), rendered in `AppShell` inside the padded content div, directly above `<Outlet />`:

```tsx
{me.data && <ProjectSetupBanner projects={projects} className="mb-4" />}
```

  It finds the project from the URL only, with **no** fallback to the last project (do not use `pickCurrentProject`): `matchPath('/p/:key/*', pathname)` by key, else `matchPath('/projects/:id/settings', pathname)` by id. It then calls `useProjectSetups([project])` (pass the one project so the poll only runs when this project has a job for the viewer). The result is one of:
  - `null` → nothing;
  - `canContinue: false` → `<BootstrapSettingUpNotice />`;
  - `canContinue: true` with `job` → `<BootstrapProgressCardView job={job} />` (the same card as Home: name, the step that needs the person or the progress count, Continue → `/new/<jobId>`);
  - `canContinue: true` while the job is still loading → nothing. The poll fills it within a moment, and this avoids a flash of a second card design.

  `/`, `/new/:jobId` and every non-project route match neither pattern, so Home shows no second card and the wizard page gets no card about itself.

### 5. Project list (`ProjectRankList.tsx`, `Projects.tsx` `ProjectCard`)

New small component `ProjectSetupStatus({ setup, projectKey })` (in `components/bootstrap/`):
- `canContinue` → `<Link to={`/new/${jobId}`} data-testid={`project-setup-${key}`}>` around `<Badge tone={needsYou ? 'amber' : 'blue'}>{needsYou ? setupNeedsYou : settingUp}</Badge>`, with a focus ring and an `aria-label` like "Setup needs you: continue the setup of <name>";
- not `canContinue` → `<Badge tone="neutral" data-testid={`project-setup-${key}`}>Setting up</Badge>`, with no link.

`Projects` calls `const setupOf = useProjectSetups(projects.data ?? [])` once and passes `setupOf` (or a `setup` per row) into `ProjectRankList` and `ProjectCard`. This is one request for the whole list; never one request per row. Place the status in the meta line next to `<PausedBadge>`. In `ProjectCard` the name link covers the card (`after:absolute after:inset-0`), so the status link needs `relative z-10`, like the settings link there. Badges use theme tones, so light and dark both work. The meta line already wraps (`flex-wrap`), so 375 px is fine.

Add an optional prop to `ProjectRankList` (`setupOf?: (p) => ProjectSetup | null`) so its existing tests and callers are unaffected.

### 6. New-project offer

New component `ContinueSetupOffer({ name })` (in `components/bootstrap/`). It reads `useProjects()` and `useProjectSetups`, and looks for a project whose `name.trim().toLowerCase()` equals the given name and whose setup has `canContinue`. If it finds one it renders:

```tsx
<Callout tone="info" data-testid="continue-setup-offer" title={`${p.name} is still being set up`}
  actions={<ButtonLink to={`/new/${s.jobId}`} variant="primary">{BOOTSTRAP_WORDS.continueSetup}</ButtonLink>} />
```

(The title sentence is new. Keep it in the words file next to the others, for example `continueSetupTitle: (name) => \`${name} is still being set up\``.) It renders nothing otherwise, including for people who may not continue, because their `setup` has no `jobId`.

Use it in:
- `PlanView`, directly under the heading (it must be seen first), with `name={local.name}` so it follows edits. Start stays as it is: the existing key checks still decide whether a second project can be created.
- `NewProjectDialog` in `Projects.tsx`, above the name field's help, with `name={name}`.

### Files to change

| File | Change |
|---|---|
| `packages/shared/src/api/projects.ts` | optional `setup` on `ProjectDtoSchema` |
| `packages/shared/src/bootstrap/words.ts` | `settingUp`, `setupNeedsYou`, `continueSetup`, `continueSetupTitle` |
| `apps/server/src/queries/misc.ts` | `listProjects` adds `setup` (one query, role per org) |
| `apps/server/src/routes/bootstrap.ts` (optional) | share the may-continue rule |
| `apps/web/src/api/queries/bootstrap.ts` | `enabled` option, `useProjectSetups`, `ProjectSetup` |
| `apps/web/src/components/bootstrap/BootstrapProgressCard.tsx` | `BootstrapSettingUpNotice`, shared class |
| `apps/web/src/components/bootstrap/ProjectSetupBanner.tsx` (new) | banner for project pages; `ProjectSetupStatus`; `ContinueSetupOffer` (one file or three) |
| `apps/web/src/components/shell/AppShell.tsx` | render the banner above `<Outlet />` |
| `apps/web/src/components/ProjectRankList.tsx`, `apps/web/src/pages/Projects.tsx` | list status, dialog offer |
| `apps/web/src/pages/new-project/PlanView.tsx` | the offer |

No migration, no new job states, no change to the engine, and the bootstrap routes' output stays the same.

## Risks

- **Wrong project on non-project pages.** Showing the banner from `pickCurrentProject` would put it on every page (it falls back to the last project). Match the URL only.
- **Leaking the job id.** The server must send `{}` to other members and never `jobId`/`needsYou`. Cover this with a server test.
- **Poll cost.** The open-jobs query must stay disabled unless some listed project has `setup.jobId`. Otherwise every page polls every 5 s for everyone.
- **Invalidation loop.** The `stale` effect only fires when `stale` changes, so a short mismatch between the two queries settles after one refetch. Do not invalidate on every render.
- **Board page height.** The banner adds about 100 px above the board on project pages while setup is open. That is intended and temporary.
- **Words file.** GWP-933 also edits `words.ts`. The additions are separate keys, so a merge keeps both.

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| Card on board, overview, settings, environments with the step and Continue → `/new/<jobId>` | `ProjectSetupBanner` in `AppShell` (every `/p/:key/*` route and `/projects/:id/settings`) rendering `BootstrapProgressCardView` |
| List shows 'Setup needs you' / 'Setting up' with a link for allowed people | `setup.needsYou` from the server and the live job; `ProjectSetupStatus` in `ProjectRankList` and `ProjectCard` |
| Card and status disappear when done | open-jobs poll (5 s) + `useProjectSetups` hides a missing job at once and refreshes `['projects']`; other members on the normal refetch |
| Others see only 'Setting up', no button and no link | server sends `setup: {}` without `jobId`; `BootstrapSettingUpNotice` and the plain badge |
| New project with the same name offers 'Continue the setup' | `ContinueSetupOffer` in `PlanView` and `NewProjectDialog` |
| Projects without a job unchanged, no failing requests | `setup` absent → nothing rendered; open-jobs query disabled |
| Home unchanged | `BootstrapProgressCard` untouched; the hook's default is still enabled |
| 375 / 1280 px, light/dark | existing card classes (`flex-wrap`, `min-w-[min(100%,14rem)]`), `Badge` tones, `Callout` |
| Tests pass | see the test plan below |

## Test plan for the builder

Web, new file `apps/web/src/test/project-setup.test.tsx` (Vitest + Testing Library, fetch mocked like `bootstrap-setup.test.tsx`; build `ProjectDto` fixtures like `project-ranking.test.tsx`):
1. Failed at the repository step (`setup: { jobId, needsYou: true }`, open job with `repository` failed): the banner on `/p/SALON/board` and on `/projects/<id>/settings` shows "… needs you" and Continue with `href="/new/<jobId>"`. The list row shows 'Setup needs you' linking to `/new/<jobId>`.
2. Running: the card shows "n of 8 steps done" and Continue; the list shows 'Setting up' with a link.
3. Done: the project has `setup` but the open jobs come back empty → no card and no list status, and `['projects']` is invalidated. The project has no `setup` → nothing.
4. No rights (`setup: {}`): only the text 'Setting up' in the banner and the list; no link, no button, no `/new/` href anywhere. Assert `GET /bootstrap-jobs` was **not** called.
5. Offer: `ContinueSetupOffer name="salon "` (case and spaces) shows 'Continue the setup' → `/new/<jobId>`; another name shows nothing; `setup: {}` shows nothing.
6. No job: banner, list and offer render nothing, and no `/bootstrap-jobs` request is made.
7. Non-project route (`/`, `/new/<jobId>`): no banner even when the last project has a job.

Server, in `apps/server/test/bootstrap.test.ts` (needs the test database, like the rest of that file): after a job starts, `GET /api/projects` gives the owner `setup.jobId`, with `needsYou` true once a step failed. A project member who is neither starter nor manager gets `setup: {}` without `jobId`. After the job is done there is no `setup`.

Regression: `bootstrap-setup.test.tsx`, `home.test.tsx`, `project-ranking.test.tsx`, `project-page.test.tsx`, `new-project-plan.test.tsx` unchanged and passing.

Browser test (for the tester, a new test next to `e2e/tests/bootstrap.spec.ts:163`, "the job waits at the repository step"): from `/projects` the row shows 'Setup needs you' or 'Setting up'. Open the project: the setup card is on the board. Continue leads to `/new/<jobId>` (`SETUP_URL`).

Manual: banner and list status at 375 and 1280 px, light and dark; Home card unchanged.
