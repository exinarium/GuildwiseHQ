# Recipe dry run of a hand-written recipe reports `dry_run false`

## Question

`apps/server/test/delivery-recipe-review.test.ts`, "the dry run of a recipe written by hand" (Owner only, bound to the
hash; the run is a trial dry run) fails on Postgres 18: an `env='local'` row of `deploy_runs` has `dry_run = false`.

1. Does "Try" on a hand-written recipe start a real (non-dry) deploy?
2. If not, why does the test see `dry_run false`, and what is the right fix?
3. Does the sibling `requestSetupDryRun` (generated recipes) have the same problem?
4. The `deploy.trial` rpc requests a trial without `dryRun`. Is that a defect?

## Findings

### 1. Try never starts a real run (no safety defect)

Request path, read end to end:

| Step | Code | What happens |
| --- | --- | --- |
| Route | `routes/delivery.ts:398` `POST /api/projects/:id/delivery/recipe/dry-run` | calls `requestRecipeDryRun` |
| Try | `delivery/recipe-review.ts:132-170` | Owner only, hash bound, then `requestDeployRun({ trial: true, dryRun: true, expectHash })` |
| Run | `delivery/runs.ts:787` | `runDry = dryRun \|\| (trial && (production \|\| input.dryRun === true))` is always `true` for a Try |
| Event | `delivery/runs.ts:1018` | `DeployRunRequested.dryRun = runDry` |
| Row | `projections/delivery.ts:395-426` | `INSERT ... dry_run = p.dryRun` |
| Runner | `apps/runner/src/delivery/exec.ts:485` | `AOM_DEPLOY_DRY_RUN=1` |

The signing gate is also skipped only when `runDry` is set (`runs.ts:953`), and every queued Try gets `dryRun: true`.
**No code path queues a Try with `dry_run false`.** No escalation is needed.

### 2. Why the test sees `dry_run false`: a refused Try is stored as a non-dry row

Two things combine.

**(a) The test world removes the runner's commit-probe capability, so the Try is refused.**
`world.connectRunner` advertises `deploy-commit-probe:1` whenever the runner has `delivery:1`
(`test/helpers/world.ts:191-197`: "a runner that deploys also reads commits"). But the test file's `beforeEach` runs
`withFilesCap()`, which overwrites `workstation_capabilities` with `CAPS + recipe-files`. `CAPS`
(`delivery-recipe-review.test.ts:19`) has no `deploy-commit-probe:1`. So for target `p5-local`:

- `resolveDeployCommit` (`runs.ts:309`) → `commitProbe.probe` → `commit-probe.ts:72` returns `{ kind: 'outdated' }`
- → `commit_unresolved` ("the runner on the workstation ... is too old to read the branch")
- → `refuse(...)` at `runs.ts:839`. The route still answers 200, with outcome `refused`.

The test file was added on 2026-12-17 (514a0fcc4), after GWP-257 (2026-11-16) made every deploy without a named
commit probe the branch tip. It has never queued a run in this world.

**(b) A refused row never records `dry_run`.** This is the product defect.

- `refusedEvent` (`runs.ts:475-526`) carries `trial` but not `dryRun`.
- The `DeployRunRefused.request` schema (`packages/shared/src/events/delivery.ts:273-290`) has no `dryRun` field.
- The projection insert (`projections/delivery.ts:489-516`) leaves out `dry_run`, so the column default `false` is
  stored (`migrations/2224_delivery.sql:93`).

So the refused Try row is `trial: true, dry_run: false, hash: <hash>`, and the assertion at
`delivery-recipe-review.test.ts:311` fails.

What the user sees: `latestDryRuns` (`environments.ts:780-789`) reads `WHERE dry_run` and already selects
`refusal_detail` to show why a dry run was refused. Because of (b), a refused Try never appears on the
environment card. The Owner presses Try and no attempt or reason is shown. The run list (`queries.ts:37`) also shows the
refused Try as `dryRun: false`. This is wrong recording, not a real deploy: nothing was sent to a runner.

Neither fix alone is enough:

- Fixing (b) alone makes the test pass on a refused row. The test would then never prove that a Try queues a dry run.
- Fixing (a) alone makes the test pass, but the recording bug stays and nothing covers it.

### 3. Sibling `requestSetupDryRun` (`delivery/setup.ts:891-923`)

The shape is the same: `requestDeployRun({ trial: true, dryRun: true })`. Its queued runs are dry, and
`delivery-setup.test.ts:514-545` already asserts that the `deploy.exec` payload is `{ trial: true, dryRun: true, hash }`.
Defect (b) affects it too: a refused setup Try (for example no workstation or an outdated runner) is stored with
`dry_run false`. The same fix in `runs.ts` covers both paths, so `setup.ts` itself does not change.

### 4. `deploy.trial` rpc (`delivery/rpc.ts:204-219`): working as designed, out of scope

It requests `trial: true` without `dryRun`. For an unapproved recipe on a non-production target, `runDry` is false, so
the script runs for real. This is the documented design: `docs/design/ceo-front-door.md:771-773` ("Trials are allowed
only on a recipe that is `observed` ..., for envs whose target is not `production` ... Production gets
`AOM_DEPLOY_DRY_RUN=1` only") and `docs/ARCHITECTURE.md:2681` ("a real trial of a non-production environment of a recipe
that is not approved yet"). The comment at `runs.ts:786` agrees: unapproved trials never touch *production* except as a
dry run. It is DevOps' recipe-authoring trial (owner turn only), not the Try button. **No change.** If the owner wants
DevOps trials of hand-written scripts to be dry runs too, that is a product decision for a separate card.

## Options

| Option | Test passes | Proves a Try queues dry | Fixes the recording bug | Verdict |
| --- | --- | --- | --- | --- |
| A. Only add `dryRun` to refused rows | yes, on a refused row | no | yes | not enough |
| B. Only give the test world the probe capability | yes | yes | no | not enough |
| **C. Both, plus tighten the test and add refused-Try tests** | yes | yes | yes | **recommended** |

Option B changes the test's setup, not its expectations. It makes `withFilesCap` match the runner the world connected
(`connectRunner` adds `deploy-commit-probe:1`). All assertions stay, and new ones are added. Nothing is loosened.

## Design (option C)

Make two commits on the card branch, both on the PR #36 branch (target `development`).

### Commit 1: a refused dry run is recorded as a dry run (product fix and its tests)

**`packages/shared/src/events/delivery.ts`**: in `DeployRunRefused.request`, next to `trial`:

```ts
          trial: z.boolean().default(false),
          /** The request only checks (AOM_DEPLOY_DRY_RUN=1): a refused Try is still a dry run. */
          dryRun: z.boolean().default(false),
```

The default `false` keeps old events valid. A projection rebuild gives them `false`, the same value they hold today.

**`apps/server/src/delivery/runs.ts`**

- `refusedEvent`: add `dryRun: boolean` to `req` and put `dryRun: req.dryRun` into `payload.request`.
- `refuseAll`: add `dryRun?: boolean` to `extra`. Pass `dryRun: extra.dryRun ?? (input.trial === true && input.dryRun === true)`.
  A non-trial request is never dry (`runDry` needs `trial`), so the default matches `runs.ts:787` for every refusal that
  comes before the recipe is read.
- The `refuseAll` calls after the trial branch has set `dryRun` (from `unknown_env` at about `runs.ts:666` through
  `target_not_in_recipe` at about `runs.ts:717`) pass `dryRun: dryRun || (trial && input.dryRun === true)`. This covers an
  approved-recipe trial, which is always dry (`runs.ts:623`).
- In the target loop, compute `runDry` **before** `refuse` is defined. Today it is computed after the `'missing' in t`
  refusal. `production` is `false` for a missing target, so the formula still holds. Add `dryRun: runDry` to `base`:

```ts
    const production = !('missing' in t) && !!t.production;
    // Trials of an unapproved recipe never touch production: only a dry run (AOM_DEPLOY_DRY_RUN=1) may.
    const runDry = dryRun || (trial && (production || input.dryRun === true));
    const base = { ..., trial, dryRun: runDry, releasedBy: env.releasedBy, ... };
```

  Then every per-target `refuse(...)` (unknown_target, no_workstation, runner_outdated, commit_unresolved,
  commit_not_allowed, signing, run_in_progress) carries it. Keep `if (runDry) dryRuns = true;` where it is now, after the
  missing-target `continue`, so the result message does not change.

**`apps/server/src/projections/delivery.ts`** (`DeployRunRefused`): add `dry_run` to the column list and pass
`r.dryRun ?? false`. Watch the parameter numbering: the insert uses `$18` for the timestamps and `$19-$21` after it. Add
the new parameter as `$22` so the existing numbers stay as they are.

**Tests (server, Postgres). They must fail before the fix and pass after it.**

In `apps/server/test/delivery-recipe-review.test.ts`, describe "the dry run of a recipe written by hand":

- New: "a Try the runner cannot take is still recorded as a dry run". Remove the probe capability (set
  `workstation_capabilities` to `CAPS` without `deploy-commit-probe:1`, which is the world as it is today), POST the Try,
  and expect status 200. Then read the row for `env='local'` and expect
  `{ status: 'refused', refusal: 'commit_unresolved', trial: true, dry_run: true, hash }`. On the old code `dry_run` is
  `false`.
- New: a refused Try appears on the card. After the refusal above, `GET /environments/status` for `local` has a
  `dryRuns[0]` with `status: 'refused'`. This shows the user-visible effect. Check the DTO field name in
  `environments.ts:910-920`.

In `apps/server/test/delivery-setup.test.ts` (or `delivery-setup-review.test.ts`, wherever a setup world is at hand):

- New: a refused setup Try (generated recipe) is recorded with `trial: true, dry_run: true`. Use the same refusal by
  capability, or a stopped runner.

Optional unit-level check: `DeployRunRefused` parses an old payload without `dryRun` as `dryRun: false`.

### Commit 2: the hand-written Try test runs against a runner that can read commits

**`apps/server/test/delivery-recipe-review.test.ts`**

- Import `DEPLOY_COMMIT_PROBE_CAPABILITY` from `@aom/shared` and add it to `CAPS`, with a one-line comment that
  `connectRunner` advertises it for a deploying runner and `withFilesCap` must not remove it.
- Do not change any existing expectation of "Owner only, bound to the hash; the run is a trial dry run". Tighten it:
  - every `env='local'` row also has `status` not equal to `'refused'`;
  - a `deploy.exec` command reaches the fake runner with payload `{ trial: true, dryRun: true, hash }`. Use
    `until(() => commands('deploy.exec').length > 0, ...)` as `delivery-setup.test.ts:525-529` does.
- The refused-Try test from commit 1 now removes the capability explicitly in its own body, because `CAPS` has it again.

`delivery-setup.test.ts:525-529` already covers the queued generated-recipe Try. Add a `deploy_runs` check there:
`dry_run = true` and `trial = true` for the rows it queued. Then both origins are asserted on the stored row as well as
on the command.

Order: if the builder makes commit 2 first, the old test passes before the product fix. The new refused-Try test is
what proves the defect: it fails on the old `runs.ts` and passes on the new one. Run it once on the old code and note
the failure in the handoff.

## Acceptance criteria mapping

| Criterion | Where it is met |
| --- | --- |
| Card records whether Try started a non-dry run, with evidence | Findings 1 and 2 (card comment posted too): no. The row was a refused Try stored with the column default. |
| "the dry run of a recipe written by hand" passes, still asserting `dry_run true` | Commit 2 (world has the probe capability; assertions kept and tightened) and commit 1 (refused rows correct) |
| Try on hand-written **and** generated recipes both queue `dry_run true` | Hand-written: commit 2 (row and `deploy.exec` payload). Generated: `delivery-setup.test.ts` already checks the payload, plus the new row check |
| A real defect gets a test that fails on old code | The refused-Try tests in commit 1 (`dry_run` false → true) |
| Nothing removed, skipped or loosened; own commit on the PR #36 branch | Only additions and the capability fix in `CAPS`; two commits |

## Risks

- **Refused Tries now show on the environment card.** This is intended: `latestDryRuns` already selects
  `refusal_detail`. `triedHere` (`environments.ts:924`) and approval (`recipes.ts:541`) need `status = 'succeeded'`, so a
  refused dry run can never count as tried or unlock approval.
- A `refuseAll` refusal has `target_name = ''`. If a dry run is refused that way, `DISTINCT ON (env, target_name)` shows
  it as an entry with no target. This is rare for a Try, because `requestRecipeDryRun` has already checked the recipe
  and hash. If the card shows an empty target badly, the web can fall back to the environment name, but no web change is
  needed for this card.
- The event schema change is additive with a default, so old events replay unchanged. No migration is needed: the
  column exists.
- `deploy.trial` stays a real non-production trial by design (finding 4).

## Out of scope

- The other ten failures of GWP-328.
- Any change to `deploy.trial` semantics (owner decision if wanted).
- Web changes (`useRecipeDryRun` request shape is unchanged).
