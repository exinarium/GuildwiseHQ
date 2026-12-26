# GWP-573: a computer can report on a vault or project it has no access to

Server only (`apps/server`). Follow-up of GWP-536 (`docs/investigations/GWP-536-card-43-a-computer-can-write-sync-data-for-another.md`, sections 2.5 and 6).

## 1. Question

Two runner-to-server messages act on an id the runner chooses, with no check that the computer's user may use it:

1. `vault.status`: writes a `workstation_vaults` row for any existing vault id and, after a clean pull, queues
   `recipe.inspect` / `ci.inspect` for that vault's project, in any organization.
2. `capabilities.project.report`: checks only that the user is a member of the project's organization, then appends
   `ProjectCapabilitiesReported` to the project's stream and raises or closes the project-skills desk notice.

Both must be authorised against the computer's user before anything is written, queued or noticed, with the
GWP-536 membership rule, without a protocol change.

## 2. Findings

### 2.1 `vault.status`

- Dispatch: `apps/server/src/runner-gateway/handlers.ts:633`:
  ```ts
  case 'vault.status':
    await markVaultStatus(this.ctx, conn.workstationId, msg);
    if (msg.lastPullAt && !msg.error)
      await onProjectVaultSynced(this.ctx, msg.vaultId).catch(...);
    return;
  ```
- `markVaultStatus` (`apps/server/src/commands/vaults.ts:752`) checks only the UUID shape, then
  `INSERT INTO workstation_vaults ... SELECT ... FROM vaults v WHERE v.id = $2`: any existing vault is written.
- `onProjectVaultSynced` (`apps/server/src/delivery/recipes.ts:754`) resolves the vault's project and calls
  `requestRecipeInspect` / `requestCiInspect`, which `enqueueRunnerCommand` a `recipe.inspect` / `ci.inspect` for
  that project (on a workstation chosen by `workstationForVault`, not the reporter). It is called independently of
  whether `markVaultStatus` wrote anything.
- `workstation_vaults` is not only a display table: the dispatcher's `vault` eligibility
  (`apps/server/src/dispatcher/candidates.ts:166`) treats a row as "this workstation holds the card's vault".
- **The same write exists in `hello`**: `RunnerHandlers.recordVaults` (`handlers.ts:1604`, called at `handlers.ts:1450`)
  upserts `workstation_vaults (workstation_id, vault_id, local_path)` for every vault id in `hello.vaults`, also with
  only a UUID check. Guarding `vault.status` alone leaves the same row writable by a forged `hello`. It is included
  in this design (section 4.3); it is three lines with the same helper.
- `vault.conflict` (`applyVaultConflict`, `vaults.ts:709`) is already guarded with `vaultAudience`. No change.

**Who may use a vault today.** `vaultConfigsFor` (`vaults.ts:338`) is what the server tells a workstation to sync
(`vault.configure`), and `vaultAudience` (`vaults.ts:432`) is the same rule by user:

| Vault | Users who sync it |
|---|---|
| Project vault (`project_id` set) | Active members of the project (`project_members.status = 'active'`) |
| Organization vault (`project_id IS NULL`) | Active Owner and Admins of the organization (owner decision 12: Members' workstations do not get it) |
| Local vault (`storage = 'local'`) | Additionally only the workstation that holds it (`local_workstation_id`) |

This answers the planner's open questions (a) and (b): the organization of a vault is reached through the user's
memberships (a workstation has no org id). The project-vault branch is exactly the GWP-536 rule (active project
membership through `activeMemberJoin`). The org-vault branch is the existing org-vault audience; there is no project
to be a member of, so the card's "active membership of its project" applies to project vaults only. No owner
decision is needed: it is the rule `vault.configure` already applies.

### 2.2 `capabilities.project.report`

- Dispatch: `handlers.ts:583` calls `applyProjectCapabilitiesReport(this.ctx, ws, msg)` (`ws = { id: conn.workstationId, userId: conn.userId }`).
- `applyProjectCapabilitiesReport` (`apps/server/src/commands/packs.ts:952`): loads the project, checks
  `orgRoleOf(ctx.pool, ws.userId, p.org_id)` (active org member, any role), then appends `ProjectCapabilitiesReported`
  (stream `projectCapabilities(projectId)`, scope `orgScope`) and calls `refreshProjectSkillsNotice`
  (`project-skills-notice.ts:29` → `raiseDeskNotice` / `closeDeskNotice`).
- `projectId` is `z.uuid()` in `ProjectCapabilitiesReportSchema` (`packages/shared/src/capabilities/pack-wire.ts:115`), so
  it can be used as a uuid parameter without a shape check.
- An org Member who is not on the project passes today. A removed project member who is still an org Member passes today.

### 2.3 The GWP-536 rule in code

`activeMemberJoin(projectCol, userCol)` (`apps/server/src/commands/workstation-setup.ts:49`) is "the one rule linking a
workstation to a project". GWP-536's `repoReportRefusal` (`workstation-setup.ts:786`) uses it inline:

```sql
EXISTS (SELECT 1 FROM workstations w ${activeMemberJoin('pr.project_id', 'w.user_id')} WHERE w.id = $2) AS member
```

It is not reusable as is: it is fused with the clone check (`workstation_repos`), which neither new path has. The
membership part is extracted (section 4.1) and `repoReportRefusal` is switched to it, so all three paths share one
check.

### 2.4 The "error reply"

Both messages are fire-and-forget: no `ack`, no reply type, and `RunnerToServer`/`ServerToRunner` have no generic
error frame (the only server-to-runner replies are per-message, e.g. `rpc.response`, `relay.serve.result`). The
gateway's catch (`gateway.ts:139-142`) only logs. GWP-536 refused `repo.sync_status` the same way: nothing written,
nothing sent back, a `warn` log with a `check` reason. Sending any new frame would be a protocol change, which the card
forbids, and older runners would not understand it.

So the existing "error shape" for these two messages is: no reply. That also meets "same reply for unknown and
forbidden" trivially (the runner sees the same silence for both). The refusal is visible server-side in the log.

### 2.5 Shared users / sharing

A project can be shared with a user outside its organization (`addMember` in the tests does exactly that: an active
`project_members` row through a share). Under the GWP-536 rule such a user is an active member: they already get the
project vault in `vault.configure` and their repo reports are accepted. This design keeps that for `vault.status`.
For `capabilities.project.report` the existing org-membership check is kept *and* the membership check is added
(pure tightening), so a shared guest who is not an org member stays refused as today. "Behaviour for computers with
legitimate access is unchanged" holds for both messages.

## 3. Options

| | Option | For | Against |
|---|---|---|---|
| A | Guards in `handlers.ts` before each call | Visible at the boundary | Callers can skip it; `r2-handoff-skills.test.ts` calls `applyProjectCapabilitiesReport` directly |
| **B** | **Guard inside `markVaultStatus` / `applyProjectCapabilitiesReport`, built on one membership helper next to `activeMemberJoin`; `markVaultStatus` returns whether it wrote, the handler queues inspection only then** | Same shape as GWP-536 (guard in the apply function), no bypass, one rule | `markVaultStatus` signature changes (one caller) |
| C | Fold the check into the INSERT (`... WHERE EXISTS ...`) | Atomic | Does not stop `onProjectVaultSynced`; no refusal reason to log |

**Recommendation: B.**

## 4. Design

### 4.1 Shared membership check (`apps/server/src/commands/workstation-setup.ts`, beside `activeMemberJoin`)

```ts
/**
 * SQL boolean: the user of workstation `workstationCol` is an active member of project `projectCol` (activeMemberJoin).
 * The one check of every runner report that names a project or one of its repositories or vaults (GWP-536, GWP-573).
 * Only ever called with literal column references or placeholders.
 */
export const workstationMemberSql = (projectCol: string, workstationCol: string): string =>
  `EXISTS (SELECT 1 FROM workstations mw ${activeMemberJoin(projectCol, 'mw.user_id')} WHERE mw.id = ${workstationCol})`;

/** Is the workstation's user an active member of the project? False for an unknown workstation or project. */
export async function workstationIsProjectMember(
  db: Queryable,
  workstationId: string,
  projectId: string,
): Promise<boolean> {
  const r = await one<{ member: boolean }>(
    db,
    `SELECT ${workstationMemberSql('$2::uuid', '$1::uuid')} AS member`,
    [workstationId, projectId],
  );
  return r?.member === true;
}
```

`repoReportRefusal` (same file, about line 795): replace the inline `EXISTS (SELECT 1 FROM workstations w ... ) AS member`
with `${workstationMemberSql('pr.project_id', '$2')} AS member`. Same SQL semantics; GWP-536's tests must stay green
unchanged.

The membership is read from the `workstations` row (its `user_id`), as in GWP-536, not from `conn.userId`; they are
the same user, but the row is authoritative.

### 4.2 `vault.status`

**New helper in `apps/server/src/commands/vaults.ts`** (beside `markVaultStatus`, reusing its `UUID_RE`):

```ts
/** Why a workstation's report about a vault is refused (null: it may report). */
export type VaultReportRefusal = 'unknown_vault' | 'not_in_audience';

/**
 * May this workstation report on this vault? The vault is one `vault.configure` gives it (vaultConfigsFor): a project
 * vault of a project its user is an active member of (workstationMemberSql), or an organization vault of an
 * organization where its user is an active Owner or Admin; a local vault only on the workstation that holds it.
 */
export async function vaultReportRefusal(
  db: Queryable,
  workstationId: string,
  vaultId: string,
): Promise<VaultReportRefusal | null> {
  if (!UUID_RE.test(vaultId)) return 'unknown_vault';
  const r = await one<{ allowed: boolean | null }>(
    db,
    `SELECT (v.storage <> 'local' OR v.local_workstation_id IS NOT DISTINCT FROM $2::uuid)
        AND CASE WHEN v.project_id IS NULL
                 THEN EXISTS (SELECT 1 FROM workstations ow
                                JOIN org_members om ON om.user_id = ow.user_id AND om.org_id = v.org_id
                                 AND om.status = 'active' AND om.role IN ('owner','admin')
                               WHERE ow.id = $2::uuid)
                 ELSE ${workstationMemberSql('v.project_id', '$2::uuid')} END AS allowed
       FROM vaults v WHERE v.id = $1`,
    [vaultId, workstationId],
  );
  if (!r) return 'unknown_vault';
  return r.allowed === true ? null : 'not_in_audience';
}
```

(`vaults.storage` is `text NOT NULL DEFAULT 'git'`, migration `2230_project_vault_kind.sql`, so no NULL case. Do not
rewrite `vaultConfigsFor` / `vaultAudience`; the org-vault branch mirrors them on purpose and a comment should say so.)

**`markVaultStatus`** changes to take the workstation with its user (for the log) and return whether it wrote:

```ts
export async function markVaultStatus(
  ctx: Ctx,
  ws: { id: string; userId: string },
  s: { vaultId: string; ... },
): Promise<boolean> {
  // GWP-573: only a vault this workstation is given to sync. Anything else writes nothing and queues nothing; an
  // unknown vault and a forbidden one look the same to the runner (no reply either way).
  const refused = await vaultReportRefusal(ctx.pool, ws.id, s.vaultId);
  if (refused) {
    ctx.log.warn({ workstationId: ws.id, userId: ws.userId, vaultId: s.vaultId, check: refused }, `vault status refused: ${refused}`);
    return false;
  }
  await exec(ctx.pool, /* the existing INSERT ... ON CONFLICT, unchanged */);
  return true;
}
```

**`handlers.ts` `case 'vault.status'`**:

```ts
case 'vault.status': {
  const written = await markVaultStatus(this.ctx, ws, msg);
  // A project vault that pulled may carry a changed recipe: have it read again (only projects that have one).
  if (written && msg.lastPullAt && !msg.error)
    await onProjectVaultSynced(this.ctx, msg.vaultId).catch(...);
  return;
}
```

`onProjectVaultSynced` itself is not changed (it has other, server-side callers' semantics); the only runner-driven
caller is now behind the guard.

### 4.3 `hello.vaults` (`RunnerHandlers.recordVaults`, `handlers.ts:1604`)

Same check per vault before the upsert; skip (and warn, same fields, message `hello vault refused: <check>`) when
refused. This is the second writer of the same row (see 2.1); without it the AC "no vault status row is written" is
bypassable through `hello`. No other `hello` behaviour changes.

### 4.4 `capabilities.project.report` (`apps/server/src/commands/packs.ts:952`)

```ts
const p = await one(ctx.pool, 'SELECT id, org_id FROM projects WHERE id=$1', [msg.projectId]);
// GWP-573: the reporting workstation's user must be in the project's organization (as before) and an active member of
// the project (the GWP-536 rule). Anything else stores nothing and changes no desk notice.
const refused: 'unknown_project' | 'not_org_member' | 'not_active_member' | null = !p
  ? 'unknown_project'
  : !(await orgRoleOf(ctx.pool, ws.userId, p.org_id))
    ? 'not_org_member'
    : !(await workstationIsProjectMember(ctx.pool, ws.id, p.id))
      ? 'not_active_member'
      : null;
if (refused) {
  ctx.log.warn({ workstationId: ws.id, userId: ws.userId, projectId: msg.projectId, check: refused }, `project capabilities report refused: ${refused}`);
  return;
}
// existing append + refreshProjectSkillsNotice, unchanged
```

Update the doc comment ("Only a member of the project's organization may report" → "only an active member of the
project, in its organization"). Import `workstationIsProjectMember` from `./workstation-setup.ts` (check for an import
cycle; `packs.ts` → `workstation-setup.ts` → `tools.ts`; if a cycle appears, move `activeMemberJoin`,
`workstationMemberSql` and `workstationIsProjectMember` into a small new `commands/project-membership.ts` and re-export
`activeMemberJoin` from `workstation-setup.ts` so existing imports keep working).

### 4.5 Logging

Server-side `warn` only, with `{ workstationId, userId, vaultId | projectId, check }`. Nothing about the other
organization or project (no org id, no name) is logged or sent. The `check` reason distinguishes unknown from forbidden
in the server log only; the runner sees no difference.

### 4.6 Data model, API, protocol

No migration, no route, no shared schema change, no runner or web change.

## 5. Tests

New file `apps/server/test/runner-report-access.test.ts`, modelled on `test/repo-sync-isolation.test.ts`
(warn spy, `settle` = `r.barrier()` + `notifier.flush()`, snapshot of counts before/after). Do not edit
`test/helpers/db.ts`.

**Fixtures (beforeAll)**
- Org A / project P / U1: `createWorld(...)`; U1 = `w.owner` (Owner, so an active `org_grant` member of P). Its runner
  `rA` with a `hello` that lists the vaults below.
- Project vault V for P and an org vault O for org A: register through the API as `test/vaults.test.ts` does
  (`POST /api/vaults` with `kind: 'project'` + `projectId`, and `kind: 'org'`).
- U2: `w.t.userSession(...)` + `w.t.addOrgMember(orgA, u2.id, 'member')`, a paired workstation and runner. Org
  Member, not on P (Members get no `org_grant`).
- U3: `addMember(w, 'leaver')` + `connectMemberRunner`, then `UPDATE project_members SET status='removed'` (and a second
  run with `'invited'`). Former member.
- Org B / U4: `w.t.userSession(...)` (own organization), paired workstation and runner.
- To make "nothing queued" non-vacuous: insert a `delivery_recipes` row (or a `ci_definitions` row) for P so
  `onProjectVaultSynced` would queue, and `DELETE FROM runner_commands WHERE type IN ('recipe.inspect','ci.inspect')`
  in `beforeEach` (both requests dedupe on a pending row).

**Assertions on a refused case**: no `workstation_vaults` row for (that workstation, V) and V's row of U1 unchanged;
no new `recipe.inspect` / `ci.inspect` in `runner_commands`; event count unchanged; no `desk_items` change for
`project_skills_review:<P>`; no `ProjectCapabilitiesReported` added; the warn spy got
`{ workstationId, userId, vaultId|projectId, check }`; the runner is still connected and gets no frame for the message.

| # | AC | Case | Expected |
|---|---|---|---|
| 1 | AC1 | U4's computer: `vault.status` for V (clean pull) | refused `not_in_audience`, nothing written or queued |
| 2 | AC2 | U2's computer: `vault.status` for V | refused `not_in_audience` |
| 3 | AC2 | U3's computer (removed, then invited): `vault.status` for V | refused |
| 4 | AC2 | U2's computer: `vault.status` for org vault O (Member, not Owner/Admin) | refused |
| 5 | AC3 | U4's computer: `vault.status` for a random UUID, and for a non-UUID string | refused `unknown_vault`; the runner receives nothing in both this case and case 1 (same "reply") |
| 6 | AC4 | U1's computer: `vault.status` for V with `lastPullAt` | row written; one `recipe.inspect` (and/or `ci.inspect`) queued, as before |
| 7 | AC4 | U1's computer: `vault.status` for O | row written (org vault, Owner) |
| 8 | (4.3) | U4's computer: `hello` listing V | no `workstation_vaults` row for it; warn logged |
| 9 | AC5 | U4's computer: `capabilities.project.report` for P | refused `not_org_member`; no event, no desk notice change |
| 10 | AC6 | U2's computer: report for P | refused `not_active_member` |
| 11 | AC6 | U3's computer (removed / invited): report for P | refused (`not_org_member` for a share-only user; also cover an org Member removed from P via `addOrgMember` + project share removed if feasible, which gives `not_active_member`) |
| 12 | AC7 | U1's computer: report for P with one new item | `ProjectCapabilitiesReported` stored; `project_skills_review:<P>` desk notice open; a second report with no items closes it |

**Existing tests that must stay green unchanged**: `test/vaults.test.ts` (owner's runner; its unknown-vault case now
takes the refusal path and still writes nothing), `test/packs.test.ts` "project repository capabilities" (owner;
random project id → `unknown_project`), `test/r2-handoff-skills.test.ts` (calls `applyProjectCapabilitiesReport`
directly with `w.workstationId` / `w.owner.id`, an active member), `test/repo-sync-isolation.test.ts` and
`test/empty-repo.test.ts` (GWP-536 / GWP-476, through `repoReportRefusal`). If any of them turns red, the fixture had
no access and the test must not be "fixed" by loosening the check; report it.

Run: `pnpm --filter ./apps/server exec vitest run test/runner-report-access.test.ts test/vaults.test.ts
test/packs.test.ts test/r2-handoff-skills.test.ts test/repo-sync-isolation.test.ts test/empty-repo.test.ts`, then
the server typecheck and lint, then the full `apps/server` suite (it needs the test Postgres, as today).

## 6. Risks

- **A legitimate status refused after a membership change**: intended. `vault.configure` is re-sent on membership
  changes (`refreshVaultConfig`), so the runner stops syncing that vault anyway; until it does, its reports are
  refused with a warn.
- **A local vault reported by another workstation**: now refused. Only its holder is configured with it, so nothing
  legitimate changes.
- **An org Member who reports project capabilities for a project they are not on**: refused now. Their workstation
  should not hold that project's checkout (`matchRepos` only matches projects of active members), so no legitimate
  report is lost.
- **Log volume**: one warn per refused report; refused reports come only from stale or forged runners.
- **Performance**: one indexed lookup per message (`vaults` PK, `workstations` PK, `project_members (project_id,
  user_id)`, `org_members (org_id, user_id)`).
- **Import cycle** `packs.ts` → `workstation-setup.ts`: see 4.4 for the fallback.

## 7. Acceptance criteria → design

| AC | Where |
|---|---|
| vault.status from another org refused, nothing written or queued | 4.2 guard in `markVaultStatus`, handler queues only when written; test 1 |
| vault.status from a non-member / inactive member / user who may not use the vault refused | 4.2 (`vaultReportRefusal`); tests 2, 3, 4 |
| Unknown vault id refused with the same reply | 4.2 `unknown_vault`, no reply for either (2.4); test 5 |
| Access works as before (row + inspection) | 4.2; tests 6, 7 |
| capabilities.project.report from another org refused, nothing stored, no notice | 4.4; test 9 |
| From a non-member / removed member refused | 4.4; tests 10, 11 |
| Active member works as before, including the notice | 4.4; test 12, plus `r2-handoff-skills.test.ts` |
| One shared membership rule | 4.1 `workstationMemberSql`, used by `repoReportRefusal`, `vaultReportRefusal`, `workstationIsProjectMember` |
| Tests for each case; suite passes | section 5 |
| Backlog items 05386fd2, 2860d04d, 827d1bdd, 2f7ea043 released with the card | Not code: the BA releases them at Finalize. They are the GWP-536 follow-ups for these two messages (2.5/6 of that report); the builder lists them in the handoff. |

Extra beyond the card text (in scope of its intent): 4.3, the `hello.vaults` writer of the same row.
