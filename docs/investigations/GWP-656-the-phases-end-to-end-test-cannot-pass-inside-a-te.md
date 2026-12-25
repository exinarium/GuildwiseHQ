# The phases end-to-end test cannot pass inside a tester shift

Design for a tests-only fix in the `e2e` package. Base commit `e89dc7e18`.

## Question

`e2e/tests/phases.spec.ts` leaves out the owner's DevOps grant inside an agent session (`IN_AGENT_SESSION`), but AC4 waits
for a phase deploy that only a DevOps shift can run. The nested runner refuses that shift ("DevOps is not granted to this
agent on this workstation"), AC4 times out after 120 s and, because the spec is serial, AC5 to AC7 never run. What is the
smallest change that makes the spec pass in a tester shift and keeps the whole spec running outside one? Which other specs
have the same gap?

## Findings

### How the grant is enforced

- `apps/runner/src/policy/gate.ts:682` `gateDevopsShift` refuses every DevOps shift whose agent has no local grant
  (`policy.devops.agents[orgId] === agentId`). `routeDevopsShift` (`apps/runner/src/policy/devops-route.ts`) calls it first
  for every `kind: 'devops'` shift, scans included. The mock runner (`AOM_RUNNER_MOCK=1`) grants nothing by itself, so a
  spec gets a DevOps shift to run only by calling `grantDevops` (`e2e/support/runner.ts:119`) before the runner starts.
- `grantDevops`, `ownerSetupBeforeStart`, `approveHeld`, `denyHeld`, `maintenanceSwitch` and `writeOwnerPolicy` all call
  `assertOwnerTerminal()`, which throws inside an agent session. So requirement 4 (never write a grant in a session) is
  already enforced by the helpers; the fix only has to keep the calls out of the session path.

### phases.spec.ts today

- Setup (`phases.spec.ts:136`): `ownerSetupBeforeStart` and `grantDevops` sit inside `if (!IN_AGENT_SESSION)`. Correct, keep.
- AC1 to AC3 need no DevOps shift (deploy target row, intake proposal, two cards to Done, approve on the Desk).
- AC4 waits for `reporting_results`/`done` and asserts one DevOps request in state `done`: needs the DevOps shift.
- AC5 needs a DevOps shift too (the failing deploy is a DevOps request that must run and fail).
- AC6 and AC7 do not themselves need DevOps, but the card asks to skip AC4 to AC7 and its acceptance criteria say so.
  They also run after P1's refused deploy, with the workstation in a state the spec was not written for. Follow the card:
  skip all four. (If someone later wants AC6/AC7 back in shifts, that is a separate change with its own in-shift proof.)
- Side effect of today's failure: the `reporter` project depends on `phases`, and `hygiene`, `interests`,
  `interests-migration`, `ranking`, `polish`, `platform`, `org-members`, ... depend on `reporter` in a chain. A failed
  `phases` makes all of them "did not run" in a tester shift. Skipped tests are not failures, so the fix also unblocks
  that chain.

### The existing pattern

- `IN_AGENT_SESSION` and `LOCAL_APPROVAL_REASON`: `e2e/support/env.ts:339` and `:345`.
- Per-test skip as the first statement of the test body: `journey-waits.spec.ts:638/668/706`, `devops.spec.ts:233`,
  `hygiene.spec.ts:163`, `test-loop.spec.ts:572`, `devops-cancel.spec.ts:539`:
  `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON);`
- Whole-spec skip (top level): `storage-vault.spec.ts:16`. Not wanted here (AC1 to AC3 must run).
- `LOCAL_APPROVAL_TEST_PROJECTS` in `e2e/support/outside-session.ts:18`; `OUTSIDE_SESSION_PROJECTS` spreads it, and
  `scripts/outside-shift.ts` passes each as `--project=<name>`. `playwright.config.ts` only filters whole-spec
  `LOCAL_APPROVAL_PROJECTS` out of shift runs, so `phases` keeps running in shifts.
- `e2e/support/outside-session.test.ts:53` already checks that every listed project exists in the config
  (`name: 'phases'` is at `playwright.config.ts:139`).

### Audit of the other specs

Method: every call of an owner-only helper (`grantDevops`, `ownerSetupBeforeStart`, `approveHeld`, `denyHeld`,
`maintenanceSwitch`, `writeOwnerPolicy`, `approveVaultsBeforeStart`) and every spec that skips with
`LOCAL_APPROVAL_REASON`, checked against the skips and against `LOCAL_APPROVAL_TEST_PROJECTS`/`LOCAL_APPROVAL_PROJECTS`.
A spec that never calls `grantDevops` cannot depend on the grant in a way this card can fix: it would fail outside a shift
too, so skipping it in a shift would hide a different defect.

| Spec | Grant / local approval write | Skips in a session | In the outside list | Verdict |
|---|---|---|---|---|
| phases | grant + setup in `if (!IN_AGENT_SESSION)` | **no** (AC4 to AC7) | **no** | **fix** |
| journey-waits | `approveHeld` at :655, in a test that skips (:638); :668 and :706 skip too | yes | **no** | **fix: add to the list** (its three local-yes tests never run anywhere today) |
| devops | grant + setup in `if (!IN_AGENT_SESSION)` (:115); `approveHold` called only from AC5a/b/c and reset, all skip; vault approval in the skipped setup (:83) | yes (AC5a :233 and the rest) | yes | ruled out: AC5a already skips (the GWP-183 timeout was before the skip existed) |
| hygiene | grant + setup in `if (!IN_AGENT_SESSION)` (:115) | AC1 to AC6 (:163 to :344); AC7 (:396) only sets the cadence on the Workstations page, needs no DevOps | yes | ruled out: AC1 already skips; AC7 correctly runs |
| devops-cancel | `grantDevops` :556 and `denyHeld` :614 inside the test that skips at :539; `denyHeld` :952 inside the test that skips at :750 | yes | yes | ruled out |
| test-loop | grant + setup in `if (!IN_AGENT_SESSION)` (:124); `approveHeld` :586 in the test that skips at :572 | yes | yes | ruled out |
| maintenance-vault-file | grant, setup, `approveHeld`, `maintenanceSwitch` | whole spec (:22) | `LOCAL_APPROVAL_PROJECTS` | ruled out |
| storage-vault, approval-passkey | `writeOwnerPolicy` / passkeys | whole spec | `LOCAL_APPROVAL_PROJECTS` | ruled out |
| research, architect, interests, interests-migration, ranking, project-convert (`convert`) | `approveVaultsBeforeStart` | yes | yes | ruled out |
| desktop-safety | writes a fake `policy.json` in its own temp folder, no runner helper | n/a | n/a | ruled out (not a runner approval) |
| guide-screenshots | `approveVaultsBeforeStart` | no | no | ruled out: the `guide` project exists only with `AOM_E2E_GUIDE=1` and is never part of `pnpm e2e` or a shift run |
| run-steps ("Scan with DevOps") | none | no | no | left alone, follow-up: the scan is a DevOps shift and the gate refuses it without a grant, and the spec never grants (ledger f44f402e reports it failing in shifts on `devops_blocked`). If it also fails outside a shift, the cause is a missing grant in the spec, not a missing skip; a skip would hide that. Suggested on the backlog. |
| other specs that create DevOps requests without a grant (sharing, intake, sandbox, workability, outbox, hr, org-designer, operator-loop, housekeeping, ada-devops-follow, devops-runtimes, devops-codex-refused, crews, budgets, schedules, polish, team, office-only, ceo-chat, release-docs-prep, dependency-kind) | none | n/a | n/a | ruled out: no grant is written anywhere, so none can depend on it (they assert the request row, a park, a refusal or an inserted row) |

## Options

1. **Per-test skip in phases AC4 to AC7 + list entry (chosen).** Same mechanism and reason as the other specs, four
   one-line skips, one list entry. Shift run: AC1 to AC3 pass, AC4 to AC7 skip at once. Outside: unchanged.
2. Whole-spec skip and `LOCAL_APPROVAL_PROJECTS`: loses AC1 to AC3 in shifts and drops `phases` (and with it the
   `reporter` chain) from shift runs. Rejected by the card.
3. A `test.describe` group around AC4 to AC7 with one skip: smaller, but `describe.configure({ mode: 'serial' })` is file
   level and moving four tests into a block re-indents ~160 lines. More diff, same effect. Rejected.
4. Write the grant some other way in a session: forbidden (requirement 4) and refused by the runner anyway.

## Design

All changes are under `e2e/` (the project's E2E paths), so this is a tests-only build.

### 1. `e2e/tests/phases.spec.ts`

- Import line 7: add `LOCAL_APPROVAL_REASON`:
  `import { ADMIN, BASE_URL, IN_AGENT_SESSION, LOCAL_APPROVAL_REASON, PHASER, paths } from '../support/env.ts';`
- First statement of each of AC4 (:335), AC5 (:394), AC6 (:433), AC7 (:465):
  ```ts
  test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON);
  ```
- One short comment above AC4, in the file's style, e.g.:
  ```ts
  // AC4 to AC7 run the follow-ups: the deploy is a DevOps shift, which needs the owner's DevOps grant (written in setup
  // only outside an agent session). Inside one they skip; `pnpm -C e2e outside-shift` runs them.
  ```
- Do not touch the setup guard, timeouts or assertions.

### 2. `e2e/support/outside-session.ts`

Add `'phases'` and `'journey-waits'` to `LOCAL_APPROVAL_TEST_PROJECTS`. Order: dependency order of the existing list, so
`'phases'` before `'hygiene'` (hygiene depends on reporter, which depends on phases) and `'journey-waits'` at the end:

```ts
export const LOCAL_APPROVAL_TEST_PROJECTS = [
  'devops',
  'devops-cancel',
  'phases',
  'hygiene',
  'test-loop',
  'research',
  'architect',
  'interests',
  'interests-migration',
  'ranking',
  'convert',
  'journey-waits',
];
```

### 3. A guard unit test in `e2e/support/outside-session.test.ts`

The bug class is "a spec needs the owner's approval but the lists do not know it". Add one `node:test` case next to
:53 that reads `playwright.config.ts` and the spec files:

- map each config project to its spec: `/name: '([^']+)',\s*testMatch: '([^']+\.spec\.ts)'/g` (the `\s*` covers the
  multi-line entries such as `maintenance-vault-file`);
- for each spec under `tests/` that contains `LOCAL_APPROVAL_REASON`, its project must be in `OUTSIDE_SESSION_PROJECTS`
  (fails today for `journey-waits`);
- for each spec that calls `grantDevops(`, the spec must contain `LOCAL_APPROVAL_REASON` (fails today for `phases`).

Run it with `pnpm -C e2e test:unit` (no server, no browser).

### 4. `e2e/README.md` (docs)

"What skips inside a session" (:126): add `phases` (AC4 to AC7: the phase follow-ups need a DevOps shift, which needs the
owner's DevOps grant) and `journey-waits` (its three outbound-webhook tests that need the owner's local yes on a private
endpoint). Line :82 to :86 needs no change.

## Risks

- `pnpm -C e2e outside-shift` now runs `journey-waits` in full. If it has unrelated outside failures they show there;
  report them, do not skip.
- `--project=phases` pulls its dependency chain (`intake` → `research` → `sharing` → `devops` → `chat` ...). All are in
  the outside run already, so its duration barely changes.
- In a shift, P1's deploy is still dispatched after AC3 approves and refused by the runner. Nothing later in the file
  waits on it after the skip; the runner's refusal stays as it is (the card forbids changing it).

## Acceptance criteria mapping

| AC | Covered by |
|---|---|
| In a shift: AC1 to AC3 pass, AC4 to AC7 skip with the reason, no 120 s wait, no failure | Design 1 (skip is the first statement, so it ends at once). Tester: `pnpm -C e2e exec playwright test --project=phases --no-deps` in the shift. |
| Outside a shift: AC1 to AC7 run and pass with the grant | Design 1 changes nothing when `IN_AGENT_SESSION` is false; the setup guard is untouched. Proven by `outside-shift` (DevOps or the owner, as on GWP-249). |
| `LOCAL_APPROVAL_TEST_PROJECTS` contains phases; `outside-shift` runs it | Design 2; unit test :53 plus the new guard test. |
| No grant or approval write in a session | Helpers already throw (`assertOwnerTerminal`); diff adds no write; the guard test ties every `grantDevops` spec to the skip. |
| Other specs: fixed or ruled out; devops AC5a and hygiene AC1 named | Audit table above (journey-waits fixed, devops AC5a and hygiene AC1 ruled out, run-steps left with a follow-up). Post the table summary in the card thread. |
| Tests that need no grant are not skipped | Only AC4 to AC7 get a skip; hygiene AC7 and all other tests unchanged. |
