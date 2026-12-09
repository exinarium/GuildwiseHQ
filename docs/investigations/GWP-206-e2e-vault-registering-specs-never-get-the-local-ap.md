# GWP-206: vault-registering E2E specs never get the local approval their runner needs

## Question

Since `vault.configure` is gated (`gateVaultConfigure`, `apps/runner/src/policy/gate.ts:612`), a runner holds every new
git vault until the owner approves it locally. GWP-191 fixed only `storage-vault.spec.ts`. The other specs that register
a git vault on a mock runner give no approval, and their runners read and write the caller's `~/.config/aom-runner`
(no `AOM_RUNNER_POLICY_DIR` in `runnerEnv()`). Their clone waits time out, inside and outside tester shifts.

The card asks for: a policy folder per e2e runner, a pre-approval of each registered vault with the GWP-191 helper
(outside agent sessions only), and in a tester shift a skip with the stated reason instead of a hang.

## Findings

### 1. What the gate needs, and when

- `gateVaultConfigure` runs the command only when **every** git vault in the payload is a known `(vaultId, normalized remote)`
  pair in `policy.vaultRemotes`. The payload is the full vault set of the workstation's user (`vaultConfigsFor`,
  `apps/server/src/commands/vaults.ts:336`): org vaults of orgs where the user is Owner/Admin, plus project vaults of
  member projects. Local (`storage: 'local'`) vaults never count. So every git vault the runner's user can see must be
  approved, not only "the" vault of the test.
- The vault id is made by the server when the vault is registered. So the approval can only be written after
  `POST /api/vaults` (or the UI form) and must name the id the server stored.
- The approval can only be written **before the runner's first start** on that policy folder:
  - At its first start the runner either adopts and seals an unsealed `policy.json` (`PolicyStore.adopt`,
    `apps/runner/src/policy/store.ts:152`), or, with no file, creates the key in the policy folder and the adoption
    marker `<data dir>/keys/policy-sealed`.
  - After that a plain write counts as tampering, and a fresh policy folder is not adopted either (the marker in the
    data dir says "never adopt again").
  - The only later routes are the owner's `guildwise-runner approve <id>`, which needs a person at a real terminal
    (`confirm()` in `apps/runner/src/policy/cli.ts:128` refuses without a TTY) and `setupDone: true`, or the runner's
    approvals page with a paired browser. Neither is a test-harness route. Scripting either one would go around the
    design.
- `setupDone` is not needed for the gate to let a known pair run (`gateVaultConfigure` does not look at it). Every other
  gate that reads `setupPending` (devops, hygiene, env.ensure, signing, ...) would change if we set it. So the new
  pre-approvals write **only** `{ version: 1, vaultRemotes }`. `storage-vault.spec.ts` keeps its own `setupDone: true`,
  unchanged.

### 2. Order in the specs today

| Spec | Runner first start | Git vault(s) registered | Pre-approvable as is? |
|---|---|---|---|
| research | `setup`, l.101-102 | org vault l.111-115 (after start) | after reorder |
| architect | `setup`, l.115-117 | org vault l.126-130 (after start) | after reorder |
| interests | `setup`, l.113-114 | org vault l.122-126 (after start) | after reorder |
| interests-migration | `setup`, l.51-52; restarts l.154-161 | org vault l.59-70 (after start) | after reorder; restart keeps the folder |
| ranking | `setup`, l.161-162; restarts l.293-300 | org vault l.169-177; personal vault by SQL INSERT l.196-209 (id from `gen_random_uuid()`) | after reorder; personal vault id chosen by the spec |
| project-convert | `setup`, l.94-96 | org vault l.105-110 (after start) | after reorder |
| devops | AC1 (UI pairing), l.77-79 | org vault by the UI form in AC2 l.332-340; HOB project vault in AC4 l.520-524 | only after moving both registrations before AC1 |
| business-terms | **no runner** | org + project vault on `paths.origin` | nothing to approve: no workstation of that user exists, nothing clones, nothing waits |

Other importers of `e2e/support/vault.ts`:

| File | Registers a git vault? |
|---|---|
| deploy-setup, deploy-setup-journey, intake, requirement-gap | **No.** They import only `git` (no `makeVault`, no `/api/vaults`). |
| guide-screenshots (`AOM_E2E_GUIDE=1` only) | Yes: org + WEB project vault (l.296-304), after runner A started (l.262). Reorderable: projects and vaults need no runner. |
| video/interests | Yes: org vault, already registered **before** `pairWorkstation` (l.34-40). Only the approval is missing. |
| video/vaults | Yes: org vault before pairing (l.40-47). The `web-shop-notes` vault (l.78) is registered later, on camera. |
| video/seed-deploy (`gitProjectVault`, used by video/environments and video/releases) | Yes: project vault after the demo computers are paired. |

### 3. Tester shifts and project dependencies

In a shift the runner cannot write a hold (`assertNotAgentSession`), and `writeOwnerPolicy` refuses (on purpose). So the
vault parts of these specs cannot pass in a shift. GWP-191 left `storage-vault` out of `full:shift` with
`LOCAL_APPROVAL_PROJECTS`. **That does not work here.** `devops`, `research`, `interests`, `interests-migration`,
`ranking`, `architect` and `convert` sit in the middle of the project dependency chain
(chat → devops → sharing → research → intake → … → phases → reporter → hygiene → interests → interests-migration → ranking
→ polish → platform → … → schedules → convert). Filtering them out of `config.projects` would leave dependents that name an
unknown project, and Playwright refuses that config. Rewiring the chain is out of scope.

A skipped test does not fail its project, so dependents still run. So in a shift the vault-dependent tests are **skipped
with `LOCAL_APPROVAL_REASON`** (the GWP-191 rule, "skipped ... with a stated reason"). The projects stay in the config.

Side effect, which is good: today in a shift `devops` AC2 fails, and every project downstream of devops shows as "did not
run". After this change those projects run in shifts. The tester should expect to see results (possibly new failures
unrelated to this card) for many specs that never ran in a shift before.

### 4. A temporary folder per call vs. one folder per runner home

The card asks for "a temporary directory per runner, cleaned up when the runner stops". Two things rule out an
`mkdtemp` per call and a removal at every stop:

- `pairRunner`, `addRepoRoot`, `startRunner` and the teardown are separate calls, partly in other processes (workers,
  global teardown). They must all find the same folder for a home. A name **derived from the home** does that without
  shared state.
- Many specs stop and restart the same runner (interests-migration, ranking, devops-cancel, deploy-*, the default runner
  via `stopRunnerAndWait`). The sealed `policy.json` and its `policy.key` must survive that. Otherwise the restarted
  runner sees a lost key or no approval, and holds the vault again.

So: one folder per runner home, `${home}-policy` (the name GWP-191 and devops-cancel already use), under `E2E_DIR`. That is
the run's scratch folder, which the next run's global setup deletes. It is removed at global teardown after
`killAllRunners`, not at each stop.

## Options compared

| | What | Verdict |
|---|---|---|
| A. Pre-approve before first start (GWP-191 pattern) | Register the vault, write `{version, vaultRemotes}` into the runner's own folder, then pair/start. | **Chosen** for every spec. Reorders setup steps only. |
| B. Approve after the hold with `guildwise-runner approve` | Script the owner's CLI yes. | Rejected: needs a TTY by design and `setupDone: true` (changes other gates). Scripting it is a bypass. |
| C. New policy folder on restart | Stop the runner, point it at a fresh pre-written folder. | Rejected: the data dir's adoption marker refuses to adopt again. Deleting the marker would be tampering. |
| D. Leave the projects out of `full:shift` | Add them to `LOCAL_APPROVAL_PROJECTS`. | Rejected: breaks the project dependency chain (finding 3). |
| E. Local-storage vaults in the specs | `storage: 'local'` is never gated. | Rejected: changes what the specs test (git sync, origin files). |

## Design

No product code changes. Nothing under `apps/` changes, and the gate is untouched. Every file below is under `e2e/`.

### 1. `e2e/support/env.ts`

```ts
/** True inside an agent session (a tester shift): the runner then refuses every local approval write. */
export const IN_AGENT_SESSION = !!(process.env.AOM_SHIFT_TOKEN || process.env.AOM_SHIFT_ID);
```

`LOCAL_APPROVAL_REASON` stays as it is and is reused.

### 2. `e2e/support/runner.ts`

```ts
/** A test runner's own policy folder, beside its data dir in E2E_DIR (never ~/.config/aom-runner). */
export const runnerPolicyDir = (home: string = paths.runnerData): string => `${home}-policy`;

function runnerEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    AOM_RUNNER_MOCK: '1',
    // ... unchanged ...
    // every runner (and its CLI calls) reads and writes its own approval settings. The caller's own value never applies
    // (it would make all runners share one folder); a spec may still pass another one in `extra`.
    AOM_RUNNER_POLICY_DIR: runnerPolicyDir(home),
    ...extra,
  };
}
```

- It goes **after** `...process.env` and before `...extra`. A caller's `AOM_RUNNER_POLICY_DIR` must not win (unlike
  `AOM_AGENT_TMP_ROOT`). Specs that pass their own value keep it: storage-vault and devops-cancel pass `${HOME}-policy`,
  which is the same path; video/workstations and video/governance pass their own.
- This covers `pairRunner`, `addRepoRoot`, `startRunner` and `startScriptedCiRunner` (`ci-script-host.ts` uses
  `defaultAuthority()` → `policyDir()` from the env).
- `writeOwnerPolicy` stays exactly as it is (the GWP-191 helper, shift guard included).
- Teardown cleanup: a new export, called by both global setups' teardown functions right after `killAllRunners('SIGTERM')`:
  ```ts
  /** Global teardown: the policy folders of every runner a spec started (they live as long as the run). */
  export function removeRunnerPolicyDirs(): void {
    const homes = new Set([...current.keys(), ...Object.keys(readPids())]);
    for (const h of homes) rmSync(runnerPolicyDir(h), { recursive: true, force: true });
  }
  ```
  Read the homes **before** `killAllRunners` deletes them from `current` (or have `killAllRunners` return the set it
  killed). The pids file keeps them anyway. Not called when runners are kept (`AOM_GUIDE_KEEP`, where the teardown is not
  returned). Folders of a crashed run go with `E2E_DIR` at the next global setup.

### 3. `e2e/support/vault.ts`: the shared pre-approval, built on the GWP-191 helper

```ts
import { existsSync } from 'node:fs';
import { normalizeRemoteUrl } from '../../packages/shared/src/ids.ts';
import { q } from './db.ts';
import { runnerPolicyDir, writeOwnerPolicy } from './runner.ts';

/** id and remote_url of the registered vaults with these remotes (throws when one is missing). */
export async function registeredVaults(remotes: string[]): Promise<Array<{ id: string; remoteUrl: string }>> {
  const rows = await q<{ id: string; remote_url: string }>(
    'SELECT id, remote_url FROM vaults WHERE remote_url = ANY($1)', [remotes]);
  for (const r of remotes) if (!rows.some((x) => x.remote_url === r)) throw new Error(`no vault registered for ${r}`);
  return rows.map((r) => ({ id: r.id, remoteUrl: r.remote_url }));
}

/**
 * The owner's local yes for these git vaults on the runner of `home`, written into its own policy folder before its FIRST
 * start (it adopts and seals the file then). Only the vault pairs: no setupDone, so every other gate keeps the default.
 * Never from an agent session (writeOwnerPolicy refuses); refuses once that runner has started (the settings are sealed).
 */
export function approveVaultsBeforeStart(home: string, vaults: Array<{ id: string; remoteUrl: string }>): void {
  const dir = runnerPolicyDir(home);
  if (existsSync(join(dir, 'policy.key')) || existsSync(join(home, 'keys', 'policy-sealed')))
    throw new Error(`the runner of ${home} has started already: approve its vaults before its first start`);
  writeOwnerPolicy(dir, {
    version: 1,
    vaultRemotes: vaults.map((v) => ({ vaultId: v.id, remote: normalizeRemoteUrl(v.remoteUrl) })),
  });
}
```

- Check that `db.ts` / `runner.ts` do not import `vault.ts` (no cycle; today they do not).
- `normalizeRemoteUrl` from `packages/shared` (drops `.git`). Never hand-roll it.
- The "already started" check makes an ordering mistake fail at once with a clear message, instead of a 30 s clone
  timeout.
- If verification shows that a policy without `setupDone` is not adopted, the builder reports it and does **not**
  silently add `setupDone: true` (that changes other gates). I checked by reading `adopt()`: it needs no key, no seal, no
  toolchain pins and no marker. `setupDone` is not one of the conditions.

### 4. Per spec (the order changes; no assertion changes)

The pattern, in each `setup` test:

```ts
test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON);   // file level, or first line of the vault tests (ranking, devops)
...
vault = makeVault(...);                               // moved up
const v = await api.post('/api/vaults', { data: ... }); expect(v.status(), ...).toBe(201);   // moved up, unchanged
approveVaultsBeforeStart(HOME, await registeredVaults([vault.origin]));
pairRunner(...); addRepoRoot(...); startRunner(...);  // unchanged calls
await waitFor('workstation connected' ...);           // unchanged
await waitFor('the runner cloned the vault' ...);     // unchanged
```

| Spec | Change |
|---|---|
| research, architect, interests, interests-migration, project-convert | Move `makeVault` + `POST /api/vaults` + its `expect` above `pairRunner`, then `approveVaultsBeforeStart`. File-level `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)` with a two-line comment, as in storage-vault: every test depends on the setup's clone. interests-migration's restart (l.154-161) keeps the same home, so the same sealed folder applies, with no extra step. |
| ranking | The first two tests (ordering, Member view) need no vault and keep running in a shift. `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)` as the first line of `setup: a runner with the organization vault …` and of the four tests after it. In setup: `makeVault('ranking-org')` + POST, and also `makeVault('ranking-personal', …)` moved above the start (a pure fixture, no server effect). Pick `const personalId = randomUUID()` and approve both: `[...await registeredVaults([orgVault.origin]), { id: personalId, remoteUrl: personalVault.origin }]`. The later `INSERT INTO vaults` stays where it is but uses `$3` = `personalId` instead of `gen_random_uuid()`. The restart before the merge (l.293-300) then never meets an unapproved pair, whether or not the migration removed the row. |
| devops | New test before AC1: `setup: the organization vault and the HOB project vault are registered before Dev Box starts` (skipped in a shift). (1) The **UI registration** block of AC2 (goto `/settings/vaults` … `expect(vault-org).toBeVisible()`) moves into it, unchanged. (2) The HOB project creation (`POST /api/projects` HOB with `vaultFolder`) and its `POST /api/vaults` move into it, unchanged; `hobId` and `hobVaultId` become file-level `let`s. (3) `approveVaultsBeforeStart(HOME, await registeredVaults([WORK.origin, PERSONAL.origin]))`. AC2 starts at `const work = page.getByTestId('vault-org')` (re-`goto('/settings/vaults')` first). AC4 starts at the repo add. AC2, AC3, AC3b and AC4 get `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)` as their first line. AC1, setup, AC5a/b/c and reset stay as they are and still run in a shift. In a shift the new test is skipped, so nothing is registered and they run exactly as today. The `WORK`/`PERSONAL` `beforeAll` already runs before the first test (file-level hook), so the fixtures exist in time. |
| business-terms | No change: its user has no workstation, so no runner ever receives its vaults. Say so in the closing note. |
| storage-vault | No change. `runnerEnv()` now yields the same `${HOME}-policy` it passes. Must still pass. |
| guide-screenshots | In `workstation A, projects, agents`: create WEB/SHOOT projects and register the two vaults **before** `pairRunner`, then `approveVaultsBeforeStart(A, …)`. The repo add and its wait stay after the start. Never runs in a shift (`AOM_E2E_GUIDE`); the helper refuses there anyway. |
| video/interests | Add `approveVaultsBeforeStart(paths.runnerHome('video'), await registeredVaults([vault.origin]))` before `pairWorkstation` (already in the right order). |
| video/vaults | Same for the org vault before `pairWorkstation`. The `web-shop-notes` vault, registered on camera after the start, cannot be pre-approved without changing the recorded story. Leave it and name it in the closing note; I filed a backlog suggestion for it. |
| video/seed-deploy | `gitProjectVault` runs after the computers are paired. Reorder in video/environments and video/releases (create project + vault, approve for each computer's home, then `demoComputer`), only if that is a small move. Otherwise name it in the closing note under the same backlog item. These are recordings run by DevOps, not part of the regression suite. |

Imports in the specs: `IN_AGENT_SESSION`, `LOCAL_APPROVAL_REASON` from `support/env.ts`; `approveVaultsBeforeStart`,
`registeredVaults` from `support/vault.ts`.

### 5. Docs: `e2e/README.md` step 9

Widen the *Storage vault test in a tester shift* paragraph to cover every vault-registering spec:

- Every suite runner has its own policy folder `<runner home>-policy` in `$AOM_E2E_DIR`, never `~/.config/aom-runner`.
  The folders are removed at teardown.
- Outside a shift, the specs that register a git vault write the owner's approval for exactly those vaults into that
  folder before the runner's first start.
- In a shift the vault tests of research, architect, interests, interests-migration, ranking, devops and project-convert
  are **skipped** with the local-approval reason. They are not excluded, because other projects depend on them. Only
  storage-vault is left out.
- DevOps covers them with an outside-the-sandbox run (`pnpm -C e2e regression -- --project=<name>` or the full suite).

Keep `outside-shift` as it is. Adding devops/research/… there would pull in most of the suite through dependencies.

### 6. Not changed

`apps/runner/**` (gate, store, approvals, integrity), `playwright.config.ts` (`LOCAL_APPROVAL_PROJECTS` stays
`['storage-vault']`), `playwright-config.test.ts`, `writeOwnerPolicy`.

## Acceptance criteria → design

| Criterion | How |
|---|---|
| `runnerEnv()` gives every mock runner its own `AOM_RUNNER_POLICY_DIR`; nothing under `~/.config/aom-runner` changes | `AOM_RUNNER_POLICY_DIR: runnerPolicyDir(home)` in `runnerEnv()`, placed after `process.env`; removed at teardown (§2). |
| The 8 specs pre-approve each git vault, in the registering runner's folder, with the shared helper | `approveVaultsBeforeStart` → `writeOwnerPolicy` (GWP-191 helper, not duplicated) in the 6 runner specs + devops. business-terms has no runner, so nothing is pending (closing note). |
| Outside a session each spec passes, no clone timeout, nothing pending | Registration moved before the first start; the welcome's `vault.configure` finds the known pairs and runs. |
| In a shift no hang; skipped with the reason | `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)` (file level or per vault test). Exclusion is impossible because of dependencies (finding 3). |
| Other importers fixed or noted | guide-screenshots, video/interests, video/vaults (org), video/seed-deploy handled. deploy-setup, deploy-setup-journey, intake, requirement-gap register no vault. The on-camera video vault goes in the closing note and the backlog. |
| storage-vault unchanged | Same folder path as before; the spec is untouched. |
| Gate unchanged, no production auto-approve | No file under `apps/` changes; the writes only reach `${home}-policy` under `E2E_DIR`, outside sessions. |

## Risks and traps

- **Order is everything.** A runner `start` before `approveVaultsBeforeStart` makes the approval impossible (only
  `start` adopts and seals; `pair` does not, but keep the GWP-191 order anyway: approve, pair, start). The helper
  throws in that case.
- **Full vault set.** If a spec later registers another **git** vault on a running runner, that configure is held. None
  of the reordered specs does, except devops (handled). Local vaults created automatically are never gated.
- **devops reorder.** Check that registering the org git vault before project DVO exists leaves exactly one org vault
  (`SELECT count(*) FROM vaults WHERE kind='org' AND org_id=…` = 1 after setup). `workClone()` takes the first row. The
  AC2 comment says either path is expected. Check too that the HOB project existing from the start changes no
  AC1/AC5 assertion (they filter by DVO / subkind).
- **devops-cancel** now starts its runner on `${HOME}-policy` from the first start (it used to use `~/.config` until the
  restart). Its later `devops grant` CLI then writes with the key that runner created, a normal sealed write. Run it
  to confirm.
- **Developer machines.** Specs that silently relied on a developer's own policy (grants, `setupDone`) now see the
  default policy, as CI and shifts already do.
- **Name clash.** `runnerHome('policy')` would equal the default runner's `runner-policy`. No spec uses that name. Keep it
  that way.
- **Shift runs grow.** With devops no longer failing in a shift, many downstream projects run there for the first time.
  New failures there are not caused by this card.

## Test plan (Test stage)

1. Outside a shift: `pnpm -C e2e regression -- --project=<p>` for research, architect, interests, interests-migration,
   ranking, devops, business-terms, convert. All pass. The runner logs `$AOM_E2E_DIR/runner-<name>.out.log` show
   `sealed the local approval settings` and no `held vault.configure`.
2. One run with these plus storage-vault together: each `$AOM_E2E_DIR/runner-<name>-policy/policy.json` exists during
   the run, with only its own vault pairs.
3. `find ~/.config/aom-runner -type f -exec sha256sum {} +` (and `ls -la`) before and after: identical.
4. After the run the `runner-*-policy` folders are gone.
5. In a shift (`AOM_SHIFT_ID` set, `full:shift`): those vault tests are skipped with the local-approval reason, with no 30 s
   waits. ranking's first two tests and devops AC1/AC5a-c/reset still run and pass. storage-vault is still left out.
6. Full suite once (outside, by DevOps) to check that the `runnerEnv()` change breaks no other runner spec (devops-cancel,
   sandbox-leftovers, deploy-*, ci-gate-two-repos).
7. `git diff --stat <base>` shows nothing under `apps/`.
