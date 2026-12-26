# E2E: give the test runner the DevOps grant

## Question

`e2e/tests/devops.spec.ts` AC5a-c fail on every run because the nested "Dev Box" runner refuses the DevOps shift with
`devops_blocked` "DevOps is not granted to this agent on this workstation". The specs chained after it are skipped. How do we
give the e2e DevOps agent its local grant from the e2e harness, outside any agent session, through the runner's own policy
write path, without weakening the production gate?

## Findings

### F1. Why the grant is missing

- Since 2623171c6 ("every test runner gets its own policy folder") each e2e runner reads and writes
  `${home}-policy/policy.json` (`AOM_RUNNER_POLICY_DIR`, set by `runnerEnv` in `e2e/support/runner.ts`). Before the first
  start, nothing in the harness writes `devops.agents` for the Dev Box runner. The only pre-start write in `devops.spec.ts`
  is `approveVaultsBeforeStart`, which writes `{ version, vaultRemotes }` (and only outside an agent session).
- `gateDevopsShift` (`apps/runner/src/policy/gate.ts:682`) refuses any DevOps shift unless
  `policy.devops.agents[orgId] === agentId`. The refusal comes back as `devops_blocked` and the server parks the
  workstation's DevOps work (a460d3dd2 added the parking; the refusal itself is older).

### F2. When the agent id is known, and when the runner reads the grant

- The server creates the workstation's DevOps agent **at pairing**, not on the first connection. The combined harness relies
  on this: `e2e/combined/support/host.ts` `startHost` runs `pairRunner`, then reads `devopsAgentOf(workstationId)`
  (`e2e/combined/support/flow.ts:193`), then writes the policy, then starts the runner. So the grant can be written
  between `pairRunner` and `startRunner`, which is before the first start.
- The runner reads the policy **per shift**: `FileAuthority.devopsGranted` → `PolicyStore.get()`, which re-reads when the
  file's mtime, size or inode stamp changes (`apps/runner/src/policy/store.ts`). A grant written after the start would also
  be seen without a restart. Writing it before the start is still simpler, because no shift is ever refused, so the server
  never parks DevOps.

### F3. The existing write path, before and after the first start

- `guildwise-runner devops grant <org> --agent <id>` (`apps/runner/src/policy/cli.ts:356`) runs
  `PolicyStore.update(p => grants.devopsGrant(p, org, agent))`. `devopsGrant` sets `devops.agents[orgId] = agentId`, a
  map keyed by organization, so writing it twice leaves exactly one entry.
- `PolicyStore.writeSealed` calls `assertNotAgentSession()`. Before the first start there is no key, so it writes the
  unsealed "legacy" body, which the runner adopts and seals at its first start. After the start it seals with the key. Both
  cases are the product's own path. `devops-cancel.spec.ts:557` already uses this CLI on a started runner.
- `readPolicy`/`PolicyStore.read` accepts a pre-start unsealed file (`check === 'no_key'`, no `integrity`, no
  `toolchainPins`, no seal marker). So a CLI grant after `approveVaultsBeforeStart` keeps the vault approvals and adds the
  grant.

### F4. The grant alone does NOT make AC5a-c pass (the most important finding)

In mock mode every DevOps **request** shift is held for a local yes, even with the grant:

- `routeDevopsShift` (`apps/runner/src/policy/devops-route.ts`): with the grant, a `kind: 'devops'` request shift with no
  safety box goes to `heldTask(...)`. `heldTask` forces `devopsRequests: 'ask'`, so `route: 'hold'`.
- In mock mode `boxMissing(msg)` (`runner.ts:4858`) always returns "the mock runtime has no safety box": `MockAdapter` has no
  `boxMissing()`, so `boxBroken` is false. This is the hold branch, not the refusal.
- `FileAuthority` never implements `autoApprove`, so `startShiftGated` calls `holdDevopsShift` and the runner logs
  `held devops.task <id>`.
- `devops-cancel.spec.ts` (around line 505) documents and asserts this: "the mock runtime has no safety box, so every
  DevOps request is held on the workstation for a local yes".

AC5a, AC5b (after the Desk approval) and AC5c each wait up to 60 s for `status = 'done'`, which will not happen while the
item is held. So each test also needs **the owner's local yes**: `guildwise-runner approve <hold id>`.

`approve` (`cli.ts:169`) has two preconditions:

1. A terminal: `confirm()` throws "this needs a person at a terminal" when there is no TTY. The combined harness already
   does this with `script -qec '<node> <runner bin> ...' /dev/null`, typing `yes` on stdin
   (`e2e/combined/support/host.ts:311` `runnerCli`).
2. Setup done: `if (setupPending(policy)) throw 'setup pending ...'`, and `setupPending = !policy.setupDone`. The Dev Box
   policy has no `setupDone`, so the policy must say `setupDone: true` before the first start. Only `guildwise-runner setup`
   sets it in the product (`setup.ts:468`). That command also checks the runner user, Docker groups and bwrap, and installs
   yt-dlp and browsers, so it is not usable in e2e. The combined harness writes `setupDone: true` into the pre-start policy
   (`policyJson` in `host.ts:113`), which the runner adopts and seals. That is the existing e2e pattern.

A held request does not add a `DevOpsApprovalNeeded` event or a `subkind='devops'` desk item. The server records it in
`workstation_holds` with a desk item of subkind `workstationHold` (`apps/server/src/commands/workstation-holds.ts:265`).
So the AC5b and AC5c counts of `DevOpsApprovalNeeded` and `subkind='devops'` stay valid.

### F5. Hygiene is affected in the same way

`hygiene.spec.ts` (chained after devops: devops → sharing → research → intake → phases → reporter → hygiene) pairs its own
runner ("Hygiene Box", `paths.runnerHome('hygiene')`) and runs DevOps hygiene requests on it. `routeDevopsShift` first calls
`gateDevopsShift` (grant required), then `gateHygiene`. That runs without asking only with `hygiene: 'run'` **and**
`setupDone: true`, and otherwise holds for a local yes each time. Once devops passes, hygiene will run and fail on its own
missing grant. It needs the same pre-start owner setup (grant, `setupDone: true`, `hygiene: 'run'`). It then needs no
per-request approvals, which it could not easily give, because `runHygiene()` runs several times.

### F6. Agent sessions (tester shifts)

`assertNotAgentSession` refuses every policy write when `AOM_SHIFT_TOKEN` or `AOM_SHIFT_ID` is set. The project's settled
rule is: specs that need a local approval on their own test runner skip inside a tester shift with `LOCAL_APPROVAL_REASON`
(`e2e/support/env.ts:339`), and DevOps runs them outside the sandbox (decision of 2026-12-09 on GWP-175, commit
2623171c6). So the grant, `setupDone` and the approvals are **skipped**, not forced, inside a shift. `writeOwnerPolicy` says
"it refuses ... and clears no variable". The new helpers follow that rule.

Note: `devops-cancel.spec.ts` clears `AOM_SHIFT_ID`/`AOM_SHIFT_TOKEN` in its CLI env (`OWN_TERMINAL`) and so writes the
grant even inside a shift. That conflicts with the rule above. It is pre-existing and outside this card (raised as a backlog
suggestion), and the new code must not copy it.

### F7. Other specs

- `sharing`, `architect`, `polish`, `platform`, `convert` (project-convert), `org-chart`, `installer`, `tour`: none of them
  runs a DevOps shift on its own runner (sharing only switches the DevOps runtime to mock; polish and org-chart only read
  DevOps agents). They were skipped only through the project dependency chain. Once devops passes they run, and no change
  is needed. Any failure they show is unrelated and goes in the PR.
- `devops-cancel.spec.ts` grants for itself (F6 note). No change.
- `e2e/combined/specs/a-devops.spec.ts`: `startHost` already writes the grant (and `setupDone`, `devopsRequests: 'auto'`)
  before the first start, and it uses a real box (fake claude plus bwrap). No change. Its known blocker is the bwrap
  preflight in the tester sandbox, which is unrelated.
- Toolchain trust (requirement 4): **not needed**. `toolchain trust` and `toolchain approve` are about toolchains that
  DevOps registered (Forge). The core devops and hygiene specs run the mock runtime and register none. Only the combined
  C4 test approves a toolchain, through its own CLI step. Say so in the PR.

## Options

| | Option | Verdict |
|---|---|---|
| A | Harness writes the grant via `guildwise-runner devops grant` after pairing, before the first start; owner pre-start settings (`setupDone`, `hygiene`) through the existing pre-start adoption (`writeOwnerPolicy`); AC5a-c give the local yes through `guildwise-runner approve` in a terminal (`script`) | **Recommended.** Product paths only, no runner change, the same pattern as the combined harness |
| B | Write the grant in a raw pre-start `policy.json` (like `combined/support/host.ts`) | Works (the runner adopts and seals it), but the card asks for the grant CLI or its write function. A is equally simple |
| C | Grant after the start, then restart the runner (as `devops-cancel` does) | Unneeded: the store re-reads per shift. A refused first shift would also park DevOps on the server |
| D | Give `MockAdapter` a `boxMissing() => null`, or add an `autoApprove` for e2e, so holds run unasked | **Rejected.** Runner product code and an e2e-only bypass (constraint 5) |
| E | Run `guildwise-runner setup --yes ...` to set `setupDone` | Rejected. It probes the runner user, Docker groups and bwrap and installs tools; heavy and machine-dependent |
| F | Clear the session variables so the grant works inside a tester shift | Rejected. It defeats `assertNotAgentSession` (constraint: the guard stays as it is) |

## Recommendation and design (option A)

All edits are under `e2e/**`. No runner, server, gate, seal or guard code changes, and no unit test under
`apps/runner/src/policy` or `apps/runner/test` is touched.

### 1. `e2e/support/runner.ts`: three helpers

```ts
/** Refuses inside an agent session, like the runner's own guard; clears no variable. */
function assertOwnerTerminal(): void {
  if (process.env.AOM_SHIFT_TOKEN || process.env.AOM_SHIFT_ID)
    throw new Error('the local approval settings are never written from an agent session');
}

/** The runner of `home` has started (and sealed its policy) already. */
export const runnerStarted = (home: string): boolean =>
  existsSync(join(runnerPolicyDir(home), 'policy.key')) || existsSync(join(home, 'keys', 'policy-sealed'));

/**
 * The owner's choices made at setup, written before the runner's first start (the runner adopts and seals them then):
 * merged into whatever this run already wrote there (the vault approvals), never replacing it.
 */
export function ownerSetupBeforeStart(
  home: string,
  settings: { setupDone?: true; hygiene?: 'run' | 'ask' },
): void {
  assertOwnerTerminal();
  if (runnerStarted(home)) throw new Error(`the runner of ${home} has started already: set this before its first start`);
  const file = join(runnerPolicyDir(home), 'policy.json');
  const cur = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { version: 1 };
  writeOwnerPolicy(runnerPolicyDir(home), { ...cur, ...settings });
}

/** `guildwise-runner devops grant <org> --agent <agent>` on the runner of `home`, as the owner would type it. */
export function grantDevops(home: string, grant: { orgId: string; agentId: string }): string {
  assertOwnerTerminal();
  return execFileSync(
    'node',
    [paths.runnerBin, 'devops', 'grant', grant.orgId, '--agent', grant.agentId],
    { env: runnerEnv(home), encoding: 'utf8' },
  );
}

/** `guildwise-runner approve <id>` at a terminal (it asks; `yes` is typed), as the owner would. Linux and macOS. */
export function approveHeld(home: string, holdId: string): string {
  assertOwnerTerminal();
  const quote = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;
  const cmd = [process.execPath, paths.runnerBin, 'approve', holdId].map(quote).join(' ');
  const args = process.platform === 'darwin' ? ['-q', '/dev/null', 'sh', '-c', cmd] : ['-qec', cmd, '/dev/null'];
  const r = spawnSync('script', args, { env: runnerEnv(home), input: 'yes\n', encoding: 'utf8', timeout: 60_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.replace(/\r/g, '');
  if (r.status !== 0) throw new Error(`approve ${holdId} failed (${r.status}): ${out}`);
  return out;
}
```

Notes for the builder:

- `writeOwnerPolicy` already refuses in an agent session and creates the folder with mode 700 and the file with mode 600.
  Keep `approveVaultsBeforeStart` as it is. Optionally let it use `runnerStarted` (no behaviour change).
- Order inside one runner home: `approveVaultsBeforeStart` (if any), then `ownerSetupBeforeStart`, then `grantDevops`,
  then `startRunner`. The grant goes last: it is the CLI write, and it reads the merged pre-start file through
  `PolicyStore.read`.
- `grantDevops` is safe twice in a row (the map key is the organization). After the first start it seals with the key
  (the same CLI the owner uses).
- Do not import `support/db.ts` into `runner.ts`, so `runner.test.ts` stays free of a pg pool. The spec looks the agent up
  itself.
- Hold lookup: move `heldOnWorkstation` from `devops-cancel.spec.ts` into a support helper only if the tester wants it.
  Otherwise devops.spec uses a local helper: the `workstation_holds` row for `(workstation_id, devops_request_id)` with
  `closed_at IS NULL`, plus the runner log line `held devops.task <hold_id>` (the log file is `${HOME}.out.log`).

### 2. `e2e/tests/devops.spec.ts` (an existing spec: recorded for the tester with `aom e2e-change`)

- **AC1**, between `pairRunner(...)` and `startRunner({}, HOME)`, outside an agent session only:
  ```ts
  if (!IN_AGENT_SESSION) {
    const ws = await waitFor('Dev Box row', () => q<{ id: string }>(`SELECT id FROM workstations WHERE name='Dev Box'`), (r) => r.length === 1, 30_000);
    const ops = await waitFor('its DevOps engineer', () => q<{ id: string; org_id: string }>(
      `SELECT id, org_id FROM agents WHERE is_devops AND status='active' AND workstation_id=$1`, [ws[0]!.id]), (r) => r.length === 1, 30_000);
    ownerSetupBeforeStart(HOME, { setupDone: true });
    grantDevops(HOME, { orgId: ops[0]!.org_id, agentId: ops[0]!.id });
  }
  ```
  (Scope the workstation lookup to this spec's user or org if the name is not unique in the run's database.)
- **AC5a, AC5b, AC5c**: start with `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)`. After the request is dispatched,
  wait for its hold, call `approveHeld(HOME, holdId)`, then keep the existing waits for `done` and the existing assertions:
  - AC5a: wait for the one `devops_requests` row of the workstation, then its hold → approve → the existing `status='done'` wait.
  - AC5b: after the Desk "Approve" click, wait for the hold of the `install docker` request → approve → the existing `data-status='done'` wait.
  - AC5c: after `POST /api/devops/requests`, wait for the hold of `install docker compose` → approve → the existing wait.
    `DevOpsApprovalNeeded` stays at `approvalsBefore` (a local hold is not that event).
- **"reset wipes the DevOps sandbox"**: `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)`. Its sandbox folder exists only
  after a DevOps shift ran, so inside a shift it would fail and skip the whole chain again.

### 3. `e2e/tests/hygiene.spec.ts` (an existing spec: `aom e2e-change`)

- In the setup test, between `pairRunner(...)` and `startRunner(...)`, outside an agent session: look up the Hygiene Box
  DevOps agent (as above), then `ownerSetupBeforeStart(HOME, { setupDone: true, hygiene: 'run' })` and
  `grantDevops(HOME, …)`.
- AC1-AC6 get `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)`. AC1-AC4 and AC6 call `runHygiene()`, and AC5 reads the
  working branch that AC1 and AC2 set through hygiene. AC7 (the cadence setting) may keep running in a shift.

### 4. `e2e/package.json` (optional, recommended)

Add `--project=devops --project=hygiene` to the `outside-shift` script, so DevOps runs these outside the sandbox where the
local approvals work. Playwright runs their dependency chains too. Do not add them to `LOCAL_APPROVAL_PROJECTS`: that would
drop AC1 and the other tests from tester runs.

### 5. `e2e/support/runner.test.ts` (node --test, part of `pnpm -C e2e test:unit`)

- `ownerSetupBeforeStart` keeps the existing `vaultRemotes` and adds `setupDone` and `hygiene`. Running it twice gives the
  same file.
- `ownerSetupBeforeStart`, `grantDevops` and `approveHeld` throw when `AOM_SHIFT_ID` or `AOM_SHIFT_TOKEN` is set (set and
  restore the variable inside the test). `ownerSetupBeforeStart` throws once `policy.key` exists.
- Optional, if the runner bin is built: `grantDevops` twice on a temp home → `policy.json` has exactly one
  `devops.agents` entry for the organization.

## Data model and API

None. The only state is the test runner's own `policy.json` (`setupDone`, `hygiene`, `devops.agents[orgId] = agentId`,
alongside the existing `vaultRemotes`), in `${E2E_DIR}/runner-<name>-policy/`. Global setup deletes `E2E_DIR` at the start
of every run (`global-setup.ts:121`), and teardown removes the policy folders (`removeRunnerPolicyDirs`). Each run therefore
starts fresh and grants again. Concurrent runs use separate `E2E_DIR`s (`AOM_TEST_RUN_ID`), so their policies never meet,
and the host's real `~/.config/aom-runner` is never touched.

## Risks

1. **`setupDone: true` on the mock Dev Box runner.** The combined harness already runs this way. If the runner then
   enforces something new at start (for example `startupRefusal` is not set, so the root-equivalence refusal stays off),
   look in the runner log after AC1. Do not set `startupRefusal`.
2. **The hold may land before the spec looks.** Wait on the `workstation_holds` row (or the log line) with the existing
   `waitFor` and 30-60 s budgets. AC5a's builder hand-off wait is independent of the hold.
3. **`script` is required** (util-linux on Linux, BSD `script` on macOS). It is already required by the combined suite.
   The helper throws with its output if `approve` fails, for example with "setup pending", which means `setupDone` was not
   written before the start.
4. **Server parks from an earlier refusal**: none. The grant exists before the first DevOps dispatch.
5. **Dependent specs may fail for other reasons** once they stop being skipped (architect's vault sync, known from GWP-108,
   and any drift). List each with its cause in the PR, as requirement 6 asks.

## Acceptance criteria → design

| Acceptance criterion | How it is met |
|---|---|
| AC5a-c pass on a clean run on the Dev Box runner, with no `devops_blocked` for the e2e DevOps agent | §2: grant (CLI) and `setupDone` before the first start, so the gate lets the shift through. Each held request gets the owner's `approve` at a terminal. Tester checks `${HOME}.out.log` for no "not granted" line |
| Dependents run instead of being skipped; other failures are named | devops now passes, so the chain (sharing … tour) runs (F7). Hygiene gets its own grant (§3). Inside a tester shift the AC5 tests skip instead of failing, so the chain also runs there. Other failures go in the PR |
| Grant applied by e2e setup, outside an agent session, through the existing path; no manual host step | `grantDevops` = `guildwise-runner devops grant` → `PolicyStore.update` → `devopsGrant` (adopted and sealed at start). It refuses in an agent session |
| Setup twice, or two runs with their own homes: no error, exactly one grant | `devopsGrant` is keyed by organization. `ownerSetupBeforeStart` merges. Each run wipes `E2E_DIR`. Unit test in §5 |
| Gate unit tests unchanged and passing | No file under `apps/runner` changes. The builder runs the existing `apps/runner` policy and gate tests unchanged (`policy-gate.test.ts`, `devops-park.test.ts`, `quiet-approvals.test.ts`) |
| No e2e-only bypass in runner or server code; diff only in e2e support and setup | All edits are under `e2e/**`. Options D and F are rejected |

## Test plan for the tester (build stage)

1. `pnpm -C e2e test:unit` (the support unit tests, including §5).
2. Runner unit tests unchanged: `pnpm -C apps/runner exec vitest run test/policy-gate.test.ts test/devops-park.test.ts test/quiet-approvals.test.ts`.
3. Outside a shift (DevOps, `outside-shift` or `full`): run devops → AC1, AC5a-c and reset pass, and `runner-devops.out.log`
   has no "DevOps is not granted". Then run hygiene and the dependents. List remaining failures with their causes.
4. Inside a shift (`full:shift`): AC5a-c and reset skip with `LOCAL_APPROVAL_REASON`, the devops project passes, and the
   dependents run.
5. Negative check (local only, not committed): remove the `grantDevops` call, and AC5a is refused with `devops_blocked`
   again.
6. Idempotency: call `grantDevops` twice before the start. `policy.json` has one entry under `devops.agents`.
