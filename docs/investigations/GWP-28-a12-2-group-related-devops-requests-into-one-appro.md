# A12.2 Group related DevOps requests into one approval

> **Revised 2026-12-02 after A12.1 (trust profile) landed** (merge 56fe37fe). The design was written against the
> A12.1 design. It has been checked against the landed code (see "Review against the landed trust profile" at the end).
> Two assumptions did not hold, and only the Standard glue changed (§4a "profile" bullet, §4b split, §10, tests):
>
> - There is no `withDeps` run decision. The owner decided on 2026-12-02 that **dependency installs are not part of
>   Standard** (`STANDARD_ALLOWS.dependencyInstalls = false`). Under both profiles a `deps.install` is always an
>   approved action in the group.
> - Under Standard, `gateEnvEnsure` holds the **whole** `env.ensure` when any path is outside the code folder. The
>   tools-only part does not run first in that case, so this card adds the split (§4b).
>
> Grouping, hash, decisions, audit and display are unchanged.

## Question

When a local yes is still needed (Strict, or an action beyond Standard), how does the runner turn the separate holds of
one DevOps job or environment setup into **one** approval? The approval must list every action with its exact details,
bind to exactly that set (a hash over all of it, no wildcards), run nothing else, and be shown as one item on the
approvals page and on the Desk. Every action must still be recorded on its own, with a link to the group.

## Findings (code on `development` 29ba6663, A12.1 trust profile included)

### Where holds come from

| Source | Code | Held record | Today's text |
| --- | --- | --- | --- |
| `env.ensure` ("Check again", `repo_cloned`, access change) | `gate.ts gateEnvEnsure` / `envEnsureHold` / `heldEnvEnsure`, `runner.ts runCommandGated` / `ensureToolsOnly` | `replay.type = 'command'`, one item **per commandId** | "prepare the environment of project `<uuid>` with installs", detail `installs: yes` / `paths: ...` (plus "beyond Standard" lines under Standard, `withBeyond`) |
| DevOps request run outside the box | `gate.ts gateDevopsShift`, `runner.ts holdDevopsShift` | `replay.type = 'shift.start'`, one item per `devops:<requestId>` (`HoldInput.requestKey`) | "DevOps task for `<agent>`: `<card title>`" |
| Test services internet | `runner.ts` (RECIPE_EGRESS_KIND) | `replay.type = 'test.recipe'` | "internet for the test services of `<key>`" |
| Deploy, recipe write, release, secrets, vault, provider | `gateDeploy`, `ALWAYS_HELD`, ... | `replay.type = 'command'` | per command |
| Local steps (not held items): `devops.grant`, `toolchain.approve`, `devops.ceiling`, `setup`, ... | `Approvals.needStep` | memory only, sent as `steps` | a copy-paste command |

`repo.clone` is never held: it is not in `ALWAYS_HELD`, so `gateCommandBase` returns `run` in both profiles. Dependency
installs run only inside `env.ensure` (`toolchain/ensure.ts installDependencies`).

### The trust profile as it landed (A12.1)

- `policy/trust-profile.ts` has `profileOf`, `profileAllows` and `toolDownloadsAllowed` (the tick or Standard, with
  setup done). `STANDARD_ALLOWS` contains `toolInstall`, `codeFolderWrites` and `dockerViaGatekeeper`. It does **not**
  contain `dependencyInstalls` (owner decision 2026-12-02).
- `GateDecision` run is `{ action: 'run'; toolsOnly?: boolean }`, with no `withDeps`. Hold has `beyond?: string[]`,
  which `withBeyond` folds into the summary and detail under Standard only. Under Strict it strips `beyond` and returns
  the 1.10.x hold unchanged.
- `gateEnvEnsure(policy, payload, { codeRoots, folderOk })`:
  - nothing widening → `run`;
  - the tick, no paths, setup done → `run toolsOnly`;
  - Standard, setup done:
    - a path inside the code folder but over the ceiling → `refuse`;
    - **any path outside the code folder → the whole command is held** (`envEnsureHold(..., outside)`), with nothing
      run first;
    - otherwise → `run toolsOnly`;
  - everything else → `envEnsureHold` (1.10.x text and `commandHash`).
- `heldEnvEnsure(policy, payload, left: string[])` is the re-hold after a tools-only run. Each left item is labelled
  "a dependency install or a tool without a checksum: not part of the Standard profile".
- `ensureEnvironment` never reads `access.allowedPaths`. A tools-only run is the same with or without the paths.

### Why one setup turns into many holds

1. **Every "Check again" is a new item.** `env.ensure` is queued with a fresh `requestId` and a new `commandId` each time
   (`apps/server/src/commands/workstation-setup.ts environmentRequestEvents`). `Approvals.hold` only de-duplicates by
   `commandId` or `requestKey`, so three re-checks of one project give three held items with the same text.
2. **The tools-only run splits a setup in two.** `ensureToolsOnly` (tick or Standard) runs the checksum-verified
   downloads, then holds the same command again for whatever was deferred (dependency installs always, under both
   profiles).
3. **The DevOps run that clones or installs outside the box** is its own `devops.task` item.
4. **Test services internet** for the same project is its own item.

### Why the current text is not enough to approve exactly

The `env.ensure` detail says `installs: yes`. Approving it replays the whole command, and `ensureEnvironment` then
detects and installs **whatever the repositories ask for at run time**. A repository pulled between the yes and the run
can bring another Node version, and that is installed too. That is a wildcard. Requirement 2 (exact versions, checksums,
repositories) and AC 2 ("changed after display → held again") both need the actions to be known before the hold and
checked again at run time.

The data is available:

- `ensureEnvironment` step 1 (`detectStacks`) is read-only.
- `probe()` says what is already installed.
- For a checksum-verified tool, the resolver (`UserInstallResolver`, `toolchain/user-install.ts`) returns a
  `UserInstallPlan` with `archives[].url`, `checksum {algo, hex}` and `version` **before** anything is downloaded.
- Each dependency step (`stack.deps(d, platform)`) is a fixed command in a known folder.

### Existing pieces to reuse

- `HeldRecord` is sealed per file (`HeldStore.put` → `sealIfKeyed`); a hand edit quarantines it.
- `heldVersion` + `HeldStore.decide(..., expectedVersion)` is already a compare-and-set on "what was shown". The page
  (`window/api.ts held.approve`) and the CLI (`policy/cli.ts approve`) both use it.
- `canonicalJson` / `sha256Hex` (`deploy-pin.ts`).
- `window/audit.ts audit()` writes the local audit log (`window/audit.log`, mode 600). Today only the page writes it; the
  CLI `approve` does not.
- The server shows held items in two places:
  - as Desk notices `local_step:<ws>:held:<id>` (`runner-gateway/handlers.ts syncLocalSteps` →
    `commands/workstation-notices.ts syncLocalStepNotices`);
  - on `apps/web/src/pages/WorkstationApprovals.tsx` (`commands/passkeys.ts workstationApprovals`).

**Correction to the card:** `apps/web/src/components/ApprovalDeskItem.tsx` is the Desk item of a **card approval step**
(approve or send back a card's diff/design). It never shows runner holds. The Desk item for a runner hold is the
`workstationLocalStep` notice rendered in `apps/web/src/pages/Desk.tsx`, plus the workstation approvals page. This
design changes those and leaves `ApprovalDeskItem.tsx` alone.

## Options

### Where the group lives

- **A. A sealed `group` field on each member `HeldRecord`; the group itself is computed (recommended).**
  - No new file and no second source of truth; each member stays sealed.
  - The group's hash is computed from the members, so a member that changes or leaves changes the hash automatically.
  - Locking reuses `withLock` per member.
- **B. A group file under `held/groups/<gid>.json`** holding the member list and hash.
  - Two files to keep consistent: a crash between writes, or one quarantined but not the other.
  - A second seal.
  - It gives nothing that A lacks.
- **C. One merged held record per group** (replay = list of replays). Too invasive: it breaks everything that works
  per item:
  - `requestKey` updates, `withdraw`, `commandId` matching and `refuseHeld` per command;
  - the R2 memory of approved DevOps jobs;
  - the p8 write folders.

### How actions become exact

- **1. A planning pass for `env.ensure` before the hold, and a run-time check against the approved actions
  (recommended).**
  - The hold lists exact tool versions, download URLs, checksums and dependency commands.
  - After a yes, the run installs only actions whose hash was approved. Anything else is deferred and held again.
- **2. Show the plan but replay the whole command as today.** That is still a wildcard, so it fails AC 2.

### How related holds find each other

- **Time window** (hold for N seconds, then group what arrived). Holds of one setup are often sequential (a clone result
  queues `env.ensure`), so a window misses them. It also delays every hold.
- **A deterministic key per held item, joining any open group with that key (recommended).** It does not depend on
  timing and is easy to test.

## Recommendation

**A + 1 + deterministic keys.**

- Every held item may carry exact `actions`.
- `env.ensure` is planned before it is held and checked against its approved actions when it runs.
- Held items with the same group key form one group while they wait.
- A group is decided with one compare-and-set over a hash of all its members and actions.
- The runner publishes a group of two or more as **one** `HeldItem`, so the server, the Desk notice and the
  copy-paste command (`approve <groupId>`) treat it as a single item with almost no server change.

## Design

### 1. Data model (`apps/runner/src/policy/held.ts`)

```ts
/** A12.2: one exact action a held item will run (what a yes approves; a changed field is a different action). */
export const HeldActionSchema = z.object({
  kind: z.enum(['tool.install', 'deps.install', 'path.write', 'devops.run', 'internet', 'item']),
  /** One plain line: "install Node.js 22.23.5 (checksum-verified download)". Never a secret. */
  label: z.string().max(300),
  /** The exact details shown and hashed: url, version, sha256, repo, dir, command, lockfile, path, ... */
  fields: z.record(z.string().max(40), z.string().max(2000)),
  /** sha256(canonicalJson({ kind, fields })). */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type HeldAction = z.infer<typeof HeldActionSchema>;

export const actionHash = (kind: HeldAction['kind'], fields: Record<string, string>): string =>
  sha256Hex(canonicalJson({ kind, fields }));

// HeldRecordSchema gains (all optional, additive: existing records and their versions are unchanged)
actions: z.array(HeldActionSchema).max(50).optional(),
/** Lines for "runs without your yes" (already done, inside the trust profile, clones by the runner). */
ranWithout: z.array(z.string().max(300)).max(20).optional(),
/** The group this item waits in (`key` decides who joins; `id` is what people approve). */
group: z.object({ id: GroupId, key: z.string().max(200) }).optional(),
/** Set at a group decision: the group hash the owner saw. */
groupHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
```

- `GroupId = /^g[0-9a-f]{9}$/` (`'g' + randomBytes(5).toString('hex').slice(0, 9)`).
  - It is in the held-id alphabet (`[a-z0-9]{6,32}`), so the CLI grammar, `localCommand` and the server's
    `heldDenyCommand` accept it.
  - Item ids are hex only, so a `g…` id can never collide with an item id.
- `heldVersion`: add `actions` (and `ranWithout`) to the hashed object **only when present**, the same pattern as
  `replay.writes`, so every existing record keeps its version:
  ```ts
  ...(r.actions?.length ? { actions: r.actions.map((a) => a.hash) } : {}),
  ```
  Do this in both branches (shift.start and the generic one). `group` is **not** in the version: moving an item to a new
  group does not change what it runs.
- `HeldStore` gains:
  ```ts
  /** Members of one group, oldest first (state held only). */
  group(id: string): HeldRecord[];
  /** Compare-and-set over the group the owner saw. Locks members in id order. */
  decideGroup(id: string, state: 'approved' | 'denied', by: 'local' | 'passkey',
              shown: { hash: string; members: Array<{ id: string; version: string }> }): HeldRecord[];
  ```

### 2. Group hash and view (new `apps/runner/src/policy/held-groups.ts`)

```ts
export function groupHash(pairing: string, id: string, members: HeldRecord[]): string {
  const sorted = [...members].sort((a, b) => a.id.localeCompare(b.id));
  return sha256Hex(canonicalJson({
    v: 1, pairing, group: id,
    members: sorted.map((m) => ({
      id: m.id, kind: m.kind, version: m.version ?? heldVersion(m),
      actions: (m.actions ?? []).map((a) => a.hash),
    })),
  }));
}

export interface HeldGroupView {
  id: string; key: string; hash: string;
  summary: string;            // one line, see §5
  members: HeldRecord[];      // oldest first
  actions: HeldAction[];      // all members' actions, in member order (an item without actions counts as one 'item' action)
  ranWithout: string[];       // union, de-duplicated
  createdAt: string; expiresAt: string; // oldest createdAt, earliest expiresAt
}

/** Groups of two or more held items; single items stay plain items (unchanged UI). */
export function groupsOf(records: HeldRecord[], pairing: string): { groups: HeldGroupView[]; single: HeldRecord[] };
```

The version covers kind, summary, detail, replay and actions, so **any** change to a member changes the hash: a newer
shift of the same request, a re-planned `env.ensure`, an annotation. So does a member being added, removed, expired or
withdrawn.

### 3. Who joins a group (`groupKeyOf`, in `held-groups.ts`)

The key comes only from the item itself, computed by the runner. The server never names a group.

| Held item | Key |
| --- | --- |
| `command` `env.ensure` | `env:<payload.projectId>` |
| `test.recipe` (test services internet) | `env:<body.projectId>` |
| `shift.start` DevOps request (`devops.requestId`) | `devops:<requestId>`. It **joins** an open `env:<projectId>` group when `devops.card.remoteUrlNormalized` is one of the `repos[].remoteUrlNormalized` of that group's `env.ensure` member. |
| `chat.start`, `deploy.*`, `recipe.write`, `release.*`, `env.secret`, `vault.*`, `provider.*` | none: never grouped (each is a separate decision with its own options, such as a deploy pin) |

Rules in `Approvals.hold` (after the existing `commandId` / `requestKey` / `vault.configure` handling):

- Compute the key. If an **open** group (at least one member still `held`) has that key, or the join rule above
  matches, set `group = { id, key }` from it. Otherwise make a new `group.id`. A group with one member is shown as a
  plain item.
- **A newer `env.ensure` for the same project replaces the older held one** (the `vault.configure` pattern).
  `env.ensure` means "prepare project P now", so the older one is out of date.
  - The older item is removed, and its command is answered `{ ok: false, error: 'replaced by a newer check of the same
    project' }` through `deps.refuse`.
  - The log says `held env.ensure <old> replaced by <new> (same project)`.
  - This alone removes the pile-up where every "Check again" is held again.
- When two open groups would merge through the join rule, the item joins the oldest. Groups are never merged after the
  fact, so a group the owner is looking at only changes through its own members.
- A member decided on its own (`approve <itemId>`, for example to use "Yes, and always for these folders") leaves the
  group. The group hash changes, and so does what the owner sees. Nothing is widened, because that member was itself
  shown.

### 4. Exact actions for `env.ensure` (planning and run-time check)

#### 4a. `apps/runner/src/toolchain/ensure.ts`

```ts
export interface EnvPlan {
  actions: HeldAction[];      // what would be installed/run
  ranWithout: string[];       // "GuildwiseHQ cloned at ~/code/guildwise-hq", "Docker 29.10.0: ready", ...
  problems: string[];         // system dependencies, missing clones, empty repositories: not approvable, shown
  repoNames: string[];
}
export async function planEnvironment(p: EnvEnsurePayload, deps: EnsureDeps): Promise<EnvPlan>;
```

- Reuse step 1 unchanged: factor the detection loop into `detectRuns(p, deps, tables)`, shared by both functions.
- Per needed tool:
  - `probe()` ok → `ranWithout` line `"<tool> <version>: ready"`.
  - Resolver path → call the resolver with the same `ResolveContext` the installer uses (`fetchText` = the installer's
    HTTPS fetch; nothing is downloaded beyond metadata and checksum files).
    - Action `tool.install`, fields:
      - `tool: spec.id`, `name`, `version`;
      - `url: archives.map(a => a.url).join(' ')`;
      - ``checksum: archives.map(a => `${a.checksum.algo}:${a.checksum.hex}`).join(' ')``;
      - `steps: plan.steps?.map(cmdLine).join(' && ') ?? ''`.
    - Label: `install <name> <version> (checksum-verified download)`.
  - Recipe-steps path (no resolver, `recipes.any`) → `tool.install`.
    - Fields: `{ tool, name, version: requested params, commands: steps.map(cmdLine).join(' && ') }`.
    - Label: `install <name> with: <commands> (no checksum)`.
  - System dependency → `problems` (the owner installs it; nothing to approve).
- Per dependency step of each run → `deps.install`.
  - Fields: `{ repo: remote, dir: relative project path, command: depCommand(step, dir) + args, lockfile: '<name>
    sha256:<hex>' | 'none', scripts: 'allowed' | 'script-free' }`.
  - The lockfile hash is the sha256 of the lockfile the step uses (`pnpm-lock.yaml`, `package-lock.json`, ...), read
    with `readPlainSmallFile`.
  - Label: `install dependencies of <repo name> (<command>)`.
- Each `payload.access.allowedPaths` entry that is held → `path.write` `{ path }`, label `write to <path>`. Under
  Standard, GWP-27's `beyond` line is used as the label (§10).
- Repositories:
  - found clone → `ranWithout` `"<name> cloned at <shortPath>"`;
  - missing or empty → `problems`.

**Run-time check:** `EnsureDeps.approvedActions?: ReadonlySet<string>`. When set:

- `ensureTool`, right before `installer.install(...)`: resolve and build the same `tool.install` fields. If `actionHash`
  is not in the set → `{ status: 'needs_access', detail: CHANGED_SINCE_APPROVAL }`. Do the same on the recipe-steps path
  before running the steps.
- The installer must install exactly the resolved plan it hashed. Pass the resolved `UserInstallPlan` into `install`
  (`installer.installPlan(spec.id, plan, log)`, or a `planOverride` argument) rather than resolving twice. Otherwise a
  moving "latest" could differ between check and download.
- `installDependencies`: per step, build the `deps.install` fields. If they are not in the set → deferred with
  `CHANGED_SINCE_APPROVAL`.
- **Revised:** the only actions that run without being in the set are the checksum-verified tool downloads that
  `toolDownloadsAllowed(policy)` already allows (the `toolInstall` tick, or Standard; setup done). These are the same
  ones `toolsOnly` runs today. Dependency installs are **never** profile-allowed: `STANDARD_ALLOWS.dependencyInstalls`
  is false, so they always need their hash in the set. There is no `withDeps`. Pass the allowance in as
  `EnsureDeps.toolDownloadsOk?: boolean` (from `toolDownloadsAllowed`). The set only adds what was approved.
- `EnsureReport.deferred` becomes `deferred?: HeldAction[]` (the label replaces today's string). `ensureToolsOnly`, the
  new re-hold and `heldEnvEnsure` use `.label` for text. `heldEnvEnsure(policy, payload, left: string[])` keeps its
  string signature: pass `deferred.map((a) => a.label)`.

```ts
export const CHANGED_SINCE_APPROVAL =
  'changed since it was approved (another version, repository or lockfile): it waits for a new yes';
```

#### 4b. Runner flow (`apps/runner/src/runner.ts`)

- `runCommandGated`, `env.ensure` with a hold decision (Strict, or Standard beyond): instead of holding at once, go
  through a new `holdEnvPlanned(commandId, payload, decision)`.
  - Like `describeDeploy`, it is guarded by the existing `describing` set.
  - It runs `planEnvironment` under `withEnsureLock`, inside the tool box executor as `ensureEnvLocked` builds it.
    Factor that executor set-up into a helper both use.
  - It then calls `holdOrAnswer` with `decision.detail = describeEnvPlan(plan, decision)` and `decision.summary` from
    §5. `actions` / `ranWithout` are passed through `HoldInput` (new optional fields copied into the record).
  - `commandHash` is unchanged (`commandHashOf` over the payload).
  - If planning throws, hold with today's text plus `WARNING: the plan could not be made (<reason>); nothing is
    installed without a new yes`, and **no actions**. The approved run may then install nothing beyond the profile
    (`approvedActions = ∅`).
- **Revised (the split for Standard with outside paths).** The landed gate holds the whole `env.ensure` under Standard
  when a path is outside the code folder. In that case (`d.action === 'hold'`, `command === 'env.ensure'`,
  `profileOf(policy) === 'standard'`, `!setupPending(policy)`), `runCommandGated` sends the command through
  `ensureToolsOnly` first, exactly as for `run toolsOnly`. This is safe because `ensureEnvironment` never reads
  `access.allowedPaths`, so the tools-only part is the same with or without the outside paths.
  - After the tools-only run, `ensureToolsOnly` (via `holdEnvPlanned`) holds the rest when **either** `report.deferred`
    is non-empty **or** the gate named outside paths (`d.beyond` before `withBeyond` folded it; read it with
    `gateEnvEnsure` directly or keep the outside list from a small exported `outsidePaths(policy, p, ctx)` helper).
  - The held actions are the deferred ones plus one `path.write` per outside path. Under Standard nothing is held for
    paths inside the code folder, so the group never shows less than GWP-27 asks for.
  - Under Strict nothing changes: with the tick and paths, 1.10.x holds the whole command without a tools-only run, and
    it stays that way.
- `ensureToolsOnly` (tick or Standard part): its re-hold goes through `holdEnvPlanned` and carries the deferred actions
  (and outside `path.write` actions) as `actions`. The downloads that already ran go into `ranWithout` as `"<label>
  (inside the Standard profile)"` / `"(allowed by the download tick)"`. It groups like any other `env.ensure`.
- `runApproved`, `command` `env.ensure`, when `r.actions` is set:
  - run `ensureEnv(payload, { approvedActions: new Set(r.actions.map((a) => a.hash)), toolDownloadsOk })` instead of
    the bare `runCommand`;
  - answer `command.result` as `runCommand` does;
  - if `report.deferred?.length`, hold a new `env.ensure` (same payload, a new item, actions = deferred) and log
    `env.ensure <project>: <n> step(s) changed since your yes; they wait for a new one`.
- `runApproved` for `shift.start`, `test.recipe` and others: unchanged. A member's approval behaves exactly like a
  single approval of that item.

### 5. Text: summary and detail (`held-groups.ts`, `gate.ts describeEnvPlan`)

Group summary (≤ 300 characters, `plainText`):

```
Set up <repo names | project>: <verbs>[; runs without your yes: <n> step(s)]
```

The verbs come from the actions in member order, merged per kind:

| Kind | Verb |
| --- | --- |
| `devops.run` | `run DevOps outside the box for <card>` |
| `tool.install` | `install Node.js 22.23.5 and pnpm 12.8.1` (names and versions joined) |
| `deps.install` | `install dependencies (2 repositories)` |
| `path.write` | `write to <n> folders` |
| `internet` | `internet for the test services` |

Example:

> Set up GuildwiseHQ, Guildwise-Cloud: run DevOps outside the box for "Clone the repos", install Node.js 22.23.5 and
> pnpm 12.8.1, install dependencies (2 repositories); runs without your yes: 2 repositories cloned

A single `env.ensure` uses the same sentence as its own summary. That replaces "prepare the environment of project
`<uuid>` with installs", which names nothing. The repository names come from `payload.repos[].name`. Under Standard,
`withBeyond`'s "(beyond Standard: …)" suffix is not kept in the planned summary. The beyond lines are carried on the
action labels and in the detail instead (§10).

Group detail (page, CLI and Desk):

```
<summary>

Waiting for your yes (exactly these; anything else or changed asks again):
  1. install Node.js 22.23.5 (checksum-verified download)
       url       https://nodejs.org/dist/v22.23.5/node-v22.23.5-linux-x64.tar.xz
       checksum  sha256:…
  2. install dependencies of GuildwiseHQ (pnpm install --frozen-lockfile)
       repo      github.com/…/guildwisehq   lockfile pnpm-lock.yaml sha256:…   scripts script-free
  3. DevOps run outside the safety box: <devops.task detail as today>
Runs without your yes:
  - GuildwiseHQ cloned at ~/…   - Docker 29.10.0: ready
Not something a yes can fix:
  - <problems>
group <gid>   hash <groupHash>
```

A non-`env.ensure` member without actions is one action of kind `item`. Its label is the member summary, its fields are
`{ id, kind, version }`, and its full detail is printed under it as today.

### 6. Decisions

#### `HeldStore.decideGroup` (`held.ts`)

```ts
decideGroup(id, state, by, shown) {
  const ids = [...new Set(shown.members.map((m) => m.id))].sort();
  return withLocks(this, ids, () => {                    // nested withLock in sorted order: no deadlock
    const cur = ids.map((i) => this.get(i));
    if (cur.some((r) => !r || r.state !== 'held' || r.group?.id !== id)) throw new HeldVersionMismatch(id);
    if (state === 'approved') {
      if (cur.some((r, k) => (r!.version ?? heldVersion(r!)) !== shown.members.find((m) => m.id === ids[k])!.version))
        throw new HeldVersionMismatch(id);
      if (groupHash(this.pairingOf(cur), id, cur as HeldRecord[]) !== shown.hash) throw new HeldVersionMismatch(id);
    }
    const at = new Date().toISOString();
    const out = cur.map((r) => ({ ...r!, state, decidedAt: at, decidedBy: by, groupHash: shown.hash }));
    for (const r of out) this.put(r);
    // members of the group the owner did NOT see move to a fresh group: they are not covered and ask again
    const rest = this.list().filter((r) => r.state === 'held' && r.group?.id === id && !ids.includes(r.id));
    if (rest.length) { const gid = newGroupId(); for (const r of rest) this.put({ ...r, group: { ...r.group!, id: gid } }); }
    return out;
  });
}
```

- **Approve**:
  - every shown member must still be held, in this group, at the shown version;
  - the recomputed hash over them must equal `shown.hash`;
  - otherwise nothing is written (409 / CLI abort: "This group changed; look again");
  - members added after display are not covered: they move to a new group (AC 2: "an action not in the list ... is held
    again").
- **Deny**: refuses every shown member that is still held. Versions are not checked, because refusing never widens.
  Unseen members move to a new group, as above.
- A crash between member writes leaves a subset approved and the rest held. That subset is still inside what was shown,
  and the rest come back as a smaller group, so nothing is widened. Note this in a comment.
- A group decision is refused in the same cases a single one is: setup pending, a policy read error, `TERMINAL_ONLY`
  kinds. A group containing a `release.sign` cannot happen, because it is never grouped.

#### Approvals page (`apps/runner/src/window/api.ts`, `static/window.js`)

- `buildState().waiting`: single items are unchanged. Each group becomes:
  ```ts
  { group: { id, hash, summary, what: 'Set up a project (several steps)', createdAt, expiresAt,
             actions: [{ label, fields }], ranWithout,
             members: [{ id, version, kind, what, summary, detail }] } }
  ```
- `ChangeSchema` gains two strict entries:
  ```ts
  z.object({ action: z.literal('held.approveGroup'), id: GroupId, hash: Sha,
             members: z.array(z.object({ id: HeldId, version: Sha }).strict()).min(2).max(50) }).strict(),
  z.object({ action: z.literal('held.denyGroup'), id: GroupId,
             members: z.array(z.object({ id: HeldId }).strict()).min(1).max(50) }).strict(),
  ```
  The handler mirrors `held.approve` (policy error, setup pending, `HeldVersionMismatch` → 409). It then calls
  `deps.decideGroup(...)` and writes the audit lines in §7.
- `window.js`: one card per group, showing in order:
  - the summary;
  - the numbered action list with fields;
  - "Runs without your yes";
  - the members, folded under "Show each step".

  Buttons: "Yes, run these N steps" / "No, refuse all". The page sends the hash and member versions it rendered.

#### CLI (`apps/runner/src/policy/cli.ts`, `approve` / `deny`)

- `approve <id>`, when `id` (or a unique prefix) matches a `g…` group with two or more held members:
  - print the group detail (§5), then `group hash: <hash>`;
  - confirm once with `Run these N steps?`;
  - then `decideGroup(..., 'local', { hash, members: printed versions })`;
  - on mismatch: `group <id> changed after it was printed; nothing was approved. Run approve again to see it.`
- `deny <gid>` refuses the printed members.
- `--pin` and `--always-writes` are refused on a group with "approve the step itself: `<cli> approve <itemId>`".
- `approvals` (list): a group is one line `<gid>  group  <summary>  (<n> steps)`.

#### Passkey (hook for GWP-31)

- The published group item carries `commandHash = groupHash`.
- The runner's `onPasskeyAssertion` resolves `itemId` as a group id when it starts with `g`. For now it answers
  `{ ok: false, reason: 'a group is approved on this computer' }`, because `passkeyMayApprove('group')` is false.
- GWP-31 then binds its challenge to `groupHash` (`newPasskeyChallenge(groupHash, now)`) and calls `decideGroup(...,
  'passkey', ...)` with the member versions it published.
- Nothing in this card lets a passkey approve a kind it cannot approve today.

### 7. Audit: each action on its own, linked to the group

- Move the audit writer so the CLI can use it too: call `window/audit.ts audit()` from `policy/cli.ts` with `device`
  undefined (written as `cli`). Policy code must not import window code, so pass a writer in through `PolicyCliDeps`
  (`audit?: (e: AuditEntry) => void`). Do the same in `Approvals` for passkey decisions (device `passkey`).
- On a group decision, write:
  - one line `{ action: 'group.approve' | 'group.deny', target: '<gid>', after: { hash, members: [ids], summary } }`;
  - per member, one line `{ action: 'held.approve' | 'held.deny', target: '<kind> <id>', after: { group: '<gid>',
    groupHash, actions: [{ hash, label }] } }`.
- When the runner **runs** each approved member, it logs `running <kind> <id> (group <gid>, <k> of <n>), approved on
  the workstation`. For `env.ensure`, each installed or deferred action is logged by hash and label: `installed:
  <label> [<hash12>]` or `deferred (changed since your yes): <label>`.
- Until a member runs, its decision (`state`, `decidedBy`, `groupHash`, `actions`) sits in its **sealed** held record.
  The audit log keeps its current protection (mode 600, append-only by the runner user). Sealing audit lines is out of
  scope (see Risks).

### 8. What the runner publishes (`Approvals.publish`) and the shared type

- `packages/shared/src/protocol/security.ts HeldItemSchema` gains one optional field:
  ```ts
  group: z.object({
    members: z.array(z.object({ id: z.string().max(64), kind: z.string().max(60), summary: z.string().max(300) })).max(50),
    actions: z.array(z.string().max(300)).max(50),     // labels, in order
    ranWithout: z.array(z.string().max(300)).max(20),
    shiftIds: z.array(z.uuid()).max(50),
  }).optional(),
  ```
- `publish`: for each group of two or more, push **one** `HeldItem` and do not push its members separately. Single
  items are unchanged. The group item:
  ```ts
  { id: gid, kind: 'group', summary, commandHash: groupHash, createdAt, expiresAt,
    command: `approve ${gid}`, shiftId: firstMember.shiftId, group: { ... } }
  ```
- Because the group is one item with an id and a command, the existing server path makes **one** Desk notice
  (`held:<gid>`) with a working deny command (`heldDenyCommand` accepts `g…` ids), without server changes.
- An older server strips the unknown `group` field and still shows one item with the summary. An older web shows it like
  any held item.

### 9. Server and web

- `apps/server/src/runner-gateway/handlers.ts syncLocalSteps`: for a held item with `group`, link every card in
  `group.shiftIds` (today it links only `shiftId`), and pass `actions` into the notice.
- `workstation-notices.ts`: `localStepText` gets an optional `actions` list appended to the body (`\n\nWhat it runs:\n-
  ...`), and `data.actions` stores the list (≤ 50 × 300).
- `apps/server/src/commands/passkeys.ts workstationApprovals`: no logic change. `ApprovalItemDto` extends `HeldItem`, so
  `group` passes through. `isPasskeyKind('group')` is false, so there is no passkey button.
- `apps/web/src/pages/Desk.tsx` (workstationLocalStep rendering): when `data.actions` is present, render the numbered
  list under the title. The card summary stays the title.
- `apps/web/src/pages/WorkstationApprovals.tsx` (item row):
  - `kindLabel('group')` → "Set up a project (several steps)";
  - render `group.actions` as a list, and `group.ranWithout` under "Runs without your yes";
  - fold the members.
- `held-items.ts` (`heldItemsOf`): no change; it stores what the runner sent.
- `ApprovalDeskItem.tsx`: **no change**; it is the card approval step (see Findings).

### 10. Trust profile (GWP-27, revised against the landed code)

- **What runs without a yes** is only what `toolDownloadsAllowed(policy)` allows: the checksum-verified tool downloads
  (the tick, or Standard; setup done). They run first through `ensureToolsOnly`. They appear in `ranWithout` as
  `"<label> (inside the Standard profile)"` (or `"(allowed by the download tick)"` under Strict with the tick). They are
  never part of the group.
- **What is held** (the group shows only this):
  - dependency installs, under **both** profiles (`dependencyInstalls: false`, owner decision 2026-12-02);
  - tools without a checksum (recipe steps);
  - under Standard, paths outside the code folder;
  - under Strict without the tick, everything that widens, as in 1.10.x.
- Under Standard with outside paths, the landed gate holds the whole command. This card runs the tools-only part first
  (§4b split) and holds only the beyond actions, so AC 5 holds. A path inside the code folder but over the ceiling is
  still refused by the gate before anything runs (the ceiling wins over the profile). Leave that refusal unchanged.
- The labels carry GWP-27's beyond text:
  - `deps.install`: `install dependencies of <repo> (<command>), a dependency install: not part of the Standard
    profile`;
  - `path.write`: the gate's `outside` line (`write to /opt/foo is outside the runner code folder (...)`);
  - recipe-step `tool.install`: `... (no checksum): not part of the Standard profile`.

  These suffixes appear only under Standard (`profileOf(policy) === 'standard'`). Under Strict the labels stay plain,
  matching `withBeyond`, which adds nothing under Strict.
- `commandHash` never depends on the profile or the group (`envEnsureHold` computes it from the payload alone).
- Strict: the gate decisions and `commandHash` are exactly 1.10.x. `withBeyond` is a no-op under Strict, and the
  tick-with-paths case still holds the whole command with no tools-only run. Only three things change:
  - one item per project instead of one per check;
  - a group instead of N items;
  - exact text.

  The card's constraint "Strict still asks for everything, only fewer times" holds.

### 11. Docs (`docs/RUNNER.md`, "Local permissions and approvals" / held items)

Add a subsection "Grouped approvals" covering:

- what joins a group (the key table);
- that a yes covers exactly the listed actions and the hash;
- that something added or changed asks again, and that a newer check replaces an older one;
- that a step can still be decided on its own;
- the audit lines;
- how a group shows on the Desk and on the workstation approvals page;
- `approve <gid>`.

Also add one sentence to the existing "Trust profile" section: under Standard, an environment setup with an outside
folder now runs its checksum-verified downloads first and asks only for the rest, as one grouped approval. Add a line in
the user guide's setup chapter only if GWP-27 already touched it (it did not in the landed change, so skip it).

## Acceptance criteria mapping

| Criterion | Design |
| --- | --- |
| Strict setup with clone + toolchain + deps → one approval, one-line summary, full list | §4 planning (one `env.ensure` with `tool.install` + `deps.install` actions, clones in `ranWithout`); §3 replace-older-check and join rules (re-checks, the DevOps outside run and test internet for the same project join one group); §5 summary; §8 one published item. |
| Approving runs exactly the listed actions; extra or changed → held again | §6 `decideGroup` compare-and-set on the hash and member versions, with unseen members moved to a new group; §4a `approvedActions` check at run time, with deferred actions held again (§4b). |
| Refusing runs none | §6 deny marks every shown member denied → `tick` → `refuseHeld` per member; none reaches `execute`. |
| Each action in the local audit log, linked to the group | §7 per-member `held.approve` lines with `group`, `groupHash` and per-action hashes, plus `group.approve`; run-time log per action. |
| Standard: inside steps not grouped, group shows only beyond | §10 (checksum downloads run first, including the new split for outside paths; deps, tools without a checksum and outside paths are the held actions). |
| Approvals page and Desk item show the group as one item with its summary | §6 page entry; §8 one `HeldItem` per group; §9 Desk notice and approvals page. (The Desk item is the workstation notice, not `ApprovalDeskItem`.) |

## Tests (unit only; no integration or e2e suites)

### `apps/runner/test/held-groups.test.ts` (new)

- `groupKeyOf`:
  - `env.ensure` → `env:<projectId>`;
  - `test.recipe` → `env:<projectId>`;
  - DevOps shift → `devops:<id>`, joining an `env:` group only when its card remote is in that group's `env.ensure`
    repos;
  - `deploy.exec`, `recipe.write` and `chat.start` → no key.
- `Approvals.hold` grouping:
  - two `env.ensure` of one project → the older is replaced and refused with the "replaced" error;
  - `env.ensure` + test recipe + matching DevOps shift → one group, published as one `HeldItem` with `kind: 'group'`;
  - a deploy is never in the group;
  - a single item is published unchanged (byte-equal to today's item).
- `groupHash`:
  - stable under member order;
  - changes when a member's version changes (`requestKey` update, `annotate`);
  - changes when a member is added, removed or expired, or when an action hash changes.
- `decideGroup`:
  - approve with a matching hash → all members approved with `groupHash`;
  - wrong hash, stale version, member gone or member in another group → `HeldVersionMismatch`, nothing written;
  - a member added after display stays held in a **new** group id;
  - deny → all shown members denied, the unseen one moves to a new group;
  - setup pending → refused.
- `tick`:
  - after a group approve, it runs each member once, in creation order;
  - after a group deny, `refuse` is called per member and `execute` never.
- `heldVersion`:
  - a record without `actions` keeps exactly its old version (fixture hash from today);
  - with `actions`, it changes when one action changes.

### `apps/runner/test/ensure-plan.test.ts` (new; fake exec, resolver and lockfile)

- `planEnvironment`:
  - lists `tool.install` with url, checksum and version from the resolver;
  - lists `deps.install` with command and lockfile hash;
  - puts clones in `ranWithout` and system dependencies in `problems`.
- `approvedActions`:
  - an approved action installs;
  - a resolver that now returns another version or checksum → `needs_access` `CHANGED_SINCE_APPROVAL`, nothing
    installed;
  - a changed lockfile → the deps step is deferred;
  - checksum-verified downloads run without being in the set when `toolDownloadsOk` is true;
  - **a dependency step is deferred when not in the set even with `toolDownloadsOk` true** (deps are never
    profile-allowed).

### Profile glue (extend `trust-profile.test.ts` or a runner-level test with fakes)

- Standard, setup done, one path outside the code folder:
  - the tools-only part runs;
  - the hold carries `path.write` for the outside path plus `deps.install`, and no `tool.install` for checksum-verified
    tools (those are in `ranWithout`).
- Standard, path inside the code folder but over the ceiling → still refused, and nothing runs.
- Strict with the tick and a path → the whole command is held as in 1.10.x (no tools-only run). `commandHash` equals
  `commandHashOf('env.ensure', { ...p, requestId: undefined })`.
- Strict without the tick → held, same `commandHash` as 1.10.x; only the summary/detail text differs.

### Window and CLI (`window-page.test.ts` / `policy-cli.test.ts` style)

- `held.approveGroup` with the rendered hash → 200, plus audit lines: one `group.approve` and one `held.approve` per
  member, each with `group` and `groupHash`.
- Stale hash → 409; extra field → 403.
- `held.denyGroup` → all members denied, plus audit lines.
- CLI `approve <gid>`: prints every action, approves with one confirm, and writes the audit lines (`device: cli`).
- `--pin` on a group is refused.

### Server (`apps/server` unit)

- `syncLocalSteps` with a group item → one notice `held:<gid>`, the body lists the actions, and every member shift's card
  is linked.
- `heldDenyCommand('held:g0123abcd', '<cli> approve g0123abcd')` returns the deny command.

### Web (`apps/web/src/test/desk-local-step.test.tsx` and a WorkstationApprovals test)

- A grouped held notice renders one item, with the summary as title and the numbered action list.
- The approvals page row shows "Set up a project (several steps)", the actions and the "Runs without your yes" lines, and
  no passkey button.

### Existing suites

These must stay green unchanged: `policy-gate`, `trust-profile`, `quiet-approvals*`, `gate-fixes-*`, the held-store,
seal and quarantine tests.

- No existing test pins today's `env.ensure` summary text (only `gate.ts` produces it). If a text assertion turns up,
  update it on purpose and keep `commandHash` asserted equal.
- `trust-profile.test.ts` asserts `gateEnvEnsure` decisions (`run toolsOnly`, hold with `beyond`, refuse over the
  ceiling). Those gate decisions do not change: the split is in `runner.ts`, not in the gate.

## Files to change

- `apps/runner/src/policy/held.ts`: `HeldActionSchema`, the new record fields, the `heldVersion` addition, `group()`,
  `decideGroup`, `newGroupId`, a nested lock helper.
- `apps/runner/src/policy/held-groups.ts` (new): `groupKeyOf`, `groupHash`, `groupsOf`, summary/detail builders.
- `apps/runner/src/policy/approvals.ts`:
  - `HoldInput.actions` / `ranWithout`;
  - group assignment and replace-older `env.ensure` in `hold`;
  - `publish` collapses groups;
  - `holdLine` for a group (`held group <gid>: <summary> (<n> steps). To approve: <cli> approve <gid>`);
  - passkey group refusal;
  - an audit hook.
- `apps/runner/src/policy/gate.ts`:
  - `describeEnvPlan(plan, decision)`;
  - the summary builder for `env.ensure`;
  - optionally an exported `outsidePaths(policy, p, ctx)` so the runner knows the outside paths without parsing text
    (`gateEnvEnsure` decisions unchanged).
- `apps/runner/src/policy/cli.ts`: group approve/deny/list, audit writer dep.
- `apps/runner/src/toolchain/ensure.ts`: `detectRuns` factor-out, `planEnvironment`, `approvedActions` and
  `toolDownloadsOk`, structured `deferred`, `CHANGED_SINCE_APPROVAL`.
- `apps/runner/src/toolchain/user-install.ts`: install from an already-resolved plan.
- `apps/runner/src/runner.ts`:
  - `holdEnvPlanned`;
  - the Standard split for outside paths;
  - `ensureToolsOnly` passes actions;
  - `runApproved` for `env.ensure` with actions;
  - the re-hold of deferred actions;
  - the tool-box executor set-up shared by plan and run.
- `apps/runner/src/window/api.ts`, `server.ts` (wire `decideGroup` into the deps), `static/window.js`: the group card and
  the two new changes.
- `packages/shared/src/protocol/security.ts`: `HeldItemSchema.group`.
- `apps/server/src/runner-gateway/handlers.ts`, `apps/server/src/commands/workstation-notices.ts`: notice body and card
  links for groups.
- `apps/web/src/pages/Desk.tsx`, `apps/web/src/pages/WorkstationApprovals.tsx`: render the group.
- `docs/RUNNER.md`.

## Review against the landed trust profile (GWP-27, merge 56fe37fe)

1. **Partly did not hold (revised).** These landed as assumed:
   - `trustProfile` in the sealed policy, `profileOf` and `profileAllows` (`policy/trust-profile.ts`);
   - hold decisions with `beyond?: string[]`;
   - `heldEnvEnsure(policy, payload, left: string[])`;
   - `repo.clone` stays `run` in both profiles.

   Two things differ. There is **no `withDeps`**: the run decision is only `{ toolsOnly? }`. And dependency installs are
   **not** in Standard (`STANDARD_ALLOWS.dependencyInstalls = false`, owner decision 2026-12-02). As a result, §4a's
   run-time allowance covers checksum-verified downloads only (`toolDownloadsOk` from `toolDownloadsAllowed`), and
   `deps.install` is always a held action, under both profiles. §10 was rewritten to match.
2. **Held (confirmed).** Under Strict, `withBeyond` strips `beyond` and returns the hold unchanged. `envEnsureHold` has
   the 1.10.x summary, detail and `commandHash` (`commandHashOf('env.ensure', { ...p, requestId: undefined })`), and the
   tick-with-paths case still holds the whole command. No test pins today's `env.ensure` summary text.
3. **Did not hold (revised).** Under Standard, `gateEnvEnsure` returns `run toolsOnly` only when every path is inside the
   code folder. With any outside path, it holds the **whole** `env.ensure` (`envEnsureHold(policy, p, outside)`) without
   running the tools first. This card therefore adds the split in `runner.ts` (§4b): run the tools-only part, then hold
   the deferred actions plus `path.write` for the outside paths. The gate itself is unchanged, so `trust-profile.test.ts`
   stays green. This is safe because `ensureEnvironment` never reads `access.allowedPaths`.

## Risks

- **Planning cost and network.** Resolving a tool fetches release metadata and checksum files before the hold, which
  takes seconds.
  - The hold appears a little later. That is acceptable: deploys already do this with `describeDeploy`.
  - Planning runs under `withEnsureLock`, so it waits behind a running preparation.
  - If planning fails, the item is held with no actions, and the approved run then installs nothing beyond the profile.
    That is safe, but it needs a re-plan, which the next "Check again" does.
- **Resolve then download.** The download must use the resolved plan whose hash was approved, not a second resolve.
  This is covered by installing from the plan (§4a).
- **Split under Standard with outside paths.** The tools-only run now happens before the owner has answered about the
  outside folder. This is inside what the owner accepted with Standard: checksum-verified downloads into the runner's
  own toolchains folder, which do not use the folder. If a reviewer prefers the stricter landed behaviour, drop the
  split. The only cost is that AC 5 then holds the checksum downloads too, in that one case.
- **Concurrency with GWP-33/34 (held store / re-check).** All new fields are optional and additive, and `decideGroup`
  uses the existing per-item locks. Agree the field names within the group so those cards do not reuse `group`.
- **Partial group write on a crash.** It only narrows (§6).
- **Audit log not sealed.** As today. If the owner wants tamper evidence for audit lines, a hash chain is a follow-up
  card, not this one.
- **Old servers and webs** see a group as one held item with its summary. That is acceptable; the details stay on the
  workstation.
- **Card text names `ApprovalDeskItem.tsx`.** The builder must change the workstation notice and the approvals page
  instead (see Findings). A reviewer who checks the card's file list literally should read this note.

## Out of scope

- Passkey approval of groups (GWP-31; hook in §6).
- Grouping deploys, recipe writes, releases or secrets.
- Local steps (`devops.grant`, `toolchain.approve`, `repo.scripts`, `devops.ceiling`) joining a group. They are lasting
  grants, not one-time actions, and stay separate Desk steps.
- Parking while a grant is missing (GWP-29/23).
- Sealing the audit log.
