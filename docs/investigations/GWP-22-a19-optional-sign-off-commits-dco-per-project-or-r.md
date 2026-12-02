# GWP-22 Optional "Sign off commits (DCO)" per project or repository

Design for an opt-in setting that adds `Signed-off-by: <name> <email>` to every commit the runner or an agent makes in a
repository, so pull requests into a repository with a DCO check (`.github/workflows/dco.yml`) pass.

## 1. Question

1. Where is the setting stored, and how does the value in effect for one repository reach every commit the runner makes?
2. Agents run git themselves. Which mechanism signs their commits so that an agent cannot skip it?
3. How do the new setting and the existing detection (`apps/runner/src/git/dco.ts`, `detectSignOff`) fit together
   without two competing rules?
4. Can project settings cheaply show "this repository asks for a sign-off" (the optional hint)?

## 2. Findings

### 2.1 Identity and commit paths (runner)

- `apps/runner/src/git/identity.ts`: `resolveCommitIdentity(cwd, commitAs, postAs)` / `requireCommitIdentity`
  resolve the identity in this order: app bot, Commit as, repository config, global, system. Otherwise the commit is
  refused (`NoCommitIdentityError`). `commitEnv(id)` sets author and committer, and `committerEnv(id)` sets only the
  committer (used by rebases).
- **Every project-repository commit site already computes `boundPostAsFor(plan, remoteUrlNormalized, probe)`** before
  it resolves the identity: completion.ts (248, 515), release-publish.ts (193, 396, 548), release-ship.ts (185),
  release-docs-prep.ts (339, 527), submodule-pin.ts (185), repo/create.ts (67), supervisor.ts (shift paths), and
  devops-git.ts (186). So the per-repository plan (`PostAsPlan`) is already on every payload that commits.
- `PostAsPlan` is **null when no app is selected** (`loadPostAsPlan`, apps/server/src/commands/post-as.ts:228). A
  post-as:2 runner gets the empty plan `{ repos: [] }` instead (`explicitPostAs`, `identityFieldsFor`, `postAsFieldFor`,
  apps/server/src/commands/commit-as.ts). The plan entries only exist for app projects, so a per-entry flag would not
  reach repositories of projects without an app.
- Commit sites and how they make commits today:

| Path | File / function | How it commits | Sign-off today |
|---|---|---|---|
| Agent work | card worktree, agent runs `git commit` (any flags, incl. `--no-verify`, `commit-tree`) | agent | none |
| Leftovers | shifts/autocommit.ts `commitLeftovers` | `git commit --no-verify -m` | none |
| Card merge (completion) | git/completion.ts `mergeLocked` → merge-repo.ts `commitMerge` | `commit-tree` in the private merge repository | none (`signOff` option exists, unused here) |
| Sync main | git/sync-main.ts (~104 working-branch sync via merge repo; ~262/297 card worktree `merge --no-ff -m`) | merge | none |
| Rebase | git/rebase.ts `rebaseEnv`, `moved([...'rebase'...])`, `merge --no-edit` | rebase or merge | rebase keeps messages; merge none |
| Release land | release-publish.ts `landByMerge` (`commitMerge signOff`) | commit-tree | `p.land.signoff ?? detectSignOff(tip)` |
| Merge back | release-publish.ts `mergeBack` (`merge ... --signoff`) | merge | `p.land.signoff ?? detectSignOff(wt)` |
| Release commit | release-ship.ts `commitRelease` (`commit --signoff`) | commit | `p.signOff ?? detectSignOff(wt)` |
| Docs-prep squash | release-docs-prep.ts `commitPrepare` (hand-written trailer, `commit-tree`) | commit-tree | `p.signOff ?? detectSignOff(repo)` |
| Docs-prep work commit / replay | release-docs-prep.ts ~428 `commit -m`, ~562 `cherry-pick` | commit, cherry-pick | none |
| Release prep task | release-prep-task.ts ~100 `commit -m` | commit | none |
| Submodule pin (`attemptBump`) | submodule-pin.ts ~196-203 | commit, hand-written trailer | **always** |
| Saved work | devops/saved-work.ts `stashCommits` (58, 60), ~255 | commit-tree + `stash store` | none |
| New repository | repo/create.ts 255/380, git/empty-repo.ts 125 | commit / commit-tree | none |
| Release tag | release-publish.ts `publishLocked` ~202 `tag -a` | annotated tag, **not a commit** | n/a |

- Not in scope (and not changed): `devops/card-fence.ts` (a quarantine commit under a "refused" ref with the fixed
  `FENCE_IDENTITY`, never landed; signing it would need a hard-coded identity, which the constraints forbid),
  `vaults/*` (knowledge vaults, not project repositories), `devops/hygiene.ts` and `conflict-ff.ts` (they only move
  or rebase existing commits and keep their messages), and `adapters/mock-agent.ts` (test runtime).

### 2.2 Agent commits

- The agent's env has `commitEnv(identity)`, and the sandbox writes a private global `.gitconfig`
  (`GIT_CONFIG_GLOBAL`, sandbox.ts `ensureSandbox` / `sandboxEnv`), so author and committer are always the resolved
  identity.
- git has **no config that adds a trailer to every commit**. `format.signOff` only covers `format-patch`,
  `commit.template` is ignored with `-m`, and `trailer.*` only applies to `interpret-trailers` / `commit --trailer`.
- A `commit-msg` hook is skipped by `--no-verify`, and the runner's own leftovers commit uses `--no-verify`. A
  `prepare-commit-msg` hook is not skipped by `--no-verify`, but `commit-tree`, `-c core.hooksPath=` and a
  repository-local `core.hooksPath` (husky) all bypass or replace it. Hooks also do not run for rebase picks or
  `commit-tree`. **No hook can guarantee the sign-off.**
- Every committing shift ends in runner code while no agent process runs: supervisor.ts ~2441 (leftovers commit),
  ~2488 (`endCardFence`), then ~2492-2500 (**Rule D**: `recordTip(..., 'shift-end')`, the only tip a finalize
  accepts). At a handoff the runner also runs code before it measures anything: supervisor.ts ~5055/5064
  (`leftoversCommit('report')`, then `dropLocalOnlyAtHandoff`, which already **rewrites the card branch** at report
  time), then `computeDiffStats` / `computeCardDiff` (headSha bound to the evidence).
- Card branches are only pushed by the runner, from the private merge repository (completion `pushBranch`, `viaChange`).

### 2.3 `detectSignOff`

- It reads `.github/dco.yml`, workflows that contain `Signed-off-by`, `.gitlab-ci.yml`, and CONTRIBUTING files. The
  release paths use it when the server sends no explicit `signOff`. GuildwiseHQ itself is detected
  (`.github/workflows/dco.yml`), so its release commits are already signed today, while card commits are not.

### 2.4 Settings pattern (server, shared, web)

- Per-repository owner setting: GWP-195 (`docs/investigations/GWP-195-pr-only-mode-owner-can-add-a-project-repository-as.md`
  §2.1): a column on `project_repos`, event `ProjectRepo…Set` on the project stream, a projection in
  `apps/server/src/projections/projects.ts`, a field on `PatchRepoRequestSchema` **and in its `.refine`**, the DTO
  field in `ProjectRepoDtoSchema` mapped in `queries/misc.ts` `getProjectDetail`, a `Repo…Control` component in the
  repo row of `ProjectSettings.tsx` (~342-370), and a hook in `apps/web/src/api/queries/forges.ts`.
- Project-level identity settings: Commit as (`projects.commit_as`, event `ProjectCommitAsSet`, projection
  `projections/commit-as.ts`, routes `routes/commit-as.ts` GET/PUT `/api/projects/:id/commit-as` answering
  `CommitAsResponse`, `CommitAsPanel.tsx`). Guard: project Owner or org Owner/Admin (`setCommitAs`).
- The latest migration is `3027_run_env_docker.sql`.
- The runner already reports per-clone facts in its repo scan (`RepoReportSchema.identity`, git/repo-scan.ts:71 →
  `workstation_repos.git_identity`, runner-gateway/handlers.ts ~1590), and `getCommitAs` shows them per clone.

### 2.5 The DCO check

`.github/workflows/dco.yml` checks `git rev-list --no-merges BASE..HEAD` for a line `^Signed-off-by: .+ <.+>$`. It does
not compare the line to the author. Merges are skipped by the check, but the card asks for them anyway.

## 3. Options

### 3.1 Transport of the value in effect

| Option | For | Against |
|---|---|---|
| A. New field next to `commitAs` on every payload | explicit | about 9 payload schemas, the server builders and every runner call site change |
| B. Flag on each `PostAsRepo` entry | no new field | entries exist only for app projects; would mean inventing fallback entries for every repository |
| **C. Top-level `signOff: string[]` on `PostAsPlan`** (normalized remote URLs whose value in effect is on) | travels everywhere the plan already travels; every commit site already binds the plan; absent = off, so payloads stay byte-identical when nobody turned it on | the "plan" now carries more than post-as (documented on the schema) |

**Pick C.**

### 3.2 Mechanism for agent commits

| Option | Verdict |
|---|---|
| commit-msg / prepare-commit-msg hook via worktree or sandbox config | bypassable (`--no-verify`, `commit-tree`, `-c core.hooksPath`), clashes with husky, does not cover rebases. Rejected |
| Prompt instruction | forbidden by the card |
| **Runner seal: rewrite the commits the shift made that lack the trailer, at handoff and at shift end, before the tip is measured or recorded (Rule D)** | runner code, no agent running, covers every way of committing, trees unchanged (diff identical), idempotent. **Picked** |
| Plus a safety net at completion | catches anything that reached the card branch outside a shift (DevOps, older runner). **Picked** |

### 3.3 Relation to `detectSignOff`

One rule, in one function: **the setting in effect wins when it is on; when it is off, every path does exactly what it
does today** (the release paths keep `explicit request ?? detectSignOff`, submodule-pin keeps its fixed trailer, and all
other paths add nothing). The setting never turns a sign-off off.

## 4. Design

### 4.1 Shared (`packages/shared`)

New `src/repo/sign-off.ts` (exported from `src/repo/index.ts`):

```ts
/** Override per repository: null = inherit the project value. */
export const SignOffOverrideSchema = z.boolean().nullable();
export const effectiveSignOff = (project: boolean, override: boolean | null | undefined): boolean => override ?? project;
export const SetSignOffRequestSchema = z.object({ signOff: z.boolean() });
export const SIGN_OFF_CAPABILITY = 'sign-off:1';
export const SIGN_OFF_RUNNER_TOO_OLD_MESSAGE =
  'This repository signs off its commits, and the runner on the workstation that would do it is too old to add the sign-off. Update the runner and try again; nothing was committed or pushed without it.';
```

- `PostAsPlanSchema` (post-as.ts:83): add
  `signOff: z.array(z.string().min(1).max(500)).max(200).optional()`, documented as "normalized remote URLs whose commits
  carry a Signed-off-by (the Sign off commits setting in effect is on); absent = none".
- `post-as.ts`: `export const signOffFor = (plan, remoteUrlNormalized) => !!remoteUrlNormalized && !!plan?.signOff?.some((u) => u.toLowerCase() === remoteUrlNormalized.toLowerCase());`
- `api/projects.ts`: `ProjectRepoDtoSchema` gets `signOff: SignOffOverrideSchema.optional()` (the override) and
  `signOffEffective: z.boolean().optional()`. `PatchRepoRequestSchema` gets `signOff: SignOffOverrideSchema.optional()`.
  Add `b.signOff !== undefined` to the refine **and** the refine message.
- `repo/commit-identity.ts` `CommitAsResponseSchema`: add `signOff: z.boolean().optional()` (the project value) and
  `signOffRepos: z.array(z.object({ repoId, repoName, override: boolean|null, effective: boolean, detected: { reason: string }.nullable() })).optional()`.
- `protocol/runner.ts` `RepoReportSchema`: add `signOffRequired: z.object({ reason: z.string().max(200) }).nullable().optional()` (hint, additive).
- `events/project.ts`: `ProjectSignOffSet { projectId, signOff: boolean, setBy?: Id }` and
  `ProjectRepoSignOffSet { projectId, repoId, signOff: boolean | null, by: Id }`.

### 4.2 Server (`apps/server`)

- Migration `3028_sign_off.sql` (all additive, **nothing turns on**):
  ```sql
  ALTER TABLE projects ADD COLUMN IF NOT EXISTS sign_off boolean NOT NULL DEFAULT false;
  ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS sign_off boolean;        -- NULL = inherit
  ALTER TABLE workstation_repos ADD COLUMN IF NOT EXISTS sign_off_required jsonb; -- runner's detection, hint only
  ```
- Commands: `setSignOff(ctx, user, projectId, signOff)` in `commands/commit-as.ts` (same guard as `setCommitAs`, no-op
  when unchanged, appends `ProjectSignOffSet`). `setRepoSignOff(ctx, user, projectId, repoId, signOff|null)` in a new
  `commands/sign-off.ts` (copy of `setRepoPrOnly`; same guard as `setSignOff` so whoever can set the project value can
  set the override).
- Projections: `ProjectSignOffSet` → `UPDATE projects SET sign_off`, `ProjectRepoSignOffSet` → `UPDATE project_repos SET sign_off`.
- Routes: `PUT /api/projects/:id/sign-off` (body `SetSignOffRequestSchema`) in `routes/commit-as.ts`, answering
  `getCommitAs`. PATCH `/api/projects/:id/repos/:repoId` gets `if (req.body.signOff !== undefined) await setRepoSignOff(...)`.
- Read side: `getProjectDetail` (queries/misc.ts) maps `signOff: r.sign_off` and
  `signOffEffective: effectiveSignOff(project.sign_off, r.sign_off)`. `getCommitAs` adds `signOff` and `signOffRepos`.
  `detected` comes from any active workstation clone whose `sign_off_required` is set.
- Plan: `loadPostAsPlan` computes `signOff` = normalized URLs of the project's live repos with
  `effectiveSignOff(...) === true`. It returns `null` only when no app is selected **and** the list is empty (so
  payloads are unchanged for everyone who has not turned the setting on). With no app and a non-empty list it returns
  `{ repos: [], signOff }`. `devopsPostAs` unions the `signOff` lists of all projects on the workstation (a repository in
  two projects is signed if either says so).
- Old runners: `identityFieldsFor` and `postAsFieldFor({ write: true })` throw
  `conflict('runner_too_old', SIGN_OFF_RUNNER_TOO_OLD_MESSAGE)` when the plan's `signOff` is non-empty and the
  workstation lacks `SIGN_OFF_CAPABILITY`. Adjust the existing `fields.postAs && !canPostAs` refusal so that it fires
  only when the plan has an `app` entry, so a sign-off-only plan does not trip the app message. Shift starts are not
  gated: the completion safety net (4.3.3) signs anything an older runner left before it lands.
- Gateway (`runner-gateway/handlers.ts` ~1590): store `signOffRequired` in `workstation_repos.sign_off_required`.

### 4.3 Runner (`apps/runner`)

#### 4.3.1 `src/git/sign-off.ts` (new): the one rule

```ts
export const signOffLine = (id: { name: string; email: string }) => `Signed-off-by: ${id.name} <${id.email}>`;

/** The message with the trailer added, unless an identical line is already there. Pure. */
export function addSignOff(message: string, id: { name: string; email: string }): string {
  const line = signOffLine(id);
  const body = message.replace(/\s+$/, '');
  if (body.split('\n').some((l) => l.trimEnd() === line)) return message;
  const last = body.split(/\n\s*\n/).at(-1) ?? '';
  const trailerBlock = body.includes('\n\n') && last.split('\n').every((l) => /^[A-Za-z0-9-]+: /.test(l));
  return `${body}${trailerBlock ? '\n' : '\n\n'}${line}\n`;
}

/**
 * Whether a commit carries a Signed-off-by. The project/repository setting in effect wins when it is on. When it is off,
 * the path keeps today's rule: `legacy` (release paths: an explicit request, else detectSignOff) or nothing.
 */
export async function signOffDecision(
  setting: boolean,
  legacy?: () => Promise<SignOffDetection>,
): Promise<SignOffDetection> {
  if (setting) return { required: true, reason: 'Sign off commits setting' };
  return legacy ? legacy() : { required: false };
}

/**
 * Rewrites the commits reachable from `tip` but not from `exclude` whose message lacks the line: same tree, same
 * author/committer names and dates, parents mapped, message `addSignOff(...)`. Merge commits included. Objects only:
 * no ref is moved. Returns the new tip (equal to `tip` when nothing lacked it) and the count.
 */
export async function signOffRange(repo: string, o: { tip: string; exclude: string[]; id: Identity }): Promise<{ tip: string; rewritten: number }>;

/** In a card worktree: signOffRange from the branch tip, excluding `--remotes=origin` and `refs/heads/<base>`, then
 * `update-ref refs/heads/<branch> <new> <old>` (compare-and-swap). Skipped while a merge/rebase/cherry-pick is in
 * progress. Index and working tree are untouched (the trees are identical). */
export async function sealBranch(worktree: string, o: { branch: string; base: string; id: Identity }): Promise<{ rewritten: number; skipped?: 'in_progress' | 'cas' }>;
```

How `signOffRange` works: `git rev-list --reverse --topo-order --parents <tip> --not <exclude...>`. For each commit, read
`git cat-file commit <sha>` and split at the first blank line to get the exact message. Read the author and committer
lines (name, email, date). If the message already has the line and no parent was rewritten, keep the commit. Otherwise
`git commit-tree <tree> -p <mapped parents> -F -` with `GIT_AUTHOR_NAME/EMAIL/DATE` and
`GIT_COMMITTER_NAME/EMAIL/DATE` from the original and the message on stdin (add stdin support to `git()` if it has
none, or write the message to a temp file under `$TMPDIR` and use `-F <file>`). Keep the original `encoding` header
when present (`-c i18n.commitEncoding=...`). GPG signatures on agent commits do not exist (`commit.gpgsign=false` in
the sandbox), so the seal makes none.

`Identity` is always the identity resolved by `requireCommitIdentity` for that commit's repository, never something
else. When it cannot be resolved, the path fails exactly as today (`NoCommitIdentityError`); the seal never signs with
a fallback.

Document `signOffDecision` in the file header: "One rule. The setting in effect on → every commit is signed. Off → each
path keeps what it did before this setting existed: the release paths use the explicit request or `detectSignOff`
(dco.ts), the submodule pin always signs, and everything else adds nothing."

#### 4.3.2 Agent commits: the seal (supervisor.ts)

- New private `sealSignOff(s)`: runs only when `msg.worktree`, `s.worktree`, `msg.agent.permissions.mayCommit`, and
  `signOffFor(msg.postAs, msg.worktree.remoteUrlNormalized)` are all true. It resolves the identity with the same
  `requireCommitIdentity(wt, msg.commitAs, boundPostAsFor(...))` the shift uses and calls
  `sealBranch(wt.path, { branch: wt.branchName, base: wt.baseBranch, id })`. When something was rewritten, log
  INFO (`signed off N commit(s) on <branch>`).
- Call it (1) **at handoff**, after `leftoversCommit('report')` and `dropLocalOnlyAtHandoff` and before
  `computeDiffStats` / `computeCardDiff` (both diffStats/buildHandoff and investigation branches, ~5055 and ~5064).
  The headSha bound to the evidence is then the signed tip. Call it (2) **at shift end**, after `endCardFence` and
  **before** the Rule D `recordTip(..., 'shift-end')` (~2490), so the recorded tip is the signed one.
- Earlier commits are already signed from the previous shift, so their SHAs never change again. A later push of the
  card branch is still a fast-forward.
- Exclusions: `--remotes=origin` means nothing that is already on origin (main, a pushed card branch) is ever rewritten,
  and `refs/heads/<base>` keeps local-only base commits (handled by `dropLocalOnlyAtHandoff`) out of the range.

#### 4.3.3 Completion safety net (completion.ts)

In `mergeLocked` after ingest, and in the PR path before `pushBranch`/`viaChange` push: when
`signOffFor(p.postAs, p.remoteUrlNormalized)`, run `signOffRange(mr, { tip: sha, exclude: [startPoint], id })` in the
private merge repository and use the returned tip for the merge and the push. It is normally a no-op. When it rewrote
something, log WARN and add a `notice`. The merge commit itself: `commitMerge(mr, { ..., signOff: on })`.

#### 4.3.4 Runner-made commits (each one explicit)

| Path | Change when the setting is on (off: unchanged) |
|---|---|
| autocommit.ts | `AutoCommitInput.signOff?: { name; email } \| null`; `msg = addSignOff(msg, id)` when set. The supervisor passes the identity when `signOffFor(...)` |
| merge-repo.ts `commitMerge` | keep the `signOff?: boolean` signature; build the message with `addSignOff(cleanMessage(message), who)` instead of the extra `-m`, so it is deduplicated (same output as today for a fresh message) |
| completion.ts `mergeLocked` | `signOff: signOffFor(p.postAs, p.remoteUrlNormalized)` |
| sync-main.ts | ~104 merge-repo merge: `signOff` on `commitMerge`; ~297 `merge --no-ff -m addSignOff(message, id)` (keep the identity object next to `env`) |
| rebase.ts | `rebaseEnv` stays; the merge path `merge --no-edit` gets `--signoff` (fresh message, git adds exactly one). After a successful `rebase`, run `sealBranch` on the worktree (rebased commits keep their messages; this signs anything that lacked it with the exact dedup rule). Add the sign-off flag to `rebaseOntoBase`'s options; callers pass `signOffFor(...)` |
| release-publish.ts `landByMerge` | `signedOff = (await signOffDecision(on, () => p.land.signoff !== undefined ? {required: p.land.signoff, reason: 'requested'} : detectSignOff(gitReader(mr, tip)))).required` |
| release-publish.ts `mergeBack` | the same decision; keeps `--signoff` |
| release-publish.ts `publishLocked` | annotated tag only: no change (not a commit) |
| release-ship.ts `commitRelease` | `sign = await signOffDecision(on, () => p.signOff === undefined ? detectSignOff(wt) : {required: p.signOff, reason: 'requested'})`; commit with `-m addSignOff(subject, identity)` when required (instead of `--signoff`, same output) |
| release-ship.ts `shipLocked` resume (~170) | unchanged (it only reads whether the kept commit is signed) |
| release-docs-prep.ts `commitPrepare` | `signOffDecision(on, legacy)`; replace the hand-written trailer with `addSignOff(subject, identity)` |
| release-docs-prep.ts ~428, ~562 | `-m addSignOff(...)` and `cherry-pick --signoff` when on |
| release-prep-task.ts ~100 | `-m addSignOff(...)` when on |
| submodule-pin.ts `attemptBump` | keep the always-on trailer (today's behaviour), built with `addSignOff` (same text, deduplicated) |
| devops/saved-work.ts | `stashCommits(..., { signOff?: boolean })` and the ~255 path: `-m addSignOff(msg, id)` for both commit-tree calls, with the identity `resolveCommitIdentity(cwd)` already resolves there. hygiene.ts passes `signOffFor(plan, repoUrl)` from the DevOps plan |
| repo/create.ts, empty-repo.ts | `-m addSignOff(...)` when `signOffFor(p.postAs, url)` |

Where a function needs `on`, compute it next to the existing `boundPostAsFor(p.postAs, p.remoteUrlNormalized, ...)` call
with `signOffFor(p.postAs, p.remoteUrlNormalized)`. No new payload field is needed.

#### 4.3.5 Capability and hint

- Add `SIGN_OFF_CAPABILITY` to the runner's `hello.capabilities`.
- repo-scan.ts: `signOffRequired: (await detectSignOff(localPath)).required ? { reason } : null` in `scanAllRepos`,
  forwarded by `withRemote`. It costs a few small file reads per clone at scan time.

### 4.4 Web (`apps/web`)

- `CommitAsPanel.tsx`: a labelled checkbox **Sign off commits (DCO)** with an On/Off badge (pattern of
  `ManualQaPanel.tsx`), default off, editable when `canEdit`. Help text: "Adds `Signed-off-by: <commit identity>` to
  every commit in this project's repositories. Needed for repositories that check the DCO on pull requests." Hook
  `useSetSignOff(projectId)` in `api/queries/commit-as.ts` (PUT, then set or invalidate the commit-as query).
- New `components/RepoSignOffControl.tsx` in the repo row of `ProjectSettings.tsx` next to `RepoPrOnlyControl`: a select
  **Inherit (project: On/Off) / On / Off**, plus the value in effect ("Sign-off: On", from `repo.signOffEffective`).
  When the value in effect is off and the commit-as response shows `detected` for the repository, show the one-line
  hint: "This repository asks for a DCO sign-off (<reason>). Turn on Sign off commits for it." Hook
  `useSetRepoSignOff(projectId)` in `api/queries/forges.ts` (PATCH `{ signOff }`, invalidate `['project', projectId]`
  and the commit-as query).
- `ws/invalidate.ts`: map `ProjectSignOffSet` and `ProjectRepoSignOffSet` like `ProjectCommitAsSet` / `ProjectRepoPrOnlySet`.

### 4.5 Docs

- `docs/USER-GUIDE.md` §4.3, after **Commit as** (line ~638): a **Sign off commits (DCO)** bullet covering what it adds
  (exactly one `Signed-off-by` with the commit identity: the app bot or Commit as), which commits (agent work, merges,
  rebases, syncs of main, release, docs-prep and submodule-pin commits, saved work, the first commit of a new
  repository), that it is off by default, the per-repository override (Inherit / On / Off), the hint, that it is needed
  for repositories that check the DCO on pull requests, and that release commits in a repository that asks for a DCO
  sign-off are signed even when it is off (as before).
- §4.28 Releases / submodule pin (line ~1644): one sentence on how the setting and detection relate.
- `docs/RUNNER.md`, commit identity section: the seal (when it runs, that trees and authors are kept, that nothing on
  origin is rewritten) and `sign-off:1`.

## 5. Acceptance criteria mapped to design and tests

| AC | Design | Tests |
|---|---|---|
| Toggle (default off) + override (inherit/on/off), persists | 4.1, 4.2 columns, events, routes; 4.4 controls | `apps/server/test/sign-off-setting.test.ts`: new project → `signOff:false`, repos `signOff:null`, `signOffEffective:false`; PUT on → GET shows on; PATCH `{signOff:false}` / `null` round-trips; a PATCH with only `signOff` is accepted (refine); a member who is not owner gets 403; migration leaves an existing project off. `apps/web/src/test/sign-off.test.tsx`: toggle and select render, save, and show the value in effect after refetch |
| Off: no new trailer; detectSignOff unchanged | `signOffDecision(false, legacy)` = legacy; seal and safety net gated on `signOffFor` | runner `sign-off.test.ts`: `signOffDecision(false)` without legacy → not required, with legacy → the legacy result. Existing `dco.test.ts`, `release-*.test.ts`, `merge-repo*.test.ts`, `identity*.test.ts`, `submodule-pin*.test.ts` pass unchanged. A seal test with the setting off leaves the branch SHA unchanged |
| On: exactly one matching trailer on every path | 4.3.2-4.3.4 | per path, in temp repos (pattern of existing runner git tests): leftovers commit; agent commits (plain, `--no-verify`, `commit-tree`, a merge commit in the range) sealed by `sealBranch`; `commitMerge` / completion merge; sync-main merge; rebase (merge path and rebase path); `commitRelease`, `commitPrepare`, docs-prep ~428/~562, release-prep-task, `attemptBump`, `landByMerge`, `mergeBack`; `stashCommits`; repo create. Each asserts `git log --format=%B` has exactly one `Signed-off-by: <name> <email>` equal to `%an <%ae>` |
| Override wins both ways | `effectiveSignOff`, server plan | `packages/shared/test/sign-off.test.ts`: the 2×3 table (project on/off × inherit/on/off). Server: project on + repo off → URL not in plan `signOff`; project off + repo on → URL in it. Runner: `signOffFor` matches case-insensitively and is false for absent plan or URL |
| No second trailer | `addSignOff` exact dedup; seal skips signed commits | `addSignOff` unit tests: no body, body, existing trailer block, identical line present (unchanged), a different Signed-off-by (adds), trailing whitespace. `sealBranch` twice → second run rewrites 0 |
| PR into GuildwiseHQ passes the DCO check | all commits in base..head carry the line (merges too) | manual/E2E for the tester: turn the setting on for GuildwiseHQ, run a card to a PR, and confirm the DCO job is green. With it off, a card commit has no Signed-off-by |
| Optional hint | 4.3.5 detection in the repo scan, 4.2 storage, 4.4 line | `repo-scan` test: a clone with `.github/workflows/dco.yml` reports `signOffRequired`. Web test: the hint shows only when detected and the value in effect is off |
| Docs | 4.5 | review |
| Unit tests per path, existing tests pass | above | above |

## 6. Risks and traps

- **Rule D ordering.** The shift-end seal must run before `recordTip(..., 'shift-end')`, and the handoff seal before
  `computeCardDiff`. Otherwise finalize refuses the tip, or the evidence headSha does not match the branch.
- **Never rewrite what is on origin.** The exclusion `--remotes=origin` is the guard. Test a card branch that was
  already pushed (PR rework): only the new commits change.
- **Live agent at handoff.** The handoff seal runs while the agent process still lives, the same as
  `dropLocalOnlyAtHandoff` today. Use compare-and-swap `update-ref`. If the agent committed in between, the CAS fails;
  skip, and the shift-end seal catches it.
- **Refine.** Forgetting `signOff` in the `PatchRepoRequestSchema` refine makes `{signOff:...}` a 400.
- **Null plan.** `loadPostAsPlan` must still return `null` when no app is selected and nothing is signed, so payloads
  stay exactly as before for everyone else. The app-only `runner_too_old` check must not fire for a sign-off-only plan.
- **Message fidelity.** Read the message from `cat-file commit`, not `%B` (trailing newlines, encoding). Keep author and
  committer dates.
- **Group overlap.** GWP-13 moves rebases into the private merge repository and GWP-14 moves merge-back, ship,
  docs-prep and submodule-pin pushes. `signOffRange` is object-level on purpose, so it works in a worktree and in the
  merge repository. Rebase onto whichever of those has merged first.
- **Not in scope.** Card-fence quarantine commits (fixed identity, never landed), vault commits, tags, GPG/SSH signing.

## 7. Files

- New: `packages/shared/src/repo/sign-off.ts`, `apps/runner/src/git/sign-off.ts`,
  `apps/server/migrations/3028_sign_off.sql`, `apps/server/src/commands/sign-off.ts`,
  `apps/web/src/components/RepoSignOffControl.tsx`, tests listed in §5.
- Changed: shared `repo/post-as.ts`, `repo/commit-identity.ts`, `repo/index.ts`, `api/projects.ts`,
  `events/project.ts`, `protocol/runner.ts`. Server `commands/commit-as.ts`, `commands/post-as.ts`,
  `routes/commit-as.ts`, `routes/projects.ts`, `projections/projects.ts`, `projections/commit-as.ts`,
  `queries/misc.ts`, `runner-gateway/handlers.ts`. Runner `shifts/supervisor.ts`, `shifts/autocommit.ts`,
  `git/merge-repo.ts`, `git/completion.ts`, `git/sync-main.ts`, `git/rebase.ts`, `git/release-publish.ts`,
  `git/release-ship.ts`, `git/release-docs-prep.ts`, `git/release-prep-task.ts`, `git/submodule-pin.ts`,
  `git/repo-scan.ts`, `git/empty-repo.ts`, `repo/create.ts`, `devops/saved-work.ts`, `devops/hygiene.ts`, and the
  hello capabilities. Web `components/CommitAsPanel.tsx`, `pages/ProjectSettings.tsx`, `api/queries/commit-as.ts`,
  `api/queries/forges.ts`, `ws/invalidate.ts`. Docs `docs/USER-GUIDE.md`, `docs/RUNNER.md`.
- Not changed: `.github/workflows/dco.yml`, `identity.ts` resolution order, author/committer rules, PR-only and
  protected-branch behaviour.
