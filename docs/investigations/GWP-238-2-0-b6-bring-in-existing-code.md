# GWP-238 (2.0 B6): Bring in existing code — design

Date: 2026-12-16. Status: design, ready to build once B1 (GWP-243) and B4 (GWP-240) have merged.

## 1. The question

A user who already has code picks a repository on the 2.0 new-project page (`/new`, board np-01). On the user's
computer, Atlas (the DevOps agent's product name) reads it, works out what it is built with from the stack catalogue,
lists the tools it needs and whether each is already on the computer, and opens the same plan screen B4 builds, with
"Built with" filled in from what was found. A stack no rule knows is reported as unknown, never guessed. The server only
relays the request and stores the answer. It makes no model call and holds no git, AI or database sign-in.

## 2. What exists today (findings)

### 2.1 Stack detection on the runner (reused, not duplicated)

- `apps/runner/src/toolchain/stacks.ts` `STACKS` is the toolchain catalogue: dotnet-maui, dotnet, android, node,
  playwright, python, docker, go, rust, maven, gradle, ruby, php. Each `StackSpec` has `detect(repo: RepoView)`,
  `tools(detection, platform)` (tool ids from `TOOLS`) and `deps`. It is pure data. `types.ts` says "adding a stack
  means adding one object there".
- `apps/runner/src/toolchain/detect.ts`: `scanRepoFiles` (depth 3, skips `node_modules`, `.git` and similar, at most 6000
  files), `viewOf(root)` (a read-only `RepoView`) and `detectStacks(view)`. None of them writes anything.
- `apps/runner/src/toolchain/ensure.ts`:
  - `detectRuns()` (private) turns detections into the map of needed tools (`need`: tool id → spec, merged params, stack).
  - `probe(spec, params, deps)` (private) runs a tool's checks (`node --version` and similar; the Docker daemon ping;
    the .NET selection) and says ok/version or why not.
  - `planEnvironment()` is already a read-only pass ("without installing anything") built on the two. The runner runs
    it through `Runner.planEnv` → `ensureEnvLocked`, which supplies the tool-box executor (`toolBoxExecutor` +
    `recipeBoxPlan` on Linux), the .NET selection and the Docker daemon ping. The checks therefore run where the agents
    will run, inside the private space.
- The catalogue names runtimes only: "Node.js", "Python". It has no rule for "Next.js" or "Django".
- Two catalogue entries are not stacks in the product sense: `playwright` ("Playwright (E2E)", any repository with a
  Playwright config) and `docker` (any Dockerfile or compose file). A repository with only a Dockerfile would show
  "Built with: Docker", which is not a stack.

### 2.2 Asking the runner and getting an answer back

- Command queue: `enqueueRunnerCommand(pool, ws, type, payload)` → runner `runCommand` → `command.result` →
  `apps/server/src/runner-gateway/handlers.ts` (`cmd?.type === ...` branch) → an `apply…Result`.
- The closest model is `forge.repos`, the repository picker (`apps/server/src/commands/forges.ts`). The server stores a
  request row (`forge_repo_lists`: request id, workstation, user, state pending/done/failed, answer, error) and
  enqueues the command. The web polls `GET …/git/repos/:requestId` every 1.5 s (`useRepoPicker`,
  `apps/web/src/api/queries/forges.ts`). Rows older than a day are deleted. No secret travels either way.
- `repo.commit.probe` (`apps/server/src/delivery/commit-probe.ts`) shows the capability check (`workstation_capabilities`,
  answer `outdated` for an older runner), the offline answer (`ctx.services.runners.get(ws)` absent) and failing
  waiters at once on disconnect.
- New command names are not in `ALWAYS_HELD` (`apps/runner/src/policy/gate.ts`), so the local gate lets them run with no
  approval. That is right for a read-only command.

### 2.3 Getting the repository on the runner

- `apps/runner/src/repo/clone.ts` `RepoCloner` already knows how to reach a remote with the user's own access on that
  computer: `authFor()` (ssh key via `sshGitAuth`, forge adapters, `gh auth git-credential` for https) and `probe()`
  (`git ls-remote`, retried with the credential). Errors are classified as AUTH or NOT_FOUND. Git runs through
  `hardenedGitArgs` / `GIT_HARDEN_ENV`. The credential never leaves the computer.
- The runner reports a **catalogue of its local clones** (name, `localKey` relative to a repository root,
  normalized remote; **no paths**), which the server stores in `workstation_repo_catalog`
  (`apps/server/src/runner-gateway/workstation-repos.ts`). `Runner.findLocal(localKey)` resolves a key on the runner.
  The reference-repositories picker already uses this. It is the safe way to offer "a folder on this computer": the
  server never sends a path.
- URL safety: `parseRemoteUrl` / `remoteUrlError` in `packages/shared/src/safe.ts` refuse a password, an https user
  name (tokens are often sent that way), a leading `-` and exotic transports.

### 2.4 The design set

- np-01 (GW2-02-SCREENS) draws one element for B6, the tile **"I already have code" / "Pick a repository. Atlas reads it,
  works out what it is built with and installs what it needs."** In the prototype the tile is a placeholder toast:
  *"Prototype: pick a repository; Atlas reads it and reports what it is built with"*.
- The plan's "Code lives in" choice draws **"A repository I already have" / "Pick from the ones you shared with
  Guildwise."**
- **No picker, waiting, failed or "not recognised" screen is drawn for B6.** GW2-01-SPEC section 4 is the vocabulary
  table (Computer, Guildwise app, private space, Team, Ada, Desk, Stack…). It has no "not recognised" sentence. The
  closest drawn patterns are np-06/np-07 (step list, "Try again"), np-03 ("I know what I want"), np-09 ("Two things
  first") and w-14 (tool rows marked "Installed"). Section 6 below proposes words built from those. They are raised
  with the owner as a non-blocking question.

### 2.5 Dependencies

- **B4 = GWP-240** ("Ada drafts the project plan"): draft, not designed. It owns `/new`, the plan type and the plan
  screen. B6 cannot build its UI or the plan hand-over before B4 lands.
- **B1 = GWP-243** ("Stack catalogue"): draft. GW2-04 B1 says each starter has "files that identify it in an existing
  repository". That is where "Next.js" and "Django" come from (2.4 above, and section 3.2).
- A1 = GWP-232 (design set into `docs/design/v2/`) is in finalize. The same files are readable in the project vault
  today.
- A9 (git sign-in with no keys and a limit on where the team may work) is not on the board yet. If it lands first, the
  inspection clone must go through its limit (see 4.3).

## 3. Options and decisions

### 3.1 Where the inspection runs and how the repository is read

| Option | Notes | Verdict |
| --- | --- | --- |
| A. Reuse the real clone flow (`repo.clone` into a repository root) | Leaves a clone behind, registers it in the repo scan, may fill submodules, may create the working branch. Not read-only. | No |
| B. Read an existing clone of the same remote if there is one, else clone | Stale or card-branch working trees give a different answer from the URL the user typed. Two code paths. | No |
| **C. URL → shallow temporary clone in the runner's data folder, read, delete. Local clone → read the working tree in place (read-only).** | Exactly what the user picked; nothing left behind; the scan of repository roots never sees the temporary folder. | **Yes** |

The temporary clone is `git clone --depth 1 --single-branch --no-tags -- <url> <paths.root>/inspect/<requestId>`.
It uses `RepoCloner`'s `authFor`/`probe` (extract them into a small exported helper, `repo/remote-access.ts`; do
not copy them) and `GIT_LFS_SKIP_SMUDGE=1`. It does not fill submodules and has a 5-minute timeout. The folder is
removed in `finally`, and once at runner start (sweep `inspect/`). The local case resolves `localKey` with
`findLocal()` and reads through `viewOf()` only.

### 3.2 "Built with": runtime from the toolchain catalogue, framework from the B1 catalogue

The ACs want "Node.js / Next.js" and "Python / Django". The card forbids per-framework guesses outside the
catalogue and a second rule set.

| Option | Verdict |
| --- | --- |
| a. "Built with" shows runtimes only (Node.js, Python) | Fails the AC wording ("names Node.js / Next.js"). |
| b. Add a framework table to `stacks.ts` | A second framework list next to B1's starter catalogue, which already must carry "files that identify it in an existing repository". Two lists drift. |
| **c. Two layers, both catalogue data: runtime stacks and tools from `STACKS`/`TOOLS` (as today), framework name from B1's starter `identify` rules, evaluated by the runner over the same `RepoView`** | **Chosen.** One list per concern. Adding a stack or a starter to the catalogue makes it recognised with no change to B6. |

Rules:

- A starter matches only when its rule matches **and** its runtime stack (B1 starter → runtime stack id, e.g.
  Next.js → `node`, Django → `python`) was detected by `STACKS`. So a framework is never claimed without its runtime.
- Several starters match: take the most specific (most conditions met), ties in catalogue order. Monorepos and
  ambiguous layouts are rare cases: note them on the card thread, with no backlog item.
- What B6 needs from B1 (ask the B1 architect through the manager): the identify rule must be **declarative data**
  that the runner can evaluate without code per starter, for example

  ```ts
  identify: {
    runtime: 'node',                 // a STACKS id
    anyFiles?: string[];             // e.g. ['next.config.js', 'next.config.mjs', 'next.config.ts']
    allFiles?: string[];             // e.g. ['manage.py']
    dependencies?: Array<{ in: 'package.json' | 'requirements' | 'pyproject' | 'Pipfile' | 'Gemfile' | 'composer.json' | 'go.mod'; name: string }>;
  }
  ```

  If B1 lands without such a field, the builder adds it **to B1's catalogue entries** (it is in B1's brief). Do not
  add a table in B6.
- **Stack role.** Add `role?: 'support'` to `StackSpec` (data in `stacks.ts`) and set it on `docker` and `playwright`.
  Support stacks add their tools to the list but never fill "Built with" alone. A repository whose only detections are
  support stacks is **not recognised**. This also covers the planner's point that a repository with only a Playwright
  config must not count as a stack. Existing callers ignore the field.

"Built with" text: `<starter name> · <runtime names>` when a starter matched (for example "Next.js web app · Node.js",
"Django web app · Python"; starter names come from B1), else the runtime names alone ("Node.js", or "Python, Go").
Below it, one line of evidence: "Found in package.json" (the `Detection.evidence` / identify file).

### 3.3 Present / missing per tool

Export a read-only function from `ensure.ts`:

```ts
/** Which tools the detected stacks need and whether each is on this computer (in the private space). Installs nothing. */
export async function checkTools(detections: Detection[], deps: EnsureDeps): Promise<InspectedTool[]>
```

It reuses the `need` computation (extract the per-detection part of `detectRuns` into `toolNeeds(detections, tables,
platform)` and call it from both) and the existing `probe()`. It never calls `pickResolver`, the user installer, the
resolver or a dependency step. Playwright Chromium follows the `chromiumRequestFor` skip/fail rules as
`planEnvironment` does. The runner calls it through the same lock and executor set-up as `planEnv`: generalise
`ensureEnvLocked(p, opts, run)` so `run` can be any `(deps) => Promise<T>`, or add a sibling that shares the set-up.
Do not copy the box set-up. Each tool row: `{ id, name, stack, state: 'present' | 'missing', version?, note? }`, where
`note` is the probe's short reason for a missing tool (for example "found 18.1, need 22 or newer").

### 3.4 How the result reaches the plan (B4)

| Option | Verdict |
| --- | --- |
| B6 builds its own plan object and screen | Forbidden ("do not build a second one"). |
| **The inspection is an input to B4's plan draft. The server locks the sections that come from facts.** | **Chosen.** |

GW2-04 B4 already says Ada drafts "from one sentence (or a picked starting point, or an existing repository)". So:

1. Web: inspection done → call B4's "draft the plan" with `source: { kind: 'repository', inspectionId }` instead of a
   sentence.
2. Server (B4's draft command): loads the inspection (same org, same user, state `done`) and asks Ada on the runner for
   the sections Ada owns (name and key suggestion, team, first cards), passing the inspection facts as context. When
   the answer comes back, the server sets the fact sections itself and ignores anything Ada says about them:
   - **Built with** = `builtWithFromInspection(result)`: kind `detected` with starter/runtimes/evidence, or kind
     `unrecognised` with nothing else.
   - **Code lives in** = the picked repository (`existing`: normalized remote, or "on <computer>" for a local clone).
   - **Tools** = the inspection's tool rows (present/missing). Only the missing ones are "to install".
3. Everything else (Change, Edit, reload survival, Start the project) is B4's. "Start the project" hands over to the
   existing toolchain flow / B5 for installs. B6 installs nothing.

If B4 lands with a different plan shape, map these three sections onto it. The contract is: the fact sections come from
the inspection, never from the model.

## 4. Design

### 4.1 Shared types (`packages/shared/src/projects/repo-inspection.ts`, exported from the index)

```ts
export const RepoInspectSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('git'),
    url: z.string().min(1).max(2000)
      .refine((u) => remoteUrlError(u, false) === null, { message: 'use https://host/path, ssh://host/path or git@host:path, with no user name or password' }),
    forge: ForgeKindSchema.optional(),
  }),
  z.strictObject({ kind: z.literal('local'), localKey: z.string().min(1).max(500) }),
]);

export const RepoInspectPayloadSchema = z.strictObject({ requestId: z.uuid(), source: RepoInspectSourceSchema });

export const INSPECT_FAILURES = ['not_found', 'no_access', 'outside_limit', 'clone_failed', 'empty', 'no_local_clone',
  'timeout', 'offline', 'outdated', 'bad_answer'] as const;

export const InspectedStackSchema = z.strictObject({
  id: z.string().max(60), name: z.string().max(100), evidence: z.string().max(300), role: z.enum(['runtime', 'support']),
});
export const InspectedToolSchema = z.strictObject({
  id: z.string().max(60), name: z.string().max(100), stack: z.string().max(60),
  state: z.enum(['present', 'missing']), version: z.string().max(60).optional(), note: z.string().max(300).optional(),
});
export const RepoInspectResultSchema = z.strictObject({
  ok: z.boolean(),
  failure: z.enum(INSPECT_FAILURES).optional(),
  message: z.string().max(500).optional(),          // plain sentence, git output redacted (redactGitError)
  repoName: z.string().max(200),
  stacks: z.array(InspectedStackSchema).max(30).default([]),
  starter: z.strictObject({ id: z.string().max(60), name: z.string().max(100), evidence: z.string().max(300) }).nullable().default(null),
  recognised: z.boolean(),                          // true iff at least one runtime stack
  tools: z.array(InspectedToolSchema).max(60).default([]),
});
export const RepoInspectionDtoSchema = z.object({
  id: z.uuid(), workstationId: z.uuid(), workstationName: z.string(),
  state: z.enum(['pending', 'done', 'failed']), source: z.enum(['git', 'local']), repoName: z.string(),
  remoteUrl: z.string().nullable(), result: RepoInspectResultSchema.nullable(),
  failure: z.enum(INSPECT_FAILURES).nullable(), message: z.string().nullable(), createdAt: IsoTime,
});
export const REPO_INSPECT_CAPABILITY = 'repo-inspect:1';
```

`strictObject` everywhere means an extra field (a token, a password, an AI key) is **rejected**, not silently dropped.
That is the server-side half of the "no credential accepted" AC. Add `'repo.inspect'` to `RunnerCommandNameSchema` and
`CommandPayloadSchemas`.

### 4.2 Server (`apps/server/src/commands/repo-inspections.ts`, routes in `routes/projects.ts` or a new `routes/repo-inspections.ts`)

- Migration (next free number at build time, after 3047): table `repo_inspections` (`id uuid pk, org_id, user_id,
  workstation_id, source_kind text check in ('git','local'), remote_url_normalized text null, local_key text null,
  repo_name text, state text check in ('pending','done','failed'), failure text null, message text null, result jsonb
  null, created_at, updated_at`), index on `(workstation_id, state)`. It has **no column for a URL as typed**: store
  `normalizeRemoteUrl(url)` only. Delete rows older than 7 days on insert (as `forge_repo_lists` does with a day).
  The plan copies what it needs.
- `POST /api/orgs/:orgId/repo-inspections` body `{ workstationId, source }` (strict). Checks: `canCreateProject`
  (Owner/Admin, as `createProject`); the workstation is the caller's own, active, and `wsServesOrgSql` for the org;
  for `local`, the `localKey` is in that workstation's `workstation_repo_catalog`. Then:
  - capability missing → row `failed/outdated`, no command;
  - `ctx.services.runners.get(ws)` absent → row `failed/offline`, no command;
  - else insert `pending`, `enqueueRunnerCommand(pool, ws, 'repo.inspect', { requestId, source })` with the **raw URL
    after validation** (the runner needs it to clone; it is not stored), then `deliverPending(ws)`.
  - Returns the DTO.
- `GET /api/orgs/:orgId/repo-inspections/:id` returns the DTO (same org and user only). A row `pending` for more than 6
  minutes becomes `failed/timeout` here.
- `GET /api/orgs/:orgId/workstation-repos`: `workstationRepoCandidates(pool, user.id, orgId)` for the "On this computer"
  list. It reuses the existing function, which today is only reachable inside a project query (`queries/misc.ts`).
- `handlers.ts`: `cmd?.type === 'repo.inspect'` → `completeCommand(...)` then `applyRepoInspectResult(ctx, cmd.payload,
  msg.ok, msg.result, msg.error)`. Parse with `RepoInspectResultSchema`. A parse failure or `ok:false` command →
  `failed` (`bad_answer` or the result's failure). Blank the command payload afterwards (`UPDATE runner_commands SET
  payload='{}'`, as `delivery.send` does) so the URL does not stay in the queue table.
- On runner disconnect (where the gateway already calls `CommitProbeHub.onDisconnect`): pending inspections of that
  workstation → `failed/offline`, and their queued command is cancelled.
- No model call anywhere in this path. B4's draft command does the Ada hand-over (3.4), and that runs on the runner.

### 4.3 Runner

- `apps/runner/src/toolchain/inspect.ts` (new):

  ```ts
  export async function inspectRepository(dir: string, deps: InspectDeps): Promise<Omit<RepoInspectResult, 'repoName'>>
  //  view = viewOf(dir, platform); detections = detectStacks(view)
  //  stacks = detections.map(d => ({ ...d, role: STACKS.find(s => s.id === d.id)?.role ?? 'runtime' }))
  //  recognised = stacks.some(s => s.role === 'runtime')
  //  starter = recognised ? matchStarter(view, detections, STARTER_CATALOGUE /* B1 */) : null
  //  tools = await checkTools(detections, ensureDeps)          // read-only (3.3)
  ```

  `matchStarter` lives next to it and evaluates B1's declarative `identify` rules over the same `RepoView` (reads
  `package.json` dependencies/devDependencies, `requirements*.txt`, `pyproject.toml`, `Pipfile`, `Gemfile`,
  `composer.json`, `go.mod`; case-insensitive package names).
- `Runner.runCommand` branch `repo.inspect`: parse the payload, then:
  - `git` → `remoteAccess.probe(url, forge)`. Not reachable: AUTH-like → `no_access`, else `not_found`. If A9's
    "where the team may work" limit exists, check it first → `outside_limit`. Then the shallow clone (3.1) into
    `paths.root/inspect/<requestId>`. Clone exit ≠ 0 → `clone_failed` with a redacted message; a repository with no
    commit → `empty`.
  - `local` → `findLocal(localKey)`; unknown → `no_local_clone`.
  - then `inspectRepository(dir, …)` inside the shared ensure lock/executor (3.3), `rmSync(tmp, { recursive, force })`
    in `finally`, and `done(true, result)`. A failure is an answer (`ok:true, result.ok:false`), as `repo.clone` does.
  - At most two inspections at once, and one per `requestId`.
- Advertise `REPO_INSPECT_CAPABILITY` where the runner reports its capabilities (beside
  `DEPLOY_COMMIT_PROBE_CAPABILITY`).
- `gate.ts`: nothing to add (not in `ALWAYS_HELD` → runs). Add one gate test asserting `repo.inspect` runs under
  Balanced and Strict, so a later edit cannot hold it silently.
- Read-only guarantees: no `userInstaller`, no `pickResolver`, no `DepStep`, no write in the repository; the only write
  is the temporary clone under the runner's own data folder, which is deleted.

### 4.4 Web (after B4)

- **np-01 tile** "I already have code" (B4 draws the page; B6 wires the tile) → the picker view on `/new`
  (`?from=code` or a step state in B4's page; follow B4's routing).
- **Picker (empty state)**: three ways, in this order. (1) "A repository I already have": the forge picker
  (`useRepoPicker`, the computer's GitHub sign-in). (2) Clones "On <computer>": `GET …/workstation-repos`. (3) Paste a
  git URL (validated in the client with `remoteUrlError`; the server validates again). With more than one computer,
  the computer choice reuses `components/environments/ChooseComputerDialog.tsx`. If setup steps 1–2 are not done,
  B4/A3's np-09 "Two things first" shows instead (unchanged).
- **Waiting**: the inspection DTO is polled every 1.5 s (as `useRepoPicker`). It shows the repository name, the
  computer and the step lines (section 6).
- **Done** → B4 draft with `source.kind = 'repository'` → B4's plan screen. Built with shows the detected line and
  evidence, or the unrecognised message with B4's "I know what I want" route (np-03). Tools show each row with
  "Installed" (w-14 word) or as to install.
- **Failed**: the message for the failure (section 6) with **Try again** (re-POST the same source) and **Back** (to
  the picker).
- `apps/web/src/components/environments/` stays untouched. Reuse its wording only.

### 4.5 Docs

- Help article `apps/web/src/help/articles/bring-in-existing-code.md` (and a line in `page-help-content.ts` for
  `/new`). It covers what is read (file names and the manifest files listed in 4.3, to depth 3; no code leaves the
  computer), that it runs on the user's computer with the user's own git access, that nothing is installed or changed
  until "Start the project", and what "not recognised" means and what to do.
- `docs/USER-GUIDE.md`: a short subsection next to the new-project section. `docs/RUNNER.md` "Toolchain and
  environment": the `repo.inspect` command, the temporary clone, and `role: 'support'`.
- What's new: `apps/web/src/whats-new/entries/<build date>-bring-in-existing-code.md`, `audience: admin`,
  `help: /help/bring-in-existing-code`.

## 5. Acceptance criteria → design

| AC | Where |
| --- | --- |
| Pick an existing repository and reach the plan with no sentence | 4.4 tile → picker → inspection → B4 draft with `source.kind='repository'` (3.4) |
| Next.js repo → "Node.js / Next.js", tools present/missing | `node` from `STACKS` + B1 Next.js identify rule (3.2); `checkTools` (3.3) |
| Django repo → "Python / Django", tools present/missing | `python` from `STACKS` + B1 Django identify rule (3.2); `checkTools` |
| Unknown repo → plain "not recognised", Built with empty, no guess | `recognised=false` when no runtime stack (support-only counts as unknown); `builtWith.kind='unrecognised'`, server ignores model output for Built with (3.4) |
| Catalogue rules only; adding a stack makes it recognised | `detectStacks(STACKS)` + B1 identify data; no rule in B6 code (3.2) |
| Same plan component and layout as B4 | 3.4: B4's plan and screen; only the section contents differ |
| Runs on the runner; no model call; no credential sent or stored | 4.2 (strict schemas reject extra fields; URL with user/password refused; only the normalized URL stored; payload blanked after the answer; no model in this path), 4.3 (clone with the computer's own access) |
| Empty, waiting, failed states with retry/back | 4.4 + words in section 6 (pending owner confirmation) |
| Old way unchanged | No change to `repo.clone`, `env.ensure` behaviour, SSH, installer or hiring. Only helper extractions, guarded by the existing ensure-plan/toolchain tests |
| Docs and what's new | 4.5 |

## 6. Screen words (proposed; not drawn)

Built from the drawn vocabulary (Computer, Atlas, private space, "Installed", "Try again", "I know what I want"). The
owner was asked to confirm them (non-blocking). The builder keeps them in one constants file so a change is one edit.

- Picker heading: **"Which repository?"** Sub: **"Atlas reads it on {computer}. Nothing is changed and nothing is
  installed until you start the project."** Sections: **"A repository I already have"** (drawn), **"On {computer}"**,
  **"Paste its address"**.
- Picker with nothing to list: **"No repositories to show yet. Paste the address of one, or connect your code first."**
- Waiting: **"Atlas is reading {repo}"**. Lines: **"Get the code"** (git only), **"Work out what it is built with"**,
  **"Check which tools are on {computer}"**.
- Not recognised (in Built with): **"Atlas did not recognise what this is built with. Nothing is guessed: choose it
  yourself, or start and let the team find out."** Action: **"I know what I want"** (drawn, np-03).
- Tools: present → **"Installed"** (w-14); missing → listed under **"Tools to install on {computer}"** (np-02 heading).
- Failed heading: **"Atlas could not read {repo}"**. Reasons:
  - not_found: "The repository does not exist, or {computer} cannot see it. Check the address."
  - no_access: "{computer} has no access to this repository. Connect your code, or ask its owner for access."
  - outside_limit (only with A9): "This repository is outside where the team may work. Change that in Settings, Code hosting."
  - clone_failed / timeout: "Getting the code stopped before it finished. Nothing was changed."
  - empty: "The repository is empty, so there is nothing to read yet."
  - no_local_clone: "That folder is no longer on {computer}."
  - offline: "{computer} is offline. Atlas reads the repository there, so it has to be on."
  - outdated: "The Guildwise app on {computer} is too old for this. It updates itself; try again in a few minutes."
  - Actions: **"Try again"** (drawn, np-07) and **"Back"**.

## 7. Risks

- **B4 shape unknown.** 3.4 states the contract. The UI and draft integration wait for GWP-240. The runner, shared and
  server parts (4.1–4.3) can be built first.
- **B1 identify rules missing or not declarative.** If so, the builder adds them to B1's entries (3.2). Without them
  "Built with" shows only Node.js/Python and the AC wording fails.
- **Refactor of `ensure.ts`** (`toolNeeds` extraction, `ensureEnvLocked` generalised): behaviour must not change.
  `apps/runner/test/ensure-plan.test.ts`, `toolchain-ensure.test.ts`, `toolchain-detect.test.ts` and the devops-install
  tests must stay green unchanged.
- **Large repositories:** shallow clone, 5-minute timeout and the 6000-file / depth-3 scan cap bound the cost. Note it
  on the card thread; no backlog item.
- **Monorepos and several stacks:** all runtime stacks are listed and one starter is picked by specificity. Rare cases
  go on the thread.
- **Probe runs commands** (`node --version` …) inside the tool box: the same commands `planEnv` runs today, so the
  exposure is unchanged.
- **The URL in the command queue:** validated (no credentials) and blanked from `runner_commands` after the answer.

## 8. Tests

- Runner (`apps/runner/test/repo-inspect.test.ts`, extend `toolchain-detect.test.ts`): fixtures (1) Next.js:
  `package.json` with `next`, `react`, `pnpm-lock.yaml`, `next.config.mjs`; (2) Django: `manage.py`,
  `requirements.txt` with `Django==5.1`; (3) unknown: `build.zork` and `README.md`; (4) Dockerfile only and
  Playwright config only → not recognised. Stub `exec` so node is present and pnpm missing (and Python present / venv
  missing). Assert stacks, starter, `recognised`, tool rows and notes. Assert no installer/resolver call (stub throws),
  and that the fixture tree (sha of every file plus the file list) is unchanged afterwards. Temp clone: stub git; the
  folder is gone after success **and** after a failure. `local` with an unknown key → `no_local_clone`. Gate:
  `repo.inspect` → run.
- Server (`apps/server/test/repo-inspections.test.ts`): POST with an extra `token` field → 400; a URL with user or
  password → 400; offline → `failed/offline` with no command queued; outdated capability → `outdated`; happy path
  enqueues `repo.inspect` and `applyRepoInspectResult` stores the result; a result with an extra field → `bad_answer`;
  the stored row and the blanked command payload contain no URL userinfo. No model client is touched (spy on the
  model/provider entry point, or assert none is constructed in the path). Pending > 6 min → `timeout`. Disconnect →
  `offline`.
- Web: B4's plan screen renders Built with from a Next.js, a Django and an unknown result; picker empty state;
  waiting; each failed reason with Try again/Back. Words from the constants file.
- E2E (tester; new spec): three local sample repositories in the test runner's repository root (no network), an
  unreachable URL (`https://127.0.0.1:9/none.git`), the runner stopped → offline. Regression: terminal installer,
  SSH key, hire one agent, environments page, B4 sentence plan.

## 9. Build order

1. Shared types and the capability (4.1); `role: 'support'` in `stacks.ts`.
2. Runner: `remote-access` helper extraction, `toolNeeds`/`checkTools`, `inspect.ts`, `matchStarter`, the command,
   the capability, the startup sweep (4.3). Can start before B4.
3. Server: migration, endpoints, result handler, disconnect hook (4.2). Can start before B4.
4. After GWP-240 (B4) and GWP-243 (B1) merge: B4 draft integration (3.4) and the web (4.4).
5. Docs (4.5).
