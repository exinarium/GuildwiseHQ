# A26. Setup and limit changes must keep the workstation's Docker choice

## Question

On 2026-12-02 at 10:54 SAST the production runner's sealed policy went from `docker: shared` (with `dockerHost` and a
`sharedDocker` record) to `docker: rootless` with no `sharedDocker`. This happened one minute after a DevOps request to
write in `~/.cache/ms-playwright` went "above the limit set on this computer". Nothing told the owner. Then the
Development environment check failed with `Docker daemon (no Docker socket at /run/user/994/docker.sock)`.

This report answers four questions:

- Which code path rewrote the policy?
- How do we make every policy rewrite keep the Docker choice?
- How do we make a Docker mode change explicit and accepted?
- How do we make a missing socket, or a silent mode change, name its fix?

## Findings

### 1. The path that rewrote the policy: a re-run of `guildwise-runner setup` without Docker flags

1. The DevOps write above the ceiling raises a local step. `apps/runner/src/runner.ts:1084-1091` (`ceilingStep`) has
   `kind: 'devops.ceiling'`, `summary: "DevOps needs to write in <folder>, above the limit set on this computer"` and
   **`verb: 'setup'`**. `Approvals.needStep` (`policy/approvals.ts:260`) logs it and publishes it (Desk and approvals page)
   as *"Run on this computer: guildwise-runner setup"*. The other ceiling steps at `runner.ts:3306`, `3540` and `3733` use
   `verb: 'setup'` too.
2. The owner ran that command, about one minute later. Setup has no item for extra folders (`choices.ts` says "extra
   folders are chosen on the approvals page only"), so the re-run could not even raise the limit. It only reset Docker.
3. Here is why a re-run without flags resets `shared`:
   - `setup/choices.ts:148` `dockerOptionsFor` adds `'shared'` only when `opts.dockerFound === 'shared' && opts.dockerSocket`.
     These are installer hints. A hand-typed `guildwise-runner setup` has neither, so the options are
     `['rootless', 'none', 'host']`.
   - `choices.ts:157` `dockerDefault`: `current.setupDone && options.includes(current.docker)` is false for `shared`. It falls
     through to the Linux default **`'rootless'`**.
   - `setup/setup.ts:229-311`: `docker = 'rootless'` needs no acceptance, so the code runs `next.docker = 'rootless'`,
     `delete next.dockerHost` and `delete next.sharedDocker` (`if (docker !== 'shared')`). It then prints
     `guildwise-admin docker rootless`, and `writePolicy` seals the result.
   - Even with `'shared'` in the options, `socket = opts.dockerSocket` is `undefined` on a re-run. Line 261 would then
     throw `--docker shared needs --docker-socket`. So a shared machine can never re-run setup cleanly today.

   The result is exactly what production showed: `docker: rootless`, no `dockerHost`, no `sharedDocker`. Setup also
   writes no line that says Docker changed (the summary only prints `Docker rootless`).
4. The approvals page itself is **not** the culprit. Every `applyChange` branch (`window/api.ts:395`) goes through
   `PolicyStore.update`, which `structuredClone`s the current policy. `ceiling.set` spreads `...p`. `held.approve` changes the
   held store, then `grants.deployPinHeld` / `rememberWriteFolders`, both through `update`. None of them can produce
   `rootless`. The same holds for every CLI grant (`policy/cli.ts`), `write-folders.ts`, `rememberVaultRemotes` and
   `ceo full-power`. The only writers of the Docker fields are `setup.ts` (via `writePolicy`) and `recordSharedDocker`.
5. I could not read the production logs from here. To confirm on the machine, look in the runner log for
   `waiting on this computer: DevOps needs to write in /home/.../.cache/ms-playwright ... Run on this computer: ... setup`
   just before 10:54. Then check that the approvals-page audit log (`window/audit.ts`) has no `ceiling.set` that changed
   Docker. The PR should give this cause: **a setup re-run, prompted by the `devops.ceiling` local step**.

### 2. Today's missing-socket messages are generic

- `runner.ts:2807` `dockerDaemon` → `pingDockerDaemon(socket)` → ENOENT → `no Docker socket at <socket>`. The env check
  shows that as `Docker daemon (<cause>)` (`toolchain/ensure.ts:651-660`, `:770`). No mode, no command.
- `policy/startup.ts` `decideStartup` never checks that the policy's socket exists. `probeHost` lists only the sockets
  it finds.
- `cli.ts:691` (`doctor`) has its own rootless line (`systemctl --user start docker`). It is not part of this card.

### 3. The admin command that exists

`guildwise-admin docker <rootless|host|shared|none> [...]` (`admin/guildwise-admin.cjs:2012` → `dockerSet`). There is
no `docker set` subcommand. Setup already builds these commands with `adminCommand(args, instance)`
(`setup/admin-command.ts:88`), with `--user <name>` in current-user mode (`setup.ts:220`, `:312-329`). No change to
`guildwise-admin.cjs` is needed.

## Options

| | A. Fix only setup's default | B. Keep-by-default in setup + Docker guard in `PolicyStore.update` + explicit change gate (recommended) | C. Add a Docker switch to the approvals page |
|---|---|---|---|
| Fixes 10:54 | yes | yes | yes, with B |
| Future paths | any new `update` caller could still touch Docker | `update` refuses any Docker change unless the caller opts in | — |
| Mode change | still silent (`--docker rootless` drops shared) | says old → new, needs typed acceptance | needs a new typed acceptance in the browser, against the constraint "no new way to change the mode" |
| Size | tiny | S (about 150-200 lines plus tests) | M |

**Recommendation: B.** Keep the approvals page read-only for Docker. Its `ChangeSchema` is strict, and the "Docker for
your apps" row already points at `setup`. A Docker change stays a setup-only action with typed acceptance.

## Design

### D1. Setup keeps the Docker choice unless asked (`setup/choices.ts`, `setup/setup.ts`)

`choices.ts`

- `dockerOptionsFor(platform, opts, current?)`: when `current?.setupDone`, also offer `current.docker` if the platform
  allows it (`shared` only off macOS and Windows), so the screen shows the kept mode. Pass `current` from `initialChoices`.
- `dockerDefault`: `if (opts.docker) return opts.docker; if (current.setupDone) return current.docker;` (the `options.includes`
  test goes away). Then the existing macOS and Linux defaults, for a first setup only.

`setup.ts` step 4. Work out whether a Docker change was asked for before any prompt about Docker:

```ts
const reRun = current.setupDone;
const curSocket = current.dockerHost?.replace(/^unix:\/\//, '');
const asked = choices.docker !== current.docker                       // --docker X or a screen edit of item 3
  || (choices.docker === 'shared' && !!opts.dockerSocket && opts.dockerSocket !== curSocket);
const keep = reRun && !asked;
```

- **`keep`**: leave `next.docker`, `next.dockerHost`, `next.sharedDocker` (and the recorded `acceptRootEquivalent` for
  `host`) exactly as `structuredClone(current)` has them:
  - Skip the shared and host typed prompts, the `delete next.dockerHost` and the `delete next.sharedDocker`.
  - Push the admin command for the kept mode, built from the current socket (`dockerAdminArgs(current)`, see D3), so the
    root step list is complete as before.
  - Print the `record-shared-docker` hint only when `shared` has no `sharedDocker` yet.
  - Summary line: `Docker  shared (/run/docker-svc/docker.sock), unchanged`.
  - `--docker-found` and `--docker-socket` without `--docker` are hints: they never count as a change. The installer always
    passes them (`apps/server/src/installer/templates/common.sh:1413-1415`).
  - The current-user group check (F1) and the current-user root-equivalent prompt stay as they are.
- **`asked` on a re-run**: before any acceptance, say
  `Docker will change from <old mode> (<old socket>) to <new mode> (<new socket>)`. Socket text is `daemonSocket(p, uid)`,
  or `no socket` for `none`. Use `deps.uid` for rootless (`/run/user/<uid>/docker.sock`).
  Then require the acceptance the new mode needs:
  - `shared`: `--accept-shared-daemon`, or the typed `shared-daemon` (existing `SHARED_WARNING` + `typed`).
  - `host`: `--accept-root-equivalent`, or the typed `root-equivalent` (existing).
  - `rootless` / `none`: **new** `--accept-docker-change` (env `GUILDWISE_ACCEPT_DOCKER_CHANGE`), or the typed
    `change-docker`.
  - Not accepted: `throw new SetupError('Not accepted: Docker stays <old mode> (<old socket>); nothing was written')`
    **before** `writePolicy`, so the file is byte-for-byte unchanged. The current fallbacks (declined shared → rootless,
    declined host → none) must **not** run on a re-run.
  - Accepted: write the new fields as today. `delete next.dockerHost`, then set it for shared or macOS host. Delete
    `sharedDocker` only when the new mode is not `shared` (today's rule). On a shared → shared socket change the old
    record stays: the start-up check accepts only exactly the recorded socket, and `record-shared-docker` records the new
    one, because `sharedDocker.socket !== given`. Repeat the `Docker will change …` line in the summary.
  - Socket comparison for `asked`: compare `realpath(opts.dockerSocket)` (fall back to the given path if it does not
    resolve) with `curSocket`. `recordSharedDocker` stores the canonical path, so giving the same link again
    (`installer-policy-seal.test.ts:186`) is not a change.
- **First setup** (`!current.setupDone`): unchanged behaviour, including today's fallbacks. There is no earlier choice to
  keep, and existing tests (`setup.test.ts` lines 147-550) rely on it.
- `options.ts` / `command.ts`: add `acceptDockerChange` to `RawSetupFlags` and `SetupOptions` (`raw.acceptDockerChange === true ||
  truthy(e('ACCEPT_DOCKER_CHANGE'))`), and the commander option `--accept-docker-change`. Passing it through the installer
  (`common.sh`) is GWP-30's area. Leave it out here and mention it there.
- After a successful write, record the accepted Docker choice (D4).

`sharedDocker` is still written only by `recordSharedDocker`, which needs the sealed policy to already say `shared`. Only
an accepted setup can write that. So "sharedDocker only after the shared-daemon typed acceptance" holds by construction.

### D2. `PolicyStore.update` never changes Docker by accident (`policy/store.ts`)

```ts
const dockerKey = (p: Policy) => JSON.stringify([p.docker, p.dockerHost ?? null, p.sharedDocker ?? null]);

update(change: (p: Policy) => Policy | undefined, opts: { dockerChange?: true } = {}): Policy {
  const cur = this.read();
  if (cur.error) throw …;                                   // unchanged
  const draft = structuredClone(cur.policy);
  const next = PolicySchema.parse(change(draft) ?? draft);
  if (!opts.dockerChange && dockerKey(next) !== dockerKey(cur.policy))
    throw new Error('this change would alter the Docker choice (docker, dockerHost, sharedDocker): change Docker with guildwise-runner setup');
  this.write(next);
  return next;
}
```

- Only `recordSharedDocker` (`policy/shared-docker.ts:90`) passes `{ dockerChange: true }`. Its own re-check inside the
  callback stays.
- All approvals-page changes (`window/api.ts` `policyChange`, `deployPinHeld`, `rememberWriteFolders`), CLI grants,
  `ceo full-power` and `rememberVaultRemotes` get the guard for free. `applyChange` already turns a throw into a 409 with
  the message. No change to `api.ts` logic is needed, and the page stays read-only for Docker (no new `ChangeSchema` action).
- Sealing and `assertNotAgentSession` stay in `writeSealed`, unchanged.

### D3. One helper for the missing-socket message (`policy/docker-env.ts`)

```ts
/** The guildwise-admin arguments that set up this policy's Docker mode (null for none). */
export function dockerAdminArgs(p: Pick<Policy,'docker'|'dockerHost'|'runnerUser'>, platform = process.platform): string[] | null {
  const user = p.runnerUser?.mode === 'current' ? ['--user', p.runnerUser.name] : [];
  const sock = p.dockerHost?.replace(/^unix:\/\//, '');
  switch (p.docker) {
    case 'rootless': return ['docker', 'rootless', ...user];
    case 'shared':   return sock ? ['docker', 'shared', '--docker-socket', sock, '--accept-shared-daemon', ...user] : null;
    case 'host':     return ['docker', 'host', '--accept-root-equivalent',
                             ...(platform === 'darwin' && sock ? ['--desktop-socket', sock] : []), ...user];
    default:         return null;
  }
}

/** "policy says <mode> but there is no socket at <path>; run <command>", or null when the socket exists / no Docker. */
export function missingDockerSocket(
  p: Pick<Policy,'docker'|'dockerHost'|'runnerUser'>,
  o: { uid: number | null; instance: string | null; exists?: (path: string) => boolean; platform?: NodeJS.Platform },
): string | null {
  const socket = daemonSocket(p, o.uid);
  if (!socket || (o.exists ?? existsSync)(socket)) return null;
  const args = dockerAdminArgs(p, o.platform);
  return args ? `policy says ${p.docker} but there is no socket at ${socket}; run ${adminCommand(args, o.instance)}` : null;
}
```

- `exists` is injectable, so tests never touch `/run` (planner's note).
- `instance` is `instanceOfUser(currentUser())` in the product, the same as `cli.ts` uses for `adminDirOf`.
- Setup uses `dockerAdminArgs` too, so its printed root step and this message cannot drift apart.
- Example, single prod runner, uid 994:
  `policy says rootless but there is no socket at /run/user/994/docker.sock; run sudo /usr/local/lib/guildwise/guildwise-admin docker rootless`.
- Example, instance `prod`, shared:
  `policy says shared but there is no socket at /run/docker-svc/docker.sock; run sudo /usr/local/lib/guildwise/prod/guildwise-admin --instance prod docker shared --docker-socket /run/docker-svc/docker.sock --accept-shared-daemon`.
- `shared` with no `dockerHost` is invalid in the schema, so `daemonSocket` → null → no message. That is correct.

**Environment check** (`runner.ts:2807` `dockerDaemon`): after `dockerUnavailableReason()`, call
`missingDockerSocket(policy, { uid, instance })` and return `{ ok: false, cause: msg }` when it is set. Then ping as today.
Also map a ping ENOENT (a race) to the same text. Either re-check `missingDockerSocket` when the ping fails, or add
`missing: true` to the `DockerPing` failure for ENOENT. The panel then shows
`Docker daemon (policy says … ; run …)`. `apps/web` needs no change.

**Start-up check** (`policy/startup.ts`): `decideStartup` gets an optional `dockerNotices?: string[]`, built in
`cli.ts startupCheck` from `missingDockerSocket` (D3) and the mode-change check (D4). The notices go into the warn
`reasons` verbatim. They never cause a refusal. In `cli.ts:342-346`, log notices as they are, without the
"Run `guildwise-runner setup`…" suffix that the root-equivalence reasons get. Existing `toEqual({ action: 'ok' })`
tests stay green when there are no notices.

### D4. Warn when the mode changed without an accepted change

- File `docker-choice.json` beside `policy.json` (in `policyDir()`, mode 600, written atomically with `writeFileAtomic`),
  in the style of `NarrowingStore`: `{ docker, dockerHost?, at, by: 'setup' | 'record-shared-docker' | 'start' }`. It is a
  visibility record, not authority: nothing is granted from it.
- Written by:
  - setup after `writePolicy` (kept or accepted change), to `dirname(policyFile)`;
  - `recordSharedDocker` after its update;
  - the runner start **only when the file is missing** (the first start after the upgrade, which stays quiet).
- At start, if `record.docker !== policy.docker`, add the notice
  `the Docker choice changed from <old> to <new> since <by> on <at>, without a change accepted in setup; check it, then run guildwise-runner setup to confirm it`.
  The start does not overwrite the record, so the warning repeats until setup confirms the mode (a kept setup re-run
  writes the record).
- Small helpers in `docker-env.ts` or a new `policy/docker-choice.ts`: `readDockerChoice(dir)`,
  `writeDockerChoice(dir, p, by)`, `dockerChoiceNotice(record, p)`. Keep the comparison pure for tests.

### D5. Not in this card (backlog suggestion filed)

The `devops.ceiling` local steps (`runner.ts:1089, 1357, 3307, 3540, 3734`) tell the owner to run `setup`. Setup cannot
raise the ceiling (extra folders are only on the approvals page `#ceiling`). After this fix the re-run is harmless, but
the step should point to Approvals on this computer. That changes how limits are asked for, which the constraints keep
out of scope.

## Files to change

| File | Change |
|---|---|
| `apps/runner/src/setup/choices.ts` | `dockerOptionsFor` offers the current mode; `dockerDefault` keeps `current.docker` on a re-run |
| `apps/runner/src/setup/setup.ts` | keep / asked logic, change message, typed acceptance, refuse before write, record choice, use `dockerAdminArgs` |
| `apps/runner/src/setup/options.ts`, `setup/command.ts` | `--accept-docker-change` / `GUILDWISE_ACCEPT_DOCKER_CHANGE` |
| `apps/runner/src/policy/store.ts` | Docker guard in `update` (`dockerChange` opt-in) |
| `apps/runner/src/policy/shared-docker.ts` | pass `{ dockerChange: true }`; write the choice record |
| `apps/runner/src/policy/docker-env.ts` | `dockerAdminArgs`, `missingDockerSocket` (+ the choice-record helpers, or a new `docker-choice.ts`) |
| `apps/runner/src/policy/startup.ts` | `dockerNotices` input → warn reasons |
| `apps/runner/src/cli.ts` | build notices in `startupCheck`; log them without the setup suffix |
| `apps/runner/src/runner.ts` | env check `dockerDaemon` uses `missingDockerSocket` |
| `apps/runner/test/…` | new `docker-choice-keep.test.ts` (or extend `setup.test.ts`, `policy-approvals.test.ts`, `startup-check.test.ts`, `docker-ping.test.ts`) |

`window/api.ts` and `guildwise-admin.cjs` need no change. `window/api.ts` gets the guard through `PolicyStore.update`.

## Acceptance criteria → design → test

| AC | Design | Test (unit, temp dirs, sealed with `test/seal-helpers.ts`) |
|---|---|---|
| Setup re-run without Docker flags keeps a shared policy byte-for-byte | D1 `keep` | Sealed policy `setupDone: true, docker: shared, dockerHost: unix:///run/docker-svc/docker.sock, sharedDocker{…}` → `runSetup(deps, opts({ yes: true }))` → `JSON.stringify` of the three fields is equal before and after |
| Limits change through `applyChange` keeps Docker, only the limit changes | D2 | Window ctx as in `quiet-approvals-phase-b.test.ts:307`: `ceiling.set` adding a temp folder standing for `~/.cache/ms-playwright`, and `held.approve` with `alwaysWrites` → Docker fields equal, `ceiling.mountRoots` changed |
| Same for rootless | D1, D2 | Same two tests from `docker: rootless` → still rootless, no `dockerHost`, no `sharedDocker` |
| Mode change without acceptance refused, file unchanged; with acceptance applied and message names old and new | D1 `asked` | `--docker rootless` on shared without `--accept-docker-change` → `SetupError`, file bytes equal; with it → `out` contains `Docker will change from shared (/run/docker-svc/docker.sock) to rootless (/run/user/990/docker.sock)`. The reverse: `--docker shared --docker-socket … ` refused at `parseSetupOptions` without `--accept-shared-daemon`; interactive typed `shared-daemon` declined → refused, file unchanged |
| `sharedDocker` only after the shared acceptance; removed only in the accepted change | D1 + `recordSharedDocker` | After a refused switch to shared, `recordSharedDocker` still throws (`docker: rootless`); after an accepted switch away from shared, `sharedDocker` is gone; after a refused one, it is still there |
| Missing socket: start-up and env check give the exact text with the exact command | D3 | `missingDockerSocket` with `exists: () => false`, rootless uid 994 no instance, and shared instance `prod`: full strings asserted. `decideStartup({ …, dockerNotices: [msg] })` → `warn` with that reason. Env check: unit-test the `dockerDaemon` path (or a small exported `dockerDaemonCheck(policy, deps)` helper the runner calls) → `cause` equals the string |
| Production replay | D1 + D2 | Sealed shared policy → `applyChange` `ceiling.set` (ms-playwright stand-in) → `runSetup(opts({ yes: true }))` as the step told the owner → `docker: shared`, `dockerHost`, `sharedDocker` unchanged; and `PolicyStore.update(p => ({ ...p, docker: 'rootless' }))` throws |
| Mode-change warning (req. 4) | D4 | Record `shared`, policy `rootless` → notice text; record missing → written, no notice |
| Existing tests | — | Run `installer-policy-seal`, `policy-approvals`, `policy-integrity`, `quiet-approvals*`, `gate-fixes-*`, `setup*`, `startup-check`, `docker-ping`, `window-*` |

## Risks

- **Existing setup tests that re-run with a different `--docker`.** `setup.test.ts` uses fresh machines (`setupDone`
  false) for its Docker cases, so they keep today's behaviour. Check `installer-policy-seal.test.ts` and
  `setup-choices.test.ts` for re-runs that switch mode. If one does, it must now pass the acceptance. That is the intended
  behaviour change.
- **Installer re-install on a workstation that changes mode** (`--docker rootless` on a shared box) now stops with "not
  accepted". That is correct, but GWP-30 must pass `--accept-docker-change` through when the person asked for it.
- **The guard in `update` is strict.** A future caller that really must change Docker has to opt in on purpose, which is
  the point.
- **`docker-choice.json` is not sealed.** It only produces warnings, and it is in the 700 policy folder.

## Out of scope

The `devops.ceiling` step text (D5), the `doctor` Docker lines, the approvals page offering a Docker switch, and any web
change.
