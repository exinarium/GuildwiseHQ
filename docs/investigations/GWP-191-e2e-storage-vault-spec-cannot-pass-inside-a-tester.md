# GWP-191: the storage vault E2E test cannot pass inside a tester shift

Backlog items: ade14177-daf5-4b90-b11d-b73bd040d344 (this card), eae1b287-82de-437b-89ef-7f463b7052b6 (sibling GWP-190, Mailpit).

## Question

`e2e/tests/storage.spec.ts:433` *vault: a folder in the organization vault connects, tests without leaving a commit, and is
removed* times out at `waitFor('the vault is cloned on the workstation')` in every tester shift. The spec's runner logs:

```
could not hold the command for a local approval: the local approval settings are never written from an agent session
```

The card asks for one of: (a) pre-approve in the spec's own runner setup, (b) mark the test as outside-the-sandbox with the
mechanism the Docker projects use, (c) document it and skip it in a shift. The guard must stay untouched, and outside a
shift the test must still run and pass.

## Findings

### 1. Why the clone never happens

1. `POST /api/vaults` makes the server queue a `vault.configure` for the workstation (`apps/server/src/commands/vaults.ts`,
   `queueVaultConfigure`). The payload lists the vault with its `remoteUrl` (here a local bare repository path).
2. The runner sends every server command through the local gate (`runCommandGated`, `apps/runner/src/runner.ts:3521`).
   For `vault.configure`, `gateVaultConfigure` (`apps/runner/src/policy/gate.ts:612`) answers **hold** unless every
   `(vaultId, normalized remote)` pair is already in `policy.vaultRemotes`. A new vault always has a new id, so it is
   always held. The gate only lets it run when the pair is remembered from an earlier local yes.
3. The hold is written by `Approvals.hold` → `HeldStore.put` (`apps/runner/src/policy/held.ts:511`). That calls
   `assertNotAgentSession()` (`apps/runner/src/policy/integrity.ts:135`). It throws when `AOM_SHIFT_TOKEN` or
   `AOM_SHIFT_ID` is set.
4. `runnerEnv()` in `e2e/support/runner.ts` spreads `process.env` into every runner the suite starts. In a tester shift the
   spec's own runner therefore carries the shift variables, the hold throws, and `holdOrAnswer` logs the line above and
   answers the server with an error. Nothing clones, and the test waits its 60 s and fails.

I checked this by evaluating the gate with this test's payload (default policy, a local `…/origin.git` remote), in a
`node --import tsx` one-liner (no files written):

```
fresh: hold vault.configure
[{"vaultId":"11111111-…","remote":"/tmp/e2e/vaults/storage/origin"}]   <- rememberVaultRemotes, note ".git" is dropped
known: run
```

### 2. The test cannot pass outside a shift either, as written

This changes the scope of the card. Its second criterion assumes the test passes outside a shift today. By code reading
it does not:

- `vault.configure` has been held for a new git vault since `f2a76a56` (2026-11-21; narrowed in `f80fc0d9`). The vault
  test was added on 2026-11-04 (`688930c0`). The README baseline (`caa6a44f`, 2026-11-04) is older than the gate.
- Outside a shift the hold is written, logged as `held vault.configure <id> …`, and then waits for
  `guildwise-runner approve <id>`. Nothing in the spec gives that yes, so the 60 s wait times out there too.
- Even a scripted `approve` would be refused. The default policy has `setupDone: false`, and `approve` refuses with
  *setup pending* (`apps/runner/src/policy/cli.ts:183`). I checked that `setupPending(DEFAULT_POLICY)` is `true`.
- The spec's runner has no `AOM_RUNNER_POLICY_DIR`, so `policyDir()` (`apps/runner/src/policy/store.ts:22`) is
  `$HOME/.config/aom-runner`. That is the real policy folder of whoever runs the suite. On a developer machine the held
  item lands in their own workstation's approvals. In a shift it would be the agent home's folder.

The combined suite's B3 test (`e2e/combined/specs/b-approvals.spec.ts:191`) asserts this same hold: *a vault.configure held
for a new online location*. So the hold is intended product behaviour, not a regression.

I did not run the E2E suite (design stage, no browser). The claim rests on the gate evaluation above and on the code path.
The tester must confirm it in the Test stage (see Test plan, step 2).

### 3. How a runner in the suite legitimately gets a local approval

`e2e/combined/support/host.ts` (`startHost`, `policyJson`) already shows the pattern:

- Each runner gets its own policy folder (`AOM_RUNNER_POLICY_DIR`).
- Before the runner's **first** start, the setup writes an unsealed `policy.json` (`{ version: 1, setupDone: true, … }`)
  with everything the owner has decided.
- At its first start the runner adopts and seals that file (`adoptPolicySeal` → `PolicyStore.adopt`,
  `runner.ts:2370`). This is the same path an installer-written policy takes. Later plain writes count as tampering.

`devops-cancel.spec.ts:510` also gives its runner its own policy folder (`${HOME}-policy`). For its CLI calls it **clears**
`AOM_SHIFT_ID`/`AOM_SHIFT_TOKEN`. This card forbids that, and this design does not copy it.

## Options compared

| | What | Verdict |
|---|---|---|
| (a) pre-approve inside the shift | The approval has to reach the spec runner's policy. In a shift every route goes through the guard: a CLI write (`PolicyStore.writeSealed` → guard), the runner's own adoption of a pre-written file (also `writeSealed`), or a hold plus `approve`. The only ways past it are to strip `AOM_SHIFT_*` from the spec runner's environment (a bypass, forbidden) or to forge a sealed file with the key (worse). | **Rejected**: (a) cannot be done in a shift without going around the guard. |
| (b) outside-the-sandbox project | Move the vault test to its own spec file and Playwright project, and leave that project out under `AOM_E2E_NO_DOCKER=1` (`full:shift`), with a reason that names the guard. DevOps or a developer runs it outside the sandbox. | **Chosen**. It reuses the existing mechanism, and `storage.spec.ts` no longer contains a test that cannot pass in a shift. |
| (c) skip in a shift, list in README | A `test.skip` in `storage.spec.ts`. | Only as a safety net inside (b) (see below), not on its own: it adds a second way of marking outside-sandbox tests. |

Whichever option is picked, the test also needs the **owner's local approval outside a shift** (finding 2), or it still
fails there. The design pre-approves the vault the way an installer or setup would: before the test runner's first start,
outside any agent session, in that runner's own policy folder. This is option (a)'s mechanism, used only where the guard
does not apply. In a shift the test never reaches this code.

## Recommendation and design

### Files

1. **`e2e/tests/storage-vault.spec.ts` (new).** The vault test moves here unchanged in what it checks: connect, *Test
   passed.*, probe folder empty, origin `main` unchanged, remove. It is standalone: its own user (for example
   `storage-vault@e2e.test`), its own runner home `paths.runnerHome('storage-vault')` and its own policy folder
   `const POLICY = \`${HOME}-policy\``. It needs the same page setup as `storage.spec.ts`: the `serverTime` route
   rewrite, `addConnection` / `runTest` / `removeConnection` helpers (copy the few lines it needs; do not export from a
   spec).

   Order in its setup (`beforeAll` / first test):
   1. Create the user and API context (as in `storage.spec.ts`).
   2. `makeVault('storage-vault', { 'README.md': 'storage vault\n' })`, then `POST /api/vaults` **before** pairing, and
      read `id, remote_url` from `vaults`.
   3. Write `${POLICY}/policy.json` (mode 600, folder 700):
      `{ version: 1, setupDone: true, vaultRemotes: [{ vaultId, remote: normalizeRemoteUrl(remote_url) }] }`. Import
      `normalizeRemoteUrl` from `packages/shared/src/ids.ts` (relative import, as `ci-script-host.ts` imports runner
      source). Do not hand-roll it: it drops `.git`. Do **not** add `toolchainPins` (an unsealed file with that key is
      refused).
   4. `pairRunner(BASE_URL, code, 'Vault PC', HOME)` and `startRunner({ AOM_RUNNER_POLICY_DIR: POLICY }, HOME)`. If
      `pair` reads the policy folder, pass the same variable to it (add an optional `extra` env argument to
      `pairRunner`, default `{}`, so other callers do not change).
   5. Wait for the clone as today. The welcome re-sends `vault.configure`, the gate finds the remembered pair and runs it.
      The runner seals the file at start (log line `sealed the local approval settings`).

   The policy write goes in a small helper (in the spec or `e2e/support/runner.ts`, for example
   `writeOwnerPolicy(dir, policy)`). The helper **throws** when `AOM_SHIFT_TOKEN` or `AOM_SHIFT_ID` is set, with the guard's
   own words. It mirrors the guard and never clears a variable, so no test path can write local approval settings from an
   agent session. It writes only under the given folder, which lies under `E2E_DIR`.

   Safety net at the top of the file, using the guard's exact condition:
   ```ts
   const AGENT_SESSION = !!(process.env.AOM_SHIFT_TOKEN || process.env.AOM_SHIFT_ID);
   test.skip(AGENT_SESSION, LOCAL_APPROVAL_REASON);
   ```
   This covers a direct `--project=storage-vault` run inside a shift, which `AOM_E2E_NO_DOCKER` does not cover. The test
   is then skipped with the reason instead of timing out. Use the same reason text as the config (export it from
   `playwright.config.ts` or `support/env.ts`).

2. **`e2e/tests/storage.spec.ts`.** Remove the vault section (lines 431-466) and the now unused imports (`git`,
   `makeVault`, `readdirSync` if unused). Nothing else changes, so the other tests keep their result in both settings.
   This runner keeps its current environment: do not add a policy folder there (out of scope; see follow-up).

3. **`e2e/playwright.config.ts`.** Generalise the existing switch without adding a second one:
   ```ts
   export const DOCKER_PROJECTS = [/* unchanged */];
   export const LOCAL_APPROVAL_PROJECTS = ['storage-vault'];
   export const LOCAL_APPROVAL_REASON =
     'needs a local approval on its own test runner, which the runner refuses from an agent session ' +
     '("the local approval settings are never written from an agent session"): run outside the sandbox by DevOps';
   const OUTSIDE_SHIFT: { name: string; reason: string }[] = [
     ...DOCKER_PROJECTS.map((name) => ({ name, reason: NO_DOCKER_REASON })),
     ...LOCAL_APPROVAL_PROJECTS.map((name) => ({ name, reason: LOCAL_APPROVAL_REASON })),
   ];
   ```
   `excludedProjects` and the final `projects` filter both use `OUTSIDE_SHIFT` when `NO_DOCKER`. Add the project
   `{ name: 'storage-vault', testMatch: 'storage-vault.spec.ts', dependencies: ['auth'] }` with a one-line comment next
   to `storage`. Update the header comment: the switch leaves out *projects that cannot run in a tester shift (Docker, a
   local approval)*. Keep the variable name `AOM_E2E_NO_DOCKER`: the README, the `full:shift` script and the tester
   prompts use it.

4. **`e2e/package.json`.** Add `"outside-shift": "playwright test --project=deploy-setup --project=deploy-connect
   --project=deploy-move --project=deploy-setup-journey --project=storage-vault"`. Keep `docker` as it is (preflight
   and the README table refer to it).

5. **`e2e/support/playwright-config.test.ts`.** The harness unit test asserts that `excludedProjects` equals
   `DOCKER_PROJECTS`. Change it to Docker plus local-approval projects, and assert that the `storage-vault` reason
   contains `the local approval settings are never written from an agent session`. Run it with
   `pnpm -C e2e test:unit`.

6. **`e2e/README.md`.** Keep the change small (GWP-190 also edits this file):
   - Step 6: `full:shift` also leaves out `storage-vault`, listed as "not run here" with the local approval reason.
   - Step 6a: DevOps runs `pnpm -C e2e outside-shift` (Docker projects plus `storage-vault`).
   - Step 9: add a short paragraph, *Storage vault test in a tester shift*. The test needs its runner to clone a new
     organization vault. That needs a local approval, which the runner never writes from an agent session. Quote the log
     line `could not hold the command for a local approval: the local approval settings are never written from an agent
     session`. Say that option (b) was chosen: the project is left out under `full:shift` and skipped with that reason
     on a direct run. Outside a shift the spec writes the owner's approval into its own runner's policy folder before
     the first start, never into `~/.config/aom-runner`.

### Data model, API

None. No product code, no runner policy code, no server change.

### Acceptance criteria → design

| Criterion | How |
|---|---|
| In a shift, `storage.spec.ts` finishes without the vault test timing out; it passes or is skipped with a reason naming the guard | The test is no longer in `storage.spec.ts`. Its new project is left out under `full:shift` with `LOCAL_APPROVAL_REASON`, which names the guard, and is skipped with the same reason on a direct run in a shift. |
| Outside a shift the test runs and passes, not skipped | No `AOM_SHIFT_*` → not skipped. It also gets the owner's pre-approval in its own policy folder, so the clone actually happens. Without that it would time out there too (finding 2). |
| `integrity.ts` and the rule unchanged; no test path writes the agent runner's approval settings | No file under `apps/runner/` changes. The policy is written only under `E2E_DIR` (`<runner home>-policy`), only outside an agent session (the helper refuses otherwise), and no shift variable is ever cleared. |
| Other tests in `storage.spec.ts` keep their result | Only the vault section and unused imports are removed. The runner, user and order stay the same. |
| README documents behaviour, option and log line | README edits above. |

### Risks and traps

- **The remembered remote must match exactly.** Use `normalizeRemoteUrl` on the `remote_url` the server stored (read it
  from `vaults`), not on the fixture path by hand. If the clone still does not start, the runner log shows
  `held vault.configure … new online location <remote>`. Compare that remote with the one written.
- **Write the policy before the first start.** After the runner seals it, a plain write counts as tampering and
  everything asks again. If the runner restarts, keep the same folder.
- **Pairing before the vault exists is fine either way.** The welcome after `startRunner` carries the vault list. If the
  vault is registered after the start, the configure arrives before the pair is known and is held.
- `storage-vault` depends only on `auth`. `pnpm -C e2e regression -- --project=storage-vault` runs `auth` first.
- Do not import from another spec file. Copy the small UI helpers.

### Follow-up found (outside this card)

The same hold affects every spec that registers a git vault on a mock runner: research, architect, interests,
interests-migration, ranking, devops, business-terms, project-convert. None of them gives a local yes, and their runners
also use the caller's `~/.config/aom-runner`. Ledger a25d87b5 (GWP-108) already saw architect fail *waiting for the runner
to clone the vault*. Suggested on the backlog: give every suite runner its own policy folder in `runnerEnv()`, and
pre-approve the vaults those specs register, with the same helper.

## Test plan (for the Test stage)

1. In a tester shift: `pnpm -C e2e regression -- --project=storage`. The storage tests have the same results as before,
   with no vault test and no 60 s wait. `full:shift` lists `storage-vault` under "not run here" with the reason.
   `pnpm -C e2e regression -- --project=storage-vault` shows it skipped with the reason.
2. Outside the sandbox (DevOps, `pnpm -C e2e outside-shift` or `--project=storage-vault`): the vault test runs and
   passes. The runner log `$AOM_E2E_DIR/runner-storage-vault.out.log` shows
   `sealed the local approval settings` and no `held vault.configure`.
3. `git diff` shows nothing under `apps/`. The only policy file written is `$AOM_E2E_DIR/runner-storage-vault-policy/policy.json`.
4. `pnpm -C e2e test:unit` passes, including the updated config test.
5. Read the README changes.
