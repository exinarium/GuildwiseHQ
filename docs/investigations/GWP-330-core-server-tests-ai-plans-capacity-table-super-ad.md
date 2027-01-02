# Two failing AI plan capacity server tests: the super admin refusal and another member's computer

## The question

Two cases in `apps/server/test/ai-plans.test.ts` fail in "Server tests (Postgres 18)" on development `26b946bfe`:

1. `the capacity table › refuses anyone but the super admin, and bad numbers`
2. `the organization's agents at once › counts another member's computer but does not list its accounts` (the org state is `none`, but the test expects `known`, 3 seats)

For each one: is the code wrong or the test? What is the fix?

**Short answer: in both cases the test is wrong and the code is right.** Both tests arrived in the same change
(`33a1f9b81`, 17 Dec, "Serve the AI plan capacity…"), and neither has ever passed. No product code changes.

## Findings

### 1. The super admin refusal: the test is wrong (it expects 403/401, the platform rule is 404)

The test expects:

| Request | Test expects | Server answers |
| --- | --- | --- |
| `PUT /api/platform/ai-plans/claude_pro` as the org owner | 403 | **404** |
| the same as a project member | 403 | **404** |
| the same with no cookie | 401 | **404** |
| `GET /api/platform/ai-plans` as the org owner | 403 | **404** |
| bad numbers / unknown plan as the super admin | 400 | 400 (schema validation, unchanged) |

Both routes (`apps/server/src/routes/ai-capacity.ts`) call `requireSuperAdmin`, and both did from the first commit
(`git show 33a1f9b81:apps/server/src/routes/ai-capacity.ts`). `requireSuperAdmin` (`apps/server/src/auth/guards.ts:63`)
turns a missing session (401) and any session that is not a super admin into `notFound()`. Its doc comment says:
"Super admin session or 404: the platform routes do not advertise themselves to anyone else." This rule dates from
October (`eb714aa37`/`23398ee81`). The 17 Nov hardening (`f2a76a56f`) kept it and added a step-up for writes.

Every other platform suite checks this same rule with 404, signed in or not: `blocklist.test.ts:60`,
`blog.test.ts:64`, `blog-manual.test.ts:226-230` (anonymous, plain user and API key, on POST and PUT),
`installer.test.ts:65` (anonymous), `invitations.test.ts:219`, `login-lockout.test.ts:321`,
`inbound-mail.test.ts:683`, `platform-team-policy.test.ts:169-171`. The design report for the feature
(`docs/investigations/GWP-263-…md:499`, "a member, an org owner and a signed-out request → 403/401") asked for
status codes the platform guard has never given. The test copied that mistake.

**Verdict: test wrong.** The access rule still holds: only the super admin can read or edit the table. Anyone else
gets the platform's "not found" answer, and nothing is written (the test's `platform_settings` row check stays). Moving the
expected status from 403/401 to 404 checks the *stricter*, documented rule, so the test is not loosened. Changing the
guard to answer 403 would weaken the platform (it would reveal that the route exists) and would break about ten
other suites.

### 2. Another member's computer: the test fixture is wrong (the viewer is not a member of that organization)

The test reports a Claude Max 5x account on the owner's computer, then calls `addMember(w, 'aip3')`, then
`GET /api/ai-capacity` with the new user's cookie.

- `addMember` (`apps/server/test/helpers/members.ts:11`) creates a user with `t.userSession`. That user gets their
  **own** organization (`createUser`, `helpers/app.ts:123`: an org with id = user id, the user its Owner). The helper
  then **shares the project** with them (`POST /api/projects/:id/members` + `accept`) and pairs a workstation
  for them. A project share makes the user a project guest. It does **not** make them a member of the owner's
  organization (`org_members`).
- `GET /api/ai-capacity` resolves the org with `requireOrg` → `resolveOrgId` (`auth/org-context.ts:106`). Without an
  `X-AOM-Org` header it takes the session's org, then the user's last org, then their oldest membership. For this user
  that is **their own organization**.
- `aiCapacityForOrg(ctx, user, ownOrg)` lists the active workstations that serve *that* org (`wsServesOrgSql`). Only the
  user's own paired box serves it. Its runner never connected, so it has no runtimes, `capacityInputsOf` yields
  nothing and `aiCapacityOf` returns `{ state: 'none' }`. That is the observed failure, and it is correct.
- The owner's computer serves the owner's org (that is why the owner's own view gives `known` in the other tests).
  It does not, and must not, serve the guest's personal org (`fit.ts:5-11`: "membership alone never makes a
  workstation work for an organization", and a project share is not even membership).

The calculation already does what the test's title describes. `aiCapacityForOrg` counts *every* workstation that serves
the org and only marks `mine` for the viewer's own (`queries/ai-capacity.ts:34-38`). `aiCapacityOf` adds every usable
account to `found` but lists only `mine` (`packages/shared/src/ai-plans/index.ts`). The test never puts the viewer
in the organization it means to look at.

**Verdict: test (fixture) wrong.** No sign that the intended rule changed. The rule holds, and the test only
needs to set it up: the viewer must be a **member of the owner's organization** and must look at that organization.

## Options compared

| Failure | Option | Verdict |
| --- | --- | --- |
| 1 | A. Change the test to 404 for owner, member and no cookie | **Chosen.** Matches the platform rule and all sibling suites. |
| 1 | B. Make `requireSuperAdmin` (or this route) answer 403/401 | Rejected. Reveals platform routes, breaks the 17 Nov hardening and about 10 suites. |
| 2 | A. Make the viewer an org member (`w.t.addOrgMember(w.owner.id, m.id, 'member')`) and send `x-aom-org: w.owner.id` | **Chosen.** Tests exactly the rule in the title, with the same assertions. |
| 2 | B. Count computers of orgs where the viewer only has a project share | Rejected. Leaks another org's capacity to a guest's personal org, against `wsServesOrgSql`. |
| 2 | C. Make `addMember` add org membership | Rejected. The helper is shared by many suites that rely on a guest, not a member. |

## Design (what the builder changes)

Only `apps/server/test/ai-plans.test.ts`. There are two commits, one per failure (the card asks for one commit per fix).
No product code, no shared package, no web change, and the response shape is untouched.

### Commit 1: the platform table answers 404 to anyone but the super admin

In `refuses anyone but the super admin, and bad numbers` (line ~109):

```ts
await setCap('claude_pro', 7, w.owner.cookie, 404);
await setCap('claude_pro', 7, m.cookie, 404);
expect(
  (await w.t.req('PUT', '/api/platform/ai-plans/claude_pro', { body: { agentsAtOnce: 7 } })).status,
).toBe(404);
expect((await w.t.req('GET', '/api/platform/ai-plans', { cookie: w.owner.cookie })).status).toBe(404);
// the 400 checks and the "nothing written" check stay as they are
```

Keep every check, including `platform_settings` staying empty. Use exact `toBe(404)`, never `[401, 404]`.
Optionally, a one-line comment can name the rule ("platform routes do not advertise themselves").

### Commit 2: the viewer is a member of the owner's organization

In `counts another member's computer but does not list its accounts` (line ~160):

```ts
await report(claude([claudeAcct('main', { planFacts: { tier: 'default_claude_max_5x' } })]));
const m = await addMember(w, 'aip3');
await w.t.addOrgMember(w.owner.id, m.id, 'member'); // the world's org id is the owner's user id
const c = await ok<any>(
  w.t.req('GET', '/api/ai-capacity', { cookie: m.cookie, headers: { 'x-aom-org': w.owner.id } }),
);
expect(c.org).toEqual({ state: 'known', seats: 3, label: 'Claude' });
expect(c.accounts).toEqual([]);
```

A cleaner way is to give the `capacity` helper an optional org: `capacity(cookie, orgId?)` adds the
`x-aom-org` header when it is given. The other callers do not change. The pattern (`addOrgMember(world.owner.id, …)` +
`headers: { 'x-aom-org': w.owner.id }`) is the one `agent-draft.test.ts:37,147` already uses.

Why the assertions hold after the change:

- The owner's computer serves the owner's org (the owner's view already returns `known` in the other cases).
  It reports one usable Claude account whose tier `default_claude_max_5x` maps to `claude_max_5x` (`index.ts:140`),
  default 3 agents at once (`index.ts:39`). `beforeEach` clears the table overrides, so the result is
  `known / 3 / 'Claude'`.
- The member's own box was paired before the membership was added and before any `worksFor`. It has no
  `workstation_org_serving` row for the owner's org (and no runtimes), so it adds nothing.
- The owner's computer is `mine: false` for the member, so `accounts` is `[]`.
- The membership hook hires the org's DevOps engineer on `OrgMemberAdded`. That does not touch workstations' runtimes
  or the capacity table.

Watch for state that leaks between cases in the shared world. The test reports the runtimes itself first, and
`beforeEach` resets the choices and the table, so the order of the cases does not matter. The member stays an org
member for the later case `keeps and returns no sign-in, token or key`, which only uses the owner's view. That is
harmless.

## Risks

- None for production: no product code changes.
- Failure 1 is not a loosening: 404 is the stricter, documented answer, and the "nothing written" check stays.
- If another card later changes `requireSuperAdmin` (none open does: GWP-334 touches `auth/step-up.ts` and
  `routes/desk.ts` only), this test follows the sibling suites.

## Acceptance criteria → design

| Criterion | How |
| --- | --- |
| Both failing cases pass in "Server tests (Postgres 18)" | Commit 1 aligns the statuses with `requireSuperAdmin`. Commit 2 puts the viewer in the org. |
| The refusal for the role the test names holds, checked by the test | Owner, member and anonymous are refused (404) on GET and PUT, and nothing is written. Same checks, exact status. |
| Seats `known` with 3 when another member's computer has capacity | Commit 2: org member + `x-aom-org` → `known / 3 / Claude`, accounts `[]`. |
| The card says code or test for each failure, with the reason | Findings 1 and 2 above (both: test wrong). The builder repeats it in the handoff. |
| Nothing removed, skipped or loosened, one commit per fix | Two commits, test file only, all assertions kept. |

## Test plan for the builder

`apps/server/test/ai-plans.test.ts` needs Postgres (the shared world). Run it only where the server test database is
available (`pnpm --filter @aom/server exec vitest run test/ai-plans.test.ts`). Otherwise leave it to the tester or CI
("Server tests (Postgres 18)" on PR #36). No shared or web change, so no shared tests and no web typecheck are needed. Run
`pnpm --filter @aom/server typecheck` (or the repo typecheck) and lint on the test file.
