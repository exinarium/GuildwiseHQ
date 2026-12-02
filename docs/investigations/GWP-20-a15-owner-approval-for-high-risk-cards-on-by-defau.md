# Owner approval for high-risk cards: a switch, on by default (design)

## Question

The owner still gets an approval for every high-risk card and wants to switch that off, the way large cards can already
be let through. Owner approval for high-risk cards and for large cards must be two separate switches, both on by default.
Turning the high-risk one off needs a step-up and is audited. It shows as a warning, and every high-risk card merged
without approval is listed in the daily report. The full review stays mandatory.

## Findings (how it works today)

There are **two approval paths**, and both must use the switches.

1. **Lean team workflow (code v6): an `owner_approval` stage after the review.**
   - `packages/shared/src/cards/lean-v6.ts:254-297`: `OwnerApprovalPolicySchema = z.enum(['large_or_high_risk','always'])`,
     `DEFAULT_OWNER_APPROVAL_POLICY`, `OwnerApprovalReason`, `OWNER_APPROVAL_REASON_TEXT` and the pure function
     `ownerApprovalDecision({policy, highRisk, reviewerHighRisk, riskTier, largeWaived})`. It returns `required: true` for
     `highRisk` (server, from paths) and `reviewerHighRisk` (reviewer's call) **before** it looks at the policy, so no setting can
     switch the approval off for those cards.
   - `apps/server/src/commands/shifts.ts:440-466` (`ReviewApproved`): on the last review approval, if the workflow has
     `owner_approval`, it calls `ownerApprovalDecision` and stores `ownerApproval {required, reason}` on the event. Then
     `resolveOutcome` picks the next stage. The stage has `when: { field: 'ownerApproval', equals: true }`
     (`packages/shared/src/workflows/builtin/code-v6.ts:257`), so `required: false` skips the stage and **no Desk item
     is created**. The projection stores `cards.owner_approval_required` and `cards.owner_approval_reason`
     (`apps/server/src/projections/cards.ts:708`).
   - The second Opus approval for high risk is separate and must stay: `required = max(stage.approvals[tier], high_risk ? 2 : 1)`
     (`shifts.ts:433`).
   - Later, at Finalize, `mergeGate` returns `'none'` for these workflows (`hasOwnerApprovalStep`).
2. **Other workflows: the Desk approval at Finalize.** `apps/server/src/commands/finalize.ts:55-73` `mergeGate`:
   `builderGatedForLanding` → `'approval'`; then lean step → `'none'`; then `isHighRiskMerge` (reviewer rated `high`) → `'approval'`
   ("the waiver does not apply to a high risk"); then a large merge → `'waived'` if `projects.merge_large_without_approval`, else
   `'approval'`. Callers: `requestFinalize` (`finalize.ts:312`), `baFinalizeEvents` (`ba-finalize.ts:132`), and
   `cardTesting` (`queries/testing.ts:77`, shows the gate). `'waived'` adds `withoutApproval: true` to `FinalizeRequested`.
   The projection writes a `card_activity` row of kind `merge_policy` (`projections/cards.ts:884`).

**The large-card switch already exists.** The project owner can set "Merge large changes without my approval"
(`projects.merge_large_without_approval`, default `false`). It is set by `setMergePolicy` (`commands/projects.ts:216`,
owner only via `ownedProject`) through `ProjectMergePolicyChanged {projectId, mergeLargeWithoutApproval, changedBy}`, which
stores `merge_large_changed_by/at`. Its history is shown in `MergePolicyPanel.tsx` (`mergePolicyHistory`,
`queries/misc.ts:379`). The lean decision already reads it as `largeWaived`. "Owner approval for large cards = ON" is
exactly `merge_large_without_approval = false`.

**Policy permissions.** `setOwnerApprovalPolicy` (`commands/lean-project.ts:28`) uses `loadManaged`, which also lets an organization
Owner or Admin change the setting. The new switches must be **project owner only** (`ownedProject`, `commands/projects.ts:173`).

**Step-up.** `apps/server/src/auth/step-up.ts`: `requireStepUp(ctx, session)` throws 403 `step_up_required {method}` unless
`isStepUpFresh`. The doc comment says "call after the route's own guard". The web client already catches `step_up_required`, opens
`StepUpHost`/`StepUpDialog` and sends the request again (`apps/web/src/api/client.ts:20-46`). No new UI flow is needed.

**Daily report.** `apps/server/src/ceo/digest.ts` `buildFloorDigest` builds the facts for the CEO daily report
(`ceo/report.ts`, `ceo/pass.ts`, `ceo/brief.ts`). It already has "High-risk cards finished" (`highRiskMerges`, reviewer
`high`, window `since last report` or 24 h, `HIGH_RISK_LIMIT 20`). Schema: `packages/shared/src/reporter/index.ts:275`
(`FloorDigestSchema`), `floorDigestIsEmpty` (`:333`). The text template is at `:505`. Web: `apps/web/src/components/BaNote.tsx:95`.
Merge result: `cards.finalize_result` (`FinalizeResultSchema`: `mergeCommit`, `prUrl`, `pushedBranch`), `cards.finalized_at`,
`cards.high_risk_paths` (string[]). Categories come from `highRiskCategoriesOf` / `highRiskByCategory`
(`packages/shared/src/workflows/high-risk.ts`), used read-only.

**Two kinds of "high risk".** `cards.high_risk` is set by the server from the diff paths (lean). `review_risk.level = 'high'` is the
reviewer's call (both workflows; the only one the non-lean gate knows). A change under an auth path is very likely also
rated `high` by the reviewer.

## Options

| | Storage of the high-risk switch | Large switch | Verdict |
|---|---|---|---|
| A | New boolean column + new event `ProjectHighRiskApprovalChanged` | Reuse `merge_large_without_approval` (inverse) | **Chosen** |
| B | Widen `ProjectOwnerApprovalSet` with `highRisk`/`large` fields | New `owner_approval_large` column | Two sources of truth for large; old events need defaults; the event stays manager-writable |
| C | Replace the `OwnerApprovalPolicy` enum with new values (`large_only`, `high_risk_only`, …) | Encoded in enum | Changes the meaning of stored values; the "Every card" option and old events get tangled |

A keeps every old event and value meaning what it did. It adds one column whose SQL default is `true`, so no migration can turn a
switch off. The large switch keeps its existing owner-only, audited path.

Where to suppress the Desk item (planner question b): **at the decision, not later**. For lean, `ownerApprovalDecision`
returns `required:false`, so the `owner_approval` stage is skipped and no Desk item exists (R9). For other workflows, `mergeGate`
returns a waiver, so `mergeApprovalEvents` is never called. Nothing else needs to change.

## Decisions

- **D1. The high-risk switch covers both kinds of high risk:** path-based (`cards.high_risk`) and reviewer-rated
  (`review_risk.level='high'`, reason `reviewer_high_risk`). Without this the switch would do nothing for non-lean workflows,
  and the UAT card (an auth-path change) would still stop whenever the reviewer rates it high, which is likely. Classification
  itself does not change.
- **D2. The large switch is the existing `merge_large_without_approval`**, shown inversely ("Owner approval for large cards":
  ON ⇔ `merge_large_without_approval=false`). Its event gains an optional `previous` field so the audit has old and new values.
  No step-up is needed to turn it off (the card asks for a step-up only on the high-risk switch).
- **D3. "Every card" (`policy='always'`) stays as it is**, with the same route and the same permission rule (project owner or
  organization Owner/Admin). With "Every card", every card is approved whatever the switches say.
- **D4. Step-up only when the high-risk switch actually goes from ON to OFF.** It runs inside the command, after the owner check,
  so a non-owner gets 403 `forbidden` and not a step-up prompt. An unchanged value appends nothing and needs no step-up.
- **D5. A single durable marker for "merged without owner approval because high risk was switched off":**
  `cards.owner_approval_reason = 'waived_high_risk'`. Lean sets it at `ReviewApproved` (already projected). Non-lean sets it at
  `FinalizeRequested` via a new optional payload field. The digest uses one query for both.
- **D6. The digest warning does not make a report by itself** (like spend). The "merged without owner approval" list does. When
  a report goes out, every project with the switch off is named in it.
- **Not in scope:** the Design gate's forced stop for designs that name high-risk paths (`USER-GUIDE` 4.26 "Design gate") is a
  separate approval and does not change. A follow-up suggestion goes to the backlog. Workflow explicit `human` approval stages
  other than the built-in `owner_approval`, `builderGatedForLanding` (S-B1), `projectWaivesMergeApproval` in
  `devops-routing.ts`, and the high-risk stuck-approval detector (`ceo/detectors.ts:382`) do not change.

## Design

### 1. Data model

New migration `apps/server/migrations/3028_owner_approval_high_risk.sql` (use the next free number at build time):

```sql
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS owner_approval_high_risk boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS owner_approval_high_risk_changed_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS owner_approval_high_risk_changed_at timestamptz;
```

(Copy the FK style of `merge_large_changed_by` in `1200_merge_policy.sql`.) There is no backfill and no UPDATE.

### 2. Events (`packages/shared/src/events/project.ts`, next to `ProjectMergePolicyChanged`)

```ts
/** The project owner turned the owner approval of high-risk cards off or on (default on). Off needs a fresh step-up. */
defineEvent(
  'ProjectHighRiskApprovalChanged',
  z.object({
    projectId: Id,
    required: z.boolean(),          // new value: true = owner approval for high-risk cards is ON
    previous: z.boolean(),          // old value
    changedBy: Id,
    stepUpAt: IsoTime.optional(),   // when the session's step-up proof was given (only on OFF)
  }),
),
```

`ProjectMergePolicyChanged`: add `previous: z.boolean().optional()` (old `mergeLargeWithoutApproval`). `setMergePolicy` fills it.
Old events replay unchanged.

`FinalizeRequested` (`packages/shared/src/events/card.ts:442`): add `waiver: z.enum(['large', 'high_risk']).optional()` next to
`withoutApproval`.

`ReviewApproved.ownerApproval.reason` enum (`events/card.ts:258`): add `'waived_high_risk'`.

Projections:
- `apps/server/src/projections/projects.ts`: `ProjectHighRiskApprovalChanged` →
  `UPDATE projects SET owner_approval_high_risk=$2, owner_approval_high_risk_changed_by=$3, owner_approval_high_risk_changed_at=$4 WHERE id=$1`
  (with `e.createdAt`).
- `apps/server/src/projections/cards.ts` `FinalizeRequested`: when `p.withoutApproval`, keep the `merge_policy` activity row
  but choose the summary by `p.waiver`: `'High-risk change merged without owner approval (project setting)'` for `high_risk`,
  the current text otherwise. When `p.waiver === 'high_risk'` also set
  `owner_approval_required=false, owner_approval_reason='waived_high_risk'`.

### 3. Shared decision (`packages/shared/src/cards/lean-v6.ts`)

```ts
/** The project's two owner-approval switches (both ON when nothing is stored). */
export interface OwnerApprovalSwitches { highRisk: boolean; large: boolean }
export const DEFAULT_OWNER_APPROVAL_SWITCHES: OwnerApprovalSwitches = { highRisk: true, large: true };
export const ownerApprovalSwitchesOf = (p: {
  owner_approval_high_risk?: boolean | null;
  merge_large_without_approval?: boolean | null;
}): OwnerApprovalSwitches => ({
  highRisk: p.owner_approval_high_risk !== false,
  large: p.merge_large_without_approval !== true,
});

// OwnerApprovalReason gains 'waived_high_risk'; OWNER_APPROVAL_REASON_TEXT:
//   waived_high_risk: 'a high-risk change, but the project merges high-risk changes without the owner approval (the full review still ran)'

export function ownerApprovalDecision(i: {
  policy: OwnerApprovalPolicy;
  highRisk: boolean;
  reviewerHighRisk: boolean;
  riskTier: 'small' | 'large' | null | undefined;
  switches: OwnerApprovalSwitches;
}): OwnerApprovalDecision {
  const sw = i.switches;
  if (i.highRisk && sw.highRisk) return { required: true, reason: 'high_risk' };
  if (i.reviewerHighRisk && sw.highRisk) return { required: true, reason: 'reviewer_high_risk' };
  if (i.policy === 'always') return { required: true, reason: 'policy_always' };
  if (i.riskTier === 'large' && sw.large) return { required: true, reason: 'large' };
  if (i.highRisk || i.reviewerHighRisk) return { required: false, reason: 'waived_high_risk' };
  if (i.riskTier === 'large') return { required: false, reason: 'waived_large' };
  return { required: false, reason: 'auto_small' };
}
```

`largeWaived` is replaced by `switches`. With the defaults this returns exactly today's results, including the order of reasons.
A card that is both high-risk and large with the high-risk switch OFF and the large switch ON gets `large` (still required).
Update the two existing callers and tests (`shifts.ts:443`, `packages/shared/test/lean-v6.test.ts`,
`packages/shared/test/high-risk-check-config.test.ts:93`, which passes a partial object `as never`: give it
`switches: DEFAULT_OWNER_APPROVAL_SWITCHES`). Fix the doc comment above `OwnerApprovalPolicySchema` ("A high-risk card always
needs the approval" goes away).

### 4. Lean path (`apps/server/src/commands/shifts.ts:443`)

```ts
ownerApproval = ownerApprovalDecision({
  policy: (project.owner_approval_policy ?? DEFAULT_OWNER_APPROVAL_POLICY) as OwnerApprovalPolicy,
  highRisk: card.high_risk === true,
  reviewerHighRisk: mergeRisk(...).level === 'high',
  riskTier: tier,
  switches: ownerApprovalSwitchesOf(project),
});
```

The rest stays as it is: the `when` condition skips the stage, the thread message uses the reason text, and `owner_approval_reason`
is projected. The `required = max(..., high_risk ? 2 : 1)` line above stays as it is (the second Opus approval stays).

### 5. Finalize gate (`apps/server/src/commands/finalize.ts`)

```ts
export type MergeGate = 'none' | 'approval' | 'waived' | 'waived_high_risk';

export async function mergeGate(db, card, action): Promise<MergeGate> {
  if (await builderGatedForLanding(db, card)) return 'approval';       // unchanged, first
  if (await hasOwnerApprovalStep(db, card)) return 'none';             // unchanged
  const high = isHighRiskMerge(card, action);
  const large = isLargeMerge(card, action);
  if (!high && !large) return 'none';
  const p = await one(db, 'SELECT merge_large_without_approval, owner_approval_high_risk FROM projects WHERE id=$1', [card.project_id]);
  const sw = ownerApprovalSwitchesOf(p ?? {});
  if (high && sw.highRisk) return 'approval';
  if (large && sw.large) return 'approval';
  return high ? 'waived_high_risk' : 'waived';
}
export const gateWaiver = (g: MergeGate) => (g === 'waived' ? 'large' : g === 'waived_high_risk' ? 'high_risk' : null);
```

Callers `requestFinalize` (`finalize.ts:312-345`) and `baFinalizeEvents` (`ba-finalize.ts:132-175`): replace `gate === 'waived'`
with `gateWaiver(gate)`. Put `withoutApproval: true, waiver` in `FinalizeRequested`. For high risk the thread text is
"merged without owner approval: the project turned off owner approval for high-risk cards". `cardTesting` needs no change
(`=== 'approval'`). Fix the comments on `isHighRiskMerge` / `isHighRisk` / `HIGH_RISK_MERGE_REASON` ("always waits" → "waits
unless the owner turned off owner approval for high-risk cards").

### 6. Setting command, API and permissions

`apps/server/src/commands/projects.ts` (next to `setMergePolicy`, so it reuses `ownedProject`):

```ts
/** Owner approval for high-risk cards (owner only, default on). Turning it off needs a fresh step-up; every change is an event. */
export async function setHighRiskApproval(ctx: Ctx, session: AuthSession, projectId: string, required: boolean) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await ownedProject(tx, session.user.id, projectId);     // 403 for anyone but the project owner
    const previous = p.owner_approval_high_risk !== false;
    if (previous === required) return;                                 // unchanged: no event, no step-up
    if (!required) requireStepUp(ctx, session);                        // after the owner guard
    await ctx.store.append([{
      streamId: streamId.project(projectId),
      event: { type: 'ProjectHighRiskApprovalChanged', payload: {
        projectId, required, previous, changedBy: session.user.id,
        ...(!required && session.secondFactorAt ? { stepUpAt: session.secondFactorAt.toISOString() } : {}),
      } },
      actor: userActor(session.user.id),
      scope: projectScope(p.org_id, projectId),
    }], { tx });
  });
}
```

Check that `loadVisibleProject` returns the new column (it is `SELECT p.*`-style; confirm) and that it rejects archived projects
the same way `setMergePolicy` does.

Route (`apps/server/src/routes/projects.ts`, next to `/merge-policy`):
`PUT /api/projects/:id/high-risk-approval`, body `SetHighRiskApprovalRequestSchema = z.object({ required: z.boolean() })`
(`packages/shared/src/api/projects.ts`, next to `SetMergePolicyRequestSchema`). It uses `requireUser` and returns
`getProjectDetail`. The large switch keeps `PUT /api/projects/:id/merge-policy` (already owner only).

### 7. Project DTO and history (`packages/shared/src/api/projects.ts`, `apps/server/src/queries/misc.ts`)

- `ProjectDto`: `ownerApprovalHighRisk: z.boolean().optional()` (`p.owner_approval_high_risk !== false`),
  `ownerApprovalHighRiskChanged: z.object({ byName, at }).nullable().optional()`. Add a
  `(SELECT u.display_name … owner_approval_high_risk_changed_by)` select like `MERGE_CHANGED_BY_SQL`.
- `ProjectDetailResponse`: `ownerApprovalHistory: z.array(z.object({ setting: z.enum(['high_risk','large']), from: z.boolean(),
  to: z.boolean(), byName: z.string(), at: IsoTime })).default([])`. One query over
  `e.type IN ('ProjectHighRiskApprovalChanged','ProjectMergePolicyChanged')` for the project, newest 20. For large:
  `to = !mergeLargeWithoutApproval`, `from = previous !== undefined ? !previous : !to`. This is the project's audit view of
  the switches (there is no generic project audit page). `mergePolicyHistory` stays for `MergePolicyPanel`.

### 8. Daily report

`packages/shared/src/reporter/index.ts` `FloorDigestSchema` (all `.default(...)` so stored digests still parse):

```ts
/** Projects whose owner turned off owner approval for high-risk cards (a standing warning). */
highRiskApprovalOff: z.array(z.object({ projectKey: z.string(), projectName: z.string(), byName: z.string(), at: z.string().nullable() })).default([]),
/** High-risk cards finished since the last report without the owner approval because the switch was off. */
highRiskWithoutApproval: z.array(z.object({
  ref: z.string(), title: z.string(), projectKey: z.string(),
  categories: z.array(z.string()),      // readable labels; 'rated high by the reviewer' when no path category
  landed: z.string().nullable(),        // merge commit (short sha), PR url or pushed branch
  at: z.string(),                       // finalized_at
})).default([]),
highRiskWithoutApprovalMore: z.number().int().nonnegative().default(0),
```

`floorDigestIsEmpty`: add `(d.highRiskWithoutApproval ?? []).length === 0` (not the warning, D6).

`apps/server/src/ceo/digest.ts`, using the same `riskSince` window and limit as `highRiskMerges`:

```sql
SELECT c.ref, c.title, c.high_risk_paths, c.finalize_result, c.finalized_at, p.key
  FROM cards c JOIN projects p ON p.id = c.project_id
 WHERE c.org_id=$1 AND c.status='done' AND c.finalized_at > $2 AND c.owner_approval_reason = 'waived_high_risk'
 ORDER BY c.finalized_at DESC, c.id DESC
```

```sql
SELECT p.key, p.name, p.owner_approval_high_risk_changed_at AS at, u.display_name AS by_name
  FROM projects p LEFT JOIN users u ON u.id = p.owner_approval_high_risk_changed_by
 WHERE p.org_id=$1 AND p.status='active' AND p.owner_approval_high_risk = false ORDER BY p.key
```

Categories: get labels from `highRiskByCategory(paths)` (or the categories of `highRiskCategoriesOf` mapped to the labels
`high-risk.ts` already uses). Do not change that file. `landed`: `finalize_result.mergeCommit?.slice(0,10) ?? prUrl ?? pushedBranch ?? null`.

Renderers (wording from the card):
- Text template (`reporter/index.ts` near `:505`): when `highRiskApprovalOff` is not empty, add a line near the top:
  `Warning: owner approval for high-risk cards is off in KEY (turned off by NAME on DATE).` After "High-risk cards
  finished" add the section `## High-risk changes merged without owner approval` with
  `REF TITLE (KEY): categories; landed as LANDED at TIME`, plus "and N more".
- `apps/web/src/components/BaNote.tsx`: the same warning (role `note`, warning style) and a `Section` with the same title.
- The CEO's prose prompt gets the digest facts as they are. Check `ceo/report.ts` in case it lists sections by name.

### 9. Web

`apps/web/src/components/OwnerApprovalPanel.tsx`:
- Keep the "Every card" checkbox and its `canChange` rule as they are.
- Add two switches (checkbox/toggle, the panel's existing style): **High-risk cards** (`data-testid="owner-approval-high-risk"`,
  `project.ownerApprovalHighRisk ?? true`) and **Large cards** (`data-testid="owner-approval-large"`,
  `!(project.mergeLargeWithoutApproval ?? false)`). Both are enabled only when `project.myRole === 'owner'`. Otherwise they are
  read-only, with "Only the project owner can change these switches."
- Turning high-risk OFF first opens an in-panel confirm ("High-risk changes will merge after the full review without your
  approval. They are listed in the daily report. You will be asked to confirm it's you."). It then calls
  `useSetHighRiskApproval(projectId).mutate(false)`. The global step-up handler asks for the code or password and sends the
  request again; nothing extra is needed in the panel. ON calls `mutate(true)`. Large uses the existing `useSetMergePolicy`
  (`mutate(!on)`).
- While high risk is OFF, show a persistent warning (`role="note"`, `data-testid="owner-approval-high-risk-warning"`):
  "Owner approval for high-risk cards is off. Turned off by NAME on DATE." (from `ownerApprovalHighRiskChanged`).
- History `<details>` from `ownerApprovalHistory`.
- Rewrite the description: no longer "always needs it". Also update the badge text (for example "Every card" /
  "High-risk and large" / "High-risk only" / "Large only" / "Small low-risk cards are automatic").
- The panel renders only for lean projects (`leanTeam`). For other workflows, add the same high-risk switch and warning to
  `MergePolicyPanel.tsx` (it already holds the large one), or render a small shared `HighRiskApprovalSwitch` component in both.
  The builder picks one; a shared component is preferred.

`apps/web/src/api/queries/projects.ts`: `useSetHighRiskApproval(id)` → `put('/projects/${id}/high-risk-approval', { required })`.
It invalidates the project detail like `useSetMergePolicy`.

### 10. Text the agents see

`packages/shared/src/prompt/shift-prompt.ts:511` "It needs a second Opus approval and the owner's approval." becomes
"It needs a second Opus approval and, unless the project turned it off, the owner's approval." Update the comment at
`code-v6.ts:24` the same way.

### 11. Docs

`docs/USER-GUIDE.md`:
- `:648` settings list: "Owner approval after the review: two switches, *High-risk cards* and *Large cards* (both on by default),
  and *Every card* (4.26)."
- `:1214` daily report: add the warning and the "High-risk changes merged without owner approval" list.
- `:1230` and `:1232` (4.12): describe the switches. Remove "A high-risk change always needs it." and "A high-risk card still
  waits for you." (now true only while the switch is on).
- `:1561` (4.26 High risk): replace "and always the owner's approval; the project setting below cannot switch that off" with "and
  the owner's approval while **Owner approval for high-risk cards** is on (the default)".
- `:1565` (4.26 Owner approval): document both switches, the defaults, owner only, the step-up to turn high risk off, the audit
  history, the warning on settings and in the daily report, the daily-report listing, and that the review (including the second
  Opus approval) and every other gate stay.
- `:863` (DevOps merge-conflict auto-approval) does not change.
- `apps/web/src/help/articles/*` do not repeat the policy (checked). No change unless the builder finds one.

## Acceptance criteria → design

| Criterion | Where |
|---|---|
| Defaults unchanged (high-risk, large, Every card) | Column default `true`; `ownerApprovalSwitchesOf`; decision order (§3); `mergeGate` (§5) |
| Settings shows two switches next to Every card | §9 |
| High-risk OFF: not-large high-risk card merges with full review, no Desk item | §3 `waived_high_risk` → stage skipped (lean); §5 `waived_high_risk` (others). Second Opus approval unchanged (§4) |
| Listed in the next daily report with ref, title, categories, commit/PR | §2 marker, §8 query and renderers |
| Large OFF and high-risk ON: large-only merges, large+high-risk still needs approval | §3 / §5 order |
| OFF without fresh step-up refused; after step-up succeeds | §6 `requireStepUp` (403 `step_up_required`), web retry (§9) |
| Audit event with actor, time, setting, old/new; visible in history | §2 events (+`previous`), §7 `ownerApprovalHistory`, §9 history |
| Non-owner (incl. org manager) 403; UI read-only | §6 `ownedProject`; existing `setMergePolicy`; §9 |
| Warning on settings and in daily report while OFF, gone when ON | §9 warning; §8 `highRiskApprovalOff` |
| Workflow explicit approval step still stops | Only the built-in `owner_approval` decision and `mergeGate` change; `builderGatedForLanding` stays first |
| USER-GUIDE 4.26 updated | §11 |
| Unit tests | Below |

## Tests (unit only; the repository's DB-backed server tests count as unit)

- `packages/shared/test/lean-v6.test.ts`: `ownerApprovalSwitchesOf` defaults (`{}` → both ON; `merge_large_without_approval:true`
  → large OFF; `owner_approval_high_risk:false` → high OFF). Decision matrix: {neither, high-risk, reviewer-high, large,
  high+large} × {switches ON/OFF combinations} × {policy default/always}, with the expected `required` and `reason`. Explicit
  rows: high+large with high OFF and large ON → `large`, required; both OFF → `waived_high_risk`; `always` with both OFF → required.
- `packages/shared/test/reporter.test.ts`: the text includes the warning and the new section only when filled. An old digest
  without the fields parses. `floorDigestIsEmpty` is false with one waived merge and true with only the warning.
- `apps/server/test/` new `owner-approval-switches.test.ts` (model it on `merge-policy.test.ts` and
  `design-gate-owner-approval.test.ts`):
  - owner turns high OFF without fresh step-up → 403 `step_up_required`, nothing appended; with fresh `second_factor_at` → event
    with `previous:true, required:false, changedBy, stepUpAt`; ON again without step-up → event; unchanged → no event.
  - org Owner/Admin who is not the project owner, and a project member → 403 for both switches.
  - lean card with `high_risk=true`, tier small: switch ON → stage `owner_approval`; OFF → skips to `test_deploy`, reason
    `waived_high_risk`, no `DeskItemCreated`, still needed two review approvals.
  - non-lean: `mergeGate` matrix (reviewer `high` / large / both) × switches; `requestFinalize` with high OFF → `FinalizeRequested`
    with `waiver:'high_risk'`, card `owner_approval_reason='waived_high_risk'`, no desk item.
  - `builderGatedForLanding` with both switches OFF still returns `'approval'` (explicit approval unaffected).
  - `ownerApprovalHistory` lists both settings with from/to, name and time.
- `apps/server/test/reporter-detectors.test.ts`: high OFF + a finished waived card → in `highRiskWithoutApproval` with categories
  and `landed`, warning present; switch ON → both absent.
- Update the existing tests that set `merge_large_without_approval` or call `ownerApprovalDecision` with `largeWaived`.
- Web: `apps/web/src/test/owner-approval-panel.test.tsx`: both switches render ON by default; read-only for non-owner; OFF shows
  the confirm, then calls the API; warning with name and date when OFF. Extend `reporter.test.tsx` for the BaNote section.
- No E2E or integration suites (left for the tester: UAT with one high-risk card, as in the card's test plan).

## Risks

- **Silent widening:** reusing `merge_large_without_approval` means the new "Large cards" switch shows OFF for projects that
  already turned large merges loose. That is today's behaviour and is correct, but say so in the docs.
- **`ownerApprovalDecision` signature change:** every caller must pass `switches`. TypeScript catches them. The cast in
  `high-risk-check-config.test.ts` (`as never`) hides it, so fix that test by hand.
- **Event enum widening** (`waived_high_risk`, `waiver`): old servers never replay new events, so this is safe in this
  deployment model.
- **Step-up inside the transaction:** `requireStepUp` throws `HttpError`, `withAppendTx` rolls back, and nothing is appended.
  Intended.
- Digest window: a card waived but finalized before the switch went back ON is still listed, because the marker is per card.
  Intended.
