# A12.4 One-command runner installer that ends with a Ready workstation

## Question

How does one installer run take a fresh Ubuntu computer to "Ready" for a pnpm + Docker project, with at most one typed
acceptance and no terminal command afterwards? The run has to cover these things:

- pairing;
- the Docker choice;
- the DevOps grant for the organisation's DevOps engineer;
- the project's repositories under the runner code folder;
- a trust profile (Standard or Strict, from GWP-27).

Constraints: the server only serves the script; the profile and the grant are written locally, sealed, and only after
the owner's typed acceptance. Strict must give exactly the 1.10.x policy. Windows and macOS must keep working.

Owner decisions that bind this design (ledger):

- **fac4e247 (GWP-27):** "Standard without dependency installs (c): those still ask."
- **c13992e5 (this card):** "At install, list the project repositories the server offers and let the same typed
  acceptance also allow dependency installs for exactly those repositories (a new per-repository allowance in the
  sealed policy). Repositories added later still ask."

## Revision note (assumption review against landed GWP-27, `development` 56fe37fe)

The design was written before GWP-27 landed. Each assumption was checked against the landed code:

| # | Assumption | Result |
| --- | --- | --- |
| 1 | `trustProfile` optional sealed field, absent = strict | **Holds.** `schema.ts:222` `z.enum(['strict','standard']).optional()`; `profileOf` defaults to strict. |
| 2 | `trust-profile.ts` exports `STANDARD_ACCEPT_PHRASE`, `profileOf`, `profileAllows`, `STANDARD_ALLOWS` (`dependencyInstalls: false`) | **Holds.** Phrase "I accept the Standard profile"; also `STANDARD_DESCRIPTION`, `standardContents`, `toolDownloadsAllowed`, `inCodeFolder`, `beyondKind`, `SETUP_BEYOND`. |
| 3 | Standard returns `run{toolsOnly, withDeps}` and `ensure.ts` has a deps hook in tools-only mode | **Does not hold.** The run variant is only `{ action: 'run'; toolsOnly?: boolean }` (`gate.ts:26`); no `withDeps`. `ensure.ts` step 3 defers **every** dependency step in `toolsOnly` (`ensure.ts:339-346`), and `ensureEnv` opts are `{toolsOnly, onlyTools, extraTools}` (`runner.ts:2708`). This card adds the hook itself (§3 revised). |
| 4 | The `toolInstall` tick branch comes before the Standard branch | **Holds** (`gate.ts:318` before `:321`). The order fix stays. |
| 5 | The ceiling still caps Standard | **Holds.** A path inside the code folder but not under `ceiling.mountRoots` (or with an empty `mountRoots`) is refused (`gate.ts:330-340`). The ceiling write in setup stays. |
| 6 | `heldEnvEnsure` and beyond lines exist | **Holds, other shape.** `heldEnvEnsure(policy, payload, left: string[])` (`gate.ts:351`) maps every left item to one generic line ("… is a dependency install or a tool without a checksum: not part of the Standard profile"), folded in by `withBeyond` (stripped under Strict). Items are plain strings (`step.name` or `step.name (repo name)`), so the repository is not known there. §3 revised adds a per-item repository map. |
| 7 | Approvals-page `trust.profile` block and `grants.trustProfile` exist | **Holds.** `window/api.ts:373` (strict schema, phrase checked at `:542`), the view model at `:256-258`, the UI in `window/static/window.js`, and `grants.ts:88`. |

Changed sections: Findings ("GWP-27 as landed"), §3, Tests (ensure and heldEnvEnsure), and the assumptions section.
Everything else is unchanged.

## Findings (code read on `development`, dbf872d2; GWP-27 part re-read on 56fe37fe)

### What the installer already does (`apps/server/src/installer/templates/linux.sh` `main`, `common.sh`)

These are the 15 steps of `main` that matter here:

| Step | Function | Relevant behaviour |
| --- | --- | --- |
| 10 Pairing | `pair_runner` | `runner pair --code`. The pair response writes `setup-offers.json`: the organisations, the DevOps engineer the server hired for this workstation **in the same append as the pairing** (`commands/workstations.ts` `devopsHireEventsNew`), and the repositories of the served organisations (`commands/setup-offers.ts`). The server also queues `repo.clone` for the existing project repositories during pairing (card 22). |
| 12 Code folder | `add_repo_folders` | Registers `~guildwise-runner/src` (dedicated user, the default) as the runner's repository root (`runner repos add`). Note: the current-user mode registers `~/src`, while `setup/workspace.ts clonesDir` names `~/guildwise-runner/src`. |
| 14 Local permissions | `set_local_permissions` → `guildwise-runner setup` (runner, as the runner user, `</dev/tty`) → `apply_root_choices` | The runner's `setup` shows **one screen** (`setup/screen.ts`, model in `setup/choices.ts`). Item 1 is the DevOps grant per offered organisation, **default No** (rv6-6). Item 3 is Docker (default rootless). Item 5 is install scripts per repository. Item 7, "DevOps helpers may install tools", is sent to the server as the workstation switch "Install packages and tools" (`devops.install.local` → `applyLocalInstallChoice`). Item 8 is `toolInstall`. Item 10 is the ceiling. `setup` then writes and seals `policy.json` (`writePolicy`), and root's part runs afterwards. |
| 15 Start and check | `install_service`, `wait_until_connected`, `open_approvals_page`, `run_doctor`, `summary` | `summary` prints "**<App> is ready.**" when the local doctor has no FAIL. It never looks at the project environment. |

`setup` has a prompter only when `process.stdin.isTTY && !opts.yes` (`setup/command.ts`). Without a terminal, or with
`--yes`, nothing typed can be accepted. Every typed acceptance today (`root-equivalent`, `shared-daemon`,
`change-docker`) is checked inside the runner, not in the server-served script.

### Why a fresh workstation does not reach Ready today

1. **Grant.** Item 1 starts at No, so DevOps is refused until `devops grant` (GWP-23/29 will park that instead of
   rejecting).
2. **Install switch.** Item 7 is "As set on the website" (off), so `env.ensure` arrives with `access.allowInstall:
   false`. Tools and dependencies are then `skipped` and the environment is not ready.
3. **Dependency install hold.** Even with the switch on and `toolInstall` (or Standard), `gateEnvEnsure` returns
   `{run, toolsOnly}`. The pnpm install is `deferred` and held: one local yes on Approvals on this computer
   (`runner.ts ensureToolsOnly`).
4. **Paths.** If the server switch "Writable paths" lists folders, every `env.ensure` is held ("installs and extra
   paths"). Under GWP-27's Standard such a path passes only when it is inside the code folder **and** under
   `ceiling.mountRoots`. Otherwise it is refused.
5. **No project-level check.** The installer prints "ready" after the local doctor, before any project was cloned or
   prepared.

Steps that already work with no command: the clone (`repo.clone` is plain runner code, never held, into
`config.repoRoots[0]`) and Docker (rootless by default, installed by root's part of the installer).

### GWP-27 as landed (`development` 56fe37fe)

- `trustProfile?: 'strict'|'standard'` (absent = strict) in `PolicySchema` (`schema.ts:222`), sealed with the rest.
- `policy/trust-profile.ts`: `STANDARD_ALLOWS` (`dependencyInstalls: false`), `STANDARD_DESCRIPTION`,
  `STANDARD_ACCEPT_PHRASE` ("I accept the Standard profile"), `profileOf`, `profileAllows`, `standardContents`,
  `toolDownloadsAllowed`, `inCodeFolder`, `beyondKind`, `SETUP_BEYOND`.
- `gate.ts gateEnvEnsure(policy, payload, ctx{codeRoots, folderOk})`:
  1. no widening → `run`;
  2. **`toolInstall` tick, no paths, setup done → `{run, toolsOnly: true}`** (first);
  3. Standard, setup done → paths outside the code folder are held with beyond lines; paths inside the code folder but
     beyond `ceiling.mountRoots` are refused; otherwise `{run, toolsOnly: true}`;
  4. otherwise the 1.10.x hold.
- `GateDecision` run variant: `{ action: 'run'; toolsOnly?: boolean }`. There is no `withDeps`.
- `runner.ts:3204` sends a tools-only `env.ensure` to `ensureToolsOnly(commandId, payload)` (`:3250`), which calls
  `ensureEnv(p, { toolsOnly: true })` and, when `report.deferred` is not empty, holds with
  `heldEnvEnsure(policy, payload, report.deferred)` plus a "Still waiting for your yes" list.
- `toolchain/ensure.ts` step 3: in `toolsOnly`, every dependency step of every run is pushed to `deferred`
  (`step.name`, or `step.name (run.name)` with several repositories). It has no per-repository hook.
- `withBeyond` strips `beyond` under Strict, so summary, detail and `commandHash` stay as in 1.10.x.
- `grants.trustProfile(p, v)` sets the field. The Approvals page has `trust.profile` (`window/api.ts`, standard needs
  the exact phrase), its view model and the UI in `window/static/window.js`.

## Options

### O-A. Where the profile is chosen

| Option | Verdict |
| --- | --- |
| A1. In the bash script (`ask_typed_yes`) and passed to setup as a flag | Rejected. A flag can come from a script the server generated. AC "the server cannot pre-select or force Standard" would then rest on the script's honesty. |
| **A2. Inside `guildwise-runner setup` (the signed runner), with the same prompter and TTY rule as the Docker acceptances; no flag and no environment variable for Standard** | **Chosen.** The acceptance lives in the runner. A pipe or `--yes` cannot give it, and the setup offers carry no profile. |
| A3. Only on the Approvals page after install | Rejected. It needs a browser pairing and a second step (AC1). |

### O-B. What one acceptance covers

| Option | Verdict |
| --- | --- |
| B1. Profile only; grant, switch and repositories stay separate screen edits | Rejected. Three to five more answers, and the dependency install still asks, so AC1 fails. |
| **B2. One "Standard" block that names everything it will write: the profile, the DevOps grant for each offered helper, the "Install packages and tools" switch, the code folder added to the ceiling, and dependency installs for each offered repository (owner c13992e5). One typed sentence accepts it. The screen still allows narrowing any line afterwards** | **Chosen.** One acceptance. Every item is named on screen before the sentence is typed. Nothing beyond what is listed. |

### O-C. How the installer knows "Ready"

| Option | Verdict |
| --- | --- |
| C1. Keep the local doctor only | Rejected: it gives a false Ready (finding 5). |
| C2. New unauthenticated server endpoint `GET /install/:token/readiness` | Workable, but it adds a token-authenticated read of project data, and the token expires in 30 minutes, which a long install can outlive. |
| **C3. The runner records what it did locally (clones, env.ensure results and holds) in `<pairing>/readiness.json`; a new `guildwise-runner ready --wait <s>` prints doctor-style lines; the installer reports them as health checks** | **Chosen.** No new endpoint. It reports what actually happened on this computer, including local holds the server cannot explain. The wizard shows the lines through the existing `doctor:` progress steps. |

## Design

### 1. Data model (`apps/runner/src/policy/schema.ts`), on top of GWP-27

Add next to `trustProfile`:

```ts
/**
 * A12.4 (owner 2026-12-02): repositories (normalized remote, the `installScripts` key) whose dependency installs run
 * without a local yes while `trustProfile` is `standard`. Written only by `guildwise-runner setup` after the typed
 * Standard acceptance, for exactly the repositories the server offered and the screen listed. Repositories added later
 * are not in it and still ask. Removed when the profile narrows to strict. Absent: none. Never taken from the server.
 */
dependencyInstallRepos: z.record(z.string().min(1).max(500), z.literal(true)).optional(),
```

- Use `.optional()`, so `DEFAULT_POLICY` and every Strict write stay byte-identical (AC3). In `superRefine`, add: at
  most 500 keys.
- The seal covers it automatically (it is part of the written object, like `trustProfile`).
- `grants.ts`:
  - `export function dependencyInstallRepos(p: Policy, ids: readonly string[] | null): Policy`. `null` or empty deletes
    the field.
  - Change `grants.trustProfile(p, 'strict')` so it also deletes `dependencyInstallRepos` (the `standard` case is
    unchanged). A later widening on the Approvals page then does not silently bring the list back, because that page
    never adds repositories.

### 2. Profile helpers (`apps/runner/src/policy/trust-profile.ts`)

```ts
/** A12.4: the repositories of an env.ensure whose dependency installs run without a local yes (Standard only). */
export function depsAllowedFor(
  p: Pick<Policy, 'trustProfile' | 'setupDone' | 'dependencyInstallRepos'>,
  repos: readonly { remoteUrlNormalized: string }[],
): string[] {
  if (profileOf(p) !== 'standard' || p.setupDone !== true) return [];
  const ids = repos.map((r) => r.remoteUrlNormalized);
  if (STANDARD_ALLOWS.dependencyInstalls) return ids; // stays false per owner fac4e247
  const allowed = p.dependencyInstallRepos ?? {};
  return ids.filter((id) => allowed[id] === true);
}

/** Beyond line for a repository whose dependency install still asks under Standard. */
export const depsBeyond = (name: string): string =>
  `install the dependencies of ${name}: this repository was added after the Standard profile was accepted, so its installs still ask`;
```

### 3. Gate and run time (revised: GWP-27 landed without `withDeps` or a deps hook)

**Gate (`policy/gate.ts`).**

- Run variant becomes `{ action: 'run'; toolsOnly?: boolean; depsRepos?: string[] }` (normalized remotes whose
  dependency steps may run inside a tools-only run). Absent = none, which is GWP-27's behaviour.
- **Order fix (required).** In `gateEnvEnsure`, move the Standard branch (`gate.ts:321-343`) **before** the `toolInstall`
  tick branch (`:318`). The tick branch then applies only under Strict, which is exactly today's behaviour. Without
  this, a Standard install with the default tick and no extra paths returns the tick's `{run, toolsOnly}` and never
  gets `depsRepos`.
- The Standard "everything inside" return (`:342`) becomes:

  ```ts
  const depsRepos = depsAllowedFor(policy, p.repos);
  return { action: 'run', toolsOnly: true, ...(depsRepos.length ? { depsRepos } : {}) };
  ```

  Every other return in `gateEnvEnsure` is unchanged (Strict results stay deep-equal).

**Runner (`runner.ts`).**

- `runCommandGated` (`:3204`): `void this.ensureToolsOnly(commandId, payload, d.depsRepos ?? [])`.
- `ensureToolsOnly(commandId, payload, depsRepos)` calls
  `this.ensureEnv(p, { toolsOnly: true, depsAllowed: (remote) => depsRepos.includes(remote) })`.
- `ensureEnv`/`ensureEnvLocked` opts gain `depsAllowed?: (remoteUrlNormalized: string) => boolean` and pass it into the
  `ensureEnvironment` deps.

**Ensure (`toolchain/ensure.ts`).**

- New dep on the deps interface (next to `toolsOnly`):

  ```ts
  /**
   * A12.4: in a `toolsOnly` run, the repositories whose dependency steps may still run (Standard plus the per-repository
   * allowance in policy.json). Absent: none, every dependency step is deferred.
   */
  depsAllowed?: (remoteUrlNormalized: string) => boolean;
  ```

- Step 3, in the `toolsOnly` branch (`ensure.ts:339-346`):
  - when **no tool was deferred** (`deferred` from the tool reports is empty) split `runs` into
    `allowedRuns = runs.filter((r) => deps.depsAllowed?.(r.remote) === true)` and the rest;
  - `reports.push(...(await installDependencies(allowedRuns, tables, p.access, done, deps, log)))`. The deps box
    (`depsExec`), `planInstall`'s script-free modes, `installScriptsAllowed`, registries and the `access.allowInstall`
    check are all unchanged;
  - every dependency step of the other runs is deferred exactly as today, and its deferred item is also recorded in a
    new `deferredDeps: Record<string, string>` (deferred item → repository name);
  - when any tool was deferred (a tool without a checksum), all dependency steps are deferred as today: the command will
    be held anyway, and the replay after the yes runs everything. This avoids running an install whose tool is
    missing.
- `EnsureReport` becomes `EnvironmentReport & { deferred?: string[]; deferredDeps?: Record<string, string> }`, and
  `deferredDeps` is set only alongside `deferred`.
- `ensureToolsOnly` strips `deferredDeps` from the result it sends, just as it strips `deferred` today. The server
  schema does not change.

**Re-hold text (`heldEnvEnsure`, `gate.ts:351`).**

- Signature: `heldEnvEnsure(policy, payload, left, depRepoOf?: (item: string) => string | undefined)`.
- For each `left` item: when `policy.dependencyInstallRepos` exists and `depRepoOf(item)` names a repository, the line is
  `depsBeyond(name)`. Otherwise it is GWP-27's generic line, unchanged. A Standard profile accepted on the Approvals page
  (no list) keeps GWP-27's text.
- `ensureToolsOnly` passes `(item) => report.deferredDeps?.[item]`.
- Under Strict, `withBeyond` strips every beyond line, so the summary, the detail and the `commandHash` are byte-identical
  to today's.

**Server fix for a real race** (`apps/server/src/commands/workstation-setup.ts applyEnvEnsureResult`). When the
payload's `access.allowInstall` differs from the workstation's current `devops_access.allowInstall`, and the report is
not `ready`, queue one more `env.ensure` with reason `access_changed`.

- Why: today `afterAccessChangedIn` skips projects in `preparing`, so a check that started before item 7's switch
  reached the server ends as "not ready" and is never asked again.

### 4. Setup: the Standard block (`apps/runner/src/setup/`)

#### `choices.ts`

`Choices` gains:

```ts
trustProfile: 'strict' | 'standard';      // from current.trustProfile ?? 'strict'; never from opts or offers
standardAccepted: boolean;                // the typed sentence was given in THIS run
depsRepos: RepoItem[];                    // offered repositories (same normalized ids as item 5), allow = in policy
codeFolders: string[];                    // the runner config's repoRoots that pass ceilingRootRefusal
```

`applyChoices(c, next)` adds these steps:

- When `c.standardAccepted`:
  - `next.trustProfile = 'standard'`;
  - `dependencyInstallRepos` = every listed `depsRepos` id, merged with the ids already in the policy;
  - `ceiling.mountRoots` = the union of the current roots and `codeFolders` (at most 20);
  - `devopsInstall = true` (item 7 chosen).
- When `c.trustProfile === 'strict'` and the current policy is standard: `grants.trustProfile(next, 'strict')`, which
  also drops the list. On a policy without the field, nothing is written.
- Item 1: when the Standard block was accepted, each offered organisation with a helper starts at Yes. The person may
  still set it to No on the screen afterwards (narrowing).

#### `trust.ts` (new, about 120 lines): `askTrustProfile(choices, p, say)`

It is called in `runSetup` after `initialChoices` and before `runScreen`, only when `p !== null`. It shows:

```
How much may DevOps do on this computer without asking you?

 Standard: without asking you each time, DevOps may
   - download the tools your projects need, only with a published checksum, into the runner's own folder
   - clone and write in new folders inside /home/guildwise-runner/src (the runner's code folder)
   - install the dependencies of these repositories, without their install scripts unless line 5 allows them:
       website (github.com/acme/website)
       api (github.com/acme/api)
   - use Docker only through the gatekeeper on this computer
   It also lets the DevOps helper "Devon" of Acme (you are Owner) work on this computer,
   and turns on "Install packages and tools" for this workstation.
   Everything else still asks you: deploys, recipe changes, release packaging and signing, secrets, writes outside
   the code folder, tools without a checksum, and repositories added later.

 Strict: ask for everything, as before.

Type "I accept the Standard profile" to choose Standard, or press Enter for Strict:
```

- The phrase is `STANDARD_ACCEPT_PHRASE` from `policy/trust-profile.ts`, so the terminal and the Approvals page use the
  same sentence. The bullet lines may reuse `STANDARD_DESCRIPTION` where its wording fits; the dependency line is this
  card's own (the per-repository list).
- The answer is compared exactly after trim. Anything else is Strict, and setup says "Strict: everything asks, as
  before."
- No list item is shown for what does not exist: no helper offered → "No DevOps helper is offered for this
  workstation yet"; no repositories → "no project repositories yet".
- **Re-run with the profile already Standard:** the block says "Standard (accepted before)". It lists the offered
  repositories that are not in `dependencyInstallRepos` as "added since: their installs still ask". Typing the
  sentence again adds exactly those; Enter leaves the profile and the list unchanged (S4: a re-run never widens or
  revokes by itself).
- **Screen** (`screen.ts`): a new top row ` 0  How much DevOps may do without asking .... Standard | Strict`. The edit
  key `0` asks the block again: the sentence for Standard, or `1) keep  2) Strict` to narrow. Item 8 shows
  "included in Standard" under Standard, and the stored tick is untouched.
- **Code folders:** read from each pairing's `config.json` (`runnerPaths(entryDir(...)).config`, `repoRoots`). Fall
  back to `clonesDir(home, mode)`. Each folder is checked with `ceilingRootRefusal` (`box/folder-check.ts:62`, the same
  check the Approvals page uses). A refused folder is left out, and the summary says why.
- **Summary** (`setup.ts` step 6) gets two lines: `trust profile  Standard (accepted at this keyboard)` or `Strict`,
  and `dependency installs  2 repositories without asking`.

#### Server and flag rules (AC4)

- `options.ts`: no new option. `GUILDWISE_TRUST_PROFILE` is not read.
- `SetupOffersSchema` stays a plain `z.object`, so an unknown `trustProfile` key from the server is stripped.
- `render.ts` gets no profile variable.
- `--yes`, or no TTY: no prompter, so the profile and the list stay exactly as they are (absent = Strict).

### 5. Readiness: `guildwise-runner ready` (`apps/runner/src/health/readiness.ts` new, about 200 lines)

**`ReadinessLog`** is written by the runner service: `<pairing dir>/readiness.json`, mode 600, through
`writeFileAtomic`, capped at 100 projects and 200 clones. It records:

- the time of connection;
- per clone (remote): name, `cloning|cloned|failed`, detail and fix from `RepoCloneResult`;
- per env.ensure (projectId): repository names, `preparing|ready|failed|needs_access|held`, the summary, the first fix
  line, and the held id with its beyond lines;
- `lastEventAt`.

Hooks in `runner.ts`:

- at the `repo.clone` handler, start and end;
- in `runCommandGated` for `env.ensure`, on start, report, hold and the `ensureToolsOnly` re-hold.

**CLI** (`registerReadyCommand` in `cli.ts`): `guildwise-runner ready [--wait <seconds>] [--quiet-for <seconds>] [--data-dir]`.

- A pure function, `settle(status, readiness, now, opts)`, decides. It returns done when:
  - the runner is connected;
  - nothing is `cloning` or `preparing`;
  - nothing new has happened for `quietFor` (default 30 s);
  - and at least 60 s have passed since the connection (time for queued commands to arrive).
  Otherwise it polls every 3 s, up to `--wait` (the installer passes 900).
- Output uses the doctor's line format, plus two new tags:
  ```
  ok    project website, api: Ready (Node.js 22.23.5, pnpm 12.8.1, Docker 29.10.0)
  wait  project website: still preparing (installing pnpm 12.8.1)
  held  project api: install the dependencies of api waits for your yes on Approvals on this computer (http://127.0.0.1:47650/): this repository was added after the Standard profile was accepted
  FAIL  repository api: could not clone: authentication failed. Fix: connect the git host on the Workstations page, then press Try again
  FAIL  project website: Docker is not available to the runner. Fix: <the report's fix>
  ok    projects: none for this workstation yet (add a repository to a project; this computer prepares it by itself)
  ```
- Exit codes: 0 when everything is ready or there are no projects; 1 for any FAIL or held; 4 when the wait ran out
  while still preparing.

### 6. Installer (`apps/server/src/installer/templates/common.sh`, `linux.sh`)

- New `ready_supported()`, same shape as `record_supported`: the help text names `ready`.
- New `wait_for_projects()`:
  - It runs `runner ready --wait 900`, prints the lines indented, and reports each line as `doctor:project …`
    progress (`ok`, `warn` for wait, `fail` for held or FAIL), so the wizard shows them with the other health checks.
  - It sets `PROJECTS_STATE` to `ready`, `none`, `missing` or `preparing`.
  - With an older runner: a note "this runner version cannot check the projects", and `PROJECTS_STATE=unknown`.
- `linux.sh main`: `STEP_TOTAL=16`, and a new step **"Preparing your projects"** after `run_doctor`. macOS `main` and
  `windows.ps1` are unchanged. The Windows path runs the Linux script inside WSL, so it gets the step, and the
  PowerShell file is untouched.
- `summary()` cases:

  | Case | Output | Exit | Report |
  | --- | --- | --- | --- |
  | Doctor ok and projects `ready` or `none` | "**<App> is ready.**" (the Ready of AC1) | 0 | `summary done success` |
  | `missing` | "**<App> is installed, but these are still missing:**", the FAIL and held lines, then "Fix each as its line says. This computer carries on by itself once they are fixed; you do not need to run the installer again." | 2 | `summary done failed: still missing …` |
  | `preparing` (timeout) | "**<App> is installed and still preparing <project>.** It carries on by itself; follow it on the Workstations page (Development environment)." | 0 | `summary done failed: still preparing` (never a false Ready on the wizard) |
  | `unknown` (older runner) | today's summary, unchanged | as today | as today |

- `set_local_permissions`: the `note` before the screen now says the first question is how much DevOps may do
  without asking. Nothing else changes, and no profile flag exists to pass on.

### 7. Approvals page (`apps/runner/src/window/api.ts`, `window/static/window.js`, on GWP-27's profile block)

- View model (`api.ts:256-258`): add `dependencyInstallRepos: string[]` (sorted keys; empty under Strict).
- UI (`window.js`, GWP-27's trust profile block): under Standard, show "Dependency installs without asking" with the
  repository list. Each repository gets a **Remove** button (one click, narrowing).
- New allow-list entry next to `trust.profile` (`api.ts:373`):
  `z.object({ action: z.literal('trust.depsRepo.remove'), repo: z.string().min(1).max(500) }).strict()`. It goes
  through `policyChange('dependencyInstallRepos', …)` (sealed and audited). Removing the last entry deletes the field.
- `trust.profile` → `strict` drops the list (through `grants.trustProfile`, §1).
- There is no add action: repositories are added only by setup's typed acceptance (c13992e5).

### 8. Docs

- `docs/USER-GUIDE.md` 3.4:
  - steps 6 and 7: the Standard block first, then the screen; step 7 ends with "Preparing your projects" and
    **Ready**;
  - a paragraph "Standard or Strict" listing what Standard covers, what still asks, the typed sentence, and how to
    narrow later;
  - line 0 in the line list;
  - the "five steps" (grant, folders, switch) disappear from the path for a new workstation.
- 3.4c: the profile block and the repository list.
- 9.1, new rows:
  - "The installer says 'installed, but these are still missing'": one row per kind (clone authentication, Docker,
    held dependency install);
  - "still preparing after 15 minutes".
- `docs/RUNNER.md`:
  - `guildwise-runner setup`: the Standard block, the re-run rules, and that there is no flag;
  - a new `guildwise-runner ready` section;
  - GWP-27's "Trust profile" subsection: `dependencyInstallRepos` and the per-repository line;
  - Guided install: the new step.
- `apps/web/src/pages/Help.tsx SetupCard` shows the server's setup checklist, not installer steps: no change.

## Acceptance criteria mapping

| Criterion | Design |
| --- | --- |
| Fresh Ubuntu reaches Ready for pnpm + Docker with one run and at most one typed acceptance, no command afterwards | §4: one sentence writes the profile, the grant, item 7, the code folder in the ceiling and the dependency repositories. §3: the env.ensure tool downloads and pnpm install run with no hold, and the race fix covers a check that started too early. Clones and rootless Docker already need nothing. §5 and §6 wait for the project and print **Ready**. Fresh-VM test on UAT (tester): count the prompts (sudo password, the sentence, the Claude sign-in choice, optional browser pairing) and the commands afterwards (0). |
| Installer covers pairing, Docker, DevOps grant and trust profile, none needing a separate command | Pairing (step 10) and Docker (line 3, rootless default, root part in `apply_root_choices`) are unchanged. The grant and the profile come from the Standard block (§4). |
| Strict = exactly the 1.10.x policy; Standard is written sealed | Enter, a wrong sentence, `--yes` or no TTY write no `trustProfile`, no `dependencyInstallRepos`, no ceiling root and no item 1 Yes: a byte-identical policy (test). Standard goes through `writePolicy` (sealed), and the test re-reads it with the seal `ok`. |
| Profile needs the typed acceptance; the server cannot pre-select or force Standard | §4 server and flag rules: the acceptance is in the runner, TTY only, exact sentence. No flag, no environment variable, no offers field, no header variable (tests). |
| Missing Docker or anything else gives a plain message, not a false Ready | §5 FAIL and held lines with the fix; §6 `summary` prints Ready only when the doctor and every project are ok. |
| Existing installer tests pass, extended | §Tests. |
| USER-GUIDE setup chapter shows the flow | §8. |

## Tests (unit only)

**Runner**

- New `test/setup-trust-profile.test.ts`, with the scripted prompter as in `setup.test.ts`:
  1. Enter leaves the policy without `trustProfile` or `dependencyInstallRepos`, with item 1 No and the ceiling roots
     unchanged; deep-equal to the same run with the block skipped.
  2. The exact sentence gives `standard`, the repositories normalized, every offered helper granted, `devopsInstall:
     true` and the code folder in `mountRoots`, and `readPolicy` reports the seal ok.
  3. A wrong sentence, other casing, or a partial sentence gives Strict.
  4. With no prompter (`--yes`) and `GUILDWISE_TRUST_PROFILE=standard` in the environment, the result is Strict.
  5. Offers carrying `trustProfile: 'standard'` are stripped, and the result is Strict.
  6. A re-run under Standard with Enter changes nothing. A newly offered repository is listed as "still asks";
     typing the sentence again adds only it.
  7. Edit 0 → Strict gives `trustProfile: 'strict'` and drops the list.
  8. After Standard, editing 1a to No leaves that grant unwritten.
  9. A code folder that `ceilingRootRefusal` refuses is not added, and the summary says why.
- `test/trust-profile.test.ts` (GWP-27's file), additions:
  - `gateEnvEnsure` under Standard: all repositories allowed → `{run, toolsOnly, depsRepos: all}`; some allowed →
    the subset; none → no `depsRepos` key (deep-equal to GWP-27's result);
  - Strict with a hand-made `dependencyInstallRepos` → today's results (tick run, hold) byte for byte;
  - Standard with `toolInstall: true` and no paths → the Standard branch with `depsRepos` (the order fix);
  - `depsAllowedFor` with setup pending → [];
  - `grants.trustProfile(p, 'strict')` drops `dependencyInstallRepos`.
- `ensure.ts` (the existing ensure test file with `depsExec`):
  - `toolsOnly` with `depsAllowed` for one of two repositories runs the deps step through `depsExec` only for that
    repository, defers the other, and `deferredDeps` maps its item to its name;
  - `toolsOnly` with a deferred tool (no checksum) and `depsAllowed` for every repository defers every deps step;
  - `toolsOnly` without `depsAllowed` gives exactly today's report.
- `heldEnvEnsure`: with `dependencyInstallRepos` and a `depRepoOf` match the beyond line is `depsBeyond(name)`;
  without the list it is GWP-27's line; under Strict summary, detail and `commandHash` are unchanged.
- `test/readiness.test.ts`:
  - `settle` cases: no projects, preparing, ready, held, clone failed, Docker failed, timeout, not connected, inside
    the first 60 s;
  - `ReadinessLog` caps and the atomic write.
- Approvals page (`window-page` / `window-server` style): `trust.depsRepo.remove` is sealed and audited; an extra field
  gives 403; narrowing to Strict drops the list.

**Server**

- `installer-easy-setup.test.ts`:
  - `set_local_permissions` passes no trust flag, even with `GUILDWISE_TRUST_PROFILE` set;
  - `wait_for_projects` with a stubbed `runner ready` that prints ok lines → doctor progress plus "is ready" and
    exit 0;
  - a FAIL or held line → "still missing" with the line and exit 2;
  - exit 4 → "still preparing", with no "is ready";
  - an older runner (no `ready`) → a note, and the summary is unchanged.
- `installer-render.test.ts`:
  - the bash header has no profile variable;
  - the Linux main calls `wait_for_projects`, and the macOS body does not;
  - the PowerShell output is unchanged (existing tests).
- `workstation-setup` test: an `env.ensure` result run with `allowInstall: false` while the workstation now has
  `true` queues one more `env.ensure` (`access_changed`); with equal access, nothing more is queued.

**Not run here (for the tester)**

- The fresh-VM Ubuntu install to Ready on UAT (pnpm + Docker project), recording the prompts and the commands
  afterwards;
- the existing installer E2E (`e2e/tests/installer.spec.ts`).

## Assumptions about GWP-27 (reviewed after it landed)

See the revision note at the top. 1, 2, 4, 5 and 7 hold as written. 3 did not hold: GWP-27 has no `withDeps` and no
deps hook, so §3 adds `depsRepos` on the run decision and `depsAllowed` in `ensure.ts` directly. 6 holds with another
shape: `heldEnvEnsure` takes plain item strings, so §3 adds `deferredDeps` and a `depRepoOf` lookup for the
per-repository line.

## Risks

- **The server-served script is code the user runs.** A hostile server could serve any script. The protections that
  matter:
  - the acceptance is in the signed runner, needs a TTY and the exact sentence;
  - the runner release is checked against the signed manifest (unchanged);
  - the offers can name things but never choose them.
  This is the same model as the Docker acceptances.
- **Granting every offered helper with one sentence** relaxes rv6-6's "a yes per item". It stays inside its intent:
  each organisation and helper is named in the block before the sentence, and each can be set to No on the screen
  right after. A workstation that serves several organisations sees them all listed.
- **Ceiling root under Strict after narrowing.** Narrowing on the Approvals page leaves the code folder in
  `mountRoots`, and it stays visible and removable there. Leaving it is safe: in 1.10.x a Desk click still needs the
  server switch, and the folder is the runner's own clones.
- **Partial deps run then hold.** In a project with one allowed and one later-added repository, the allowed install
  runs and the command is then held for the other. After the yes, the replay runs the full ensure, including the
  already-installed repository again (idempotent, a few seconds).
- **Readiness timing:** a project added to the server during the 60 s window may be missed. The line then says "none
  yet", and the workstation still prepares it by itself.
- **Wizard result on a timeout:** the session is marked failed while the computer is still preparing. A `pending`
  result in `InstallerStatusSchema` would be nicer; that is a possible follow-up.
- **Current-user mode code folder mismatch** (`~/src` registered, `clonesDir` says `~/guildwise-runner/src`). This
  design uses the config's `repoRoots`, which the gate also uses (`codeRoots: this.freshConfig().repoRoots`), so the two
  agree. The mismatch itself is older and out of scope.
- **Size:** about 900 to 1200 changed lines over runner setup, policy, gate, ensure, health, window, the installer
  templates, one server function, tests and docs. Risk tier is already large.

## Out of scope

- Passkey approvals (GWP-31).
- Grouping held requests (GWP-28).
- The Desk item for a missing grant or switch (GWP-23/29). With Standard accepted at install, the grant exists, so
  that path is not reached on a new workstation.
- A flag to choose Standard unattended. This is deliberately absent; an unattended install stays Strict and can widen
  on the Approvals page.
