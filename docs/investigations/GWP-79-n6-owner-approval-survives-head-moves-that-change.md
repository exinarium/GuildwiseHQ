# Owner approval survives head moves that change only tests, docs or the changelog

## Question

After the owner approves a commit, any later commit on the card branch currently makes the approval lapse unless the
head move came from a `rebase`, `conflict` or `docs` source. A tester's E2E spec commit in Test (a common case since
testers make the required spec edits) is recorded as `bugfix`, so a large or high-risk card goes back to Owner approval
at Finalize and can loop. The owner decided (2026-12-05): when every changed path is non-code (tests, docs, changelog,
what's-new), keep the approval; anything else still lapses it.

Questions for the design:

1. Where is the head move recorded and where is the lapse decided?
2. The server has no git checkout. Where do the changed paths between the approved commit and the new head come from?
3. What does the shared classifier look like, and how does it reuse the E2E globs without changing the builder guard's
   rule?
4. How do the "kept" thread line and the "lapsed" Desk item get the paths?

## Findings

### Where things live today

The card's names `cleanHeadEvent` and `ownerApprovalLapses` do not exist. The real pieces:

| Piece | File | What it does |
| --- | --- | --- |
| `leanHeadEvents` | `apps/server/src/commands/shifts.ts` (~1226) | Runs on `shift.started`. When `cards.head_sha` differs from the worktree head the runner reports, emits `CardHeadObserved { sha, from, source }`. Source: `rebase` (runner rebased before the shift), `conflict` (stage `merge_review`), `docs` (stage `docs`), `shift_start` (build/investigate), `bugfix` (anything else, including Finalize). A review stage with build evidence emits `EvidenceLapsed` instead. |
| `CardHeadObserved` projector | `apps/server/src/projections/code-v6.ts` (~71) | Sets `head_sha`. For `rebase`/`conflict`/`docs` it also re-pins `build_evidence.sha` and `owner_approved_sha` from `from` to `sha`. Other sources leave `owner_approved_sha` at the old commit. |
| `ownerApprovalLapse` | `apps/server/src/commands/finalize.ts` (~121) | SHA comparison only: `owner_approval_required && owner_approved_sha !== head_sha && workflow has owner_approval` → lapse. |
| Callers of the lapse | `requestFinalize` (finalize.ts ~319), `baFinalizeEvents` (ba-finalize.ts ~125) | Append `ownerApprovalLapsedEvents` (event `OwnerApprovalLapsed` + one thread message). |
| `applyFinalizeResult` `headMoved` branch | finalize.ts ~632 | The runner found the branch at a commit the server never observed when it executed the completion action: lapses unconditionally. |
| Desk item for the approval step | `apps/server/src/commands/approval.ts` `deskQuestion` (~165), opened by the human-step entry when the card re-enters `owner_approval` | Generic text: "`<ref>` is waiting for your approval at "Owner approval"." |

`head_sha` only moves through `CardHeadObserved`, `EvidenceLapsed`, `OwnerApprovalLapsed` and the build handoff
(`ReviewRequested`). After the owner has approved, the only path that moves it is `CardHeadObserved` at the start of the
next shift (Docs writer, Finalize BA, a tester's re-run, merge review). So **`leanHeadEvents` is the single place where
the decision has to be made**.

Stages after `owner_approval` (`test_deploy`, `test`, `docs`, `finalize`) all have `rebaseBefore: false`, so a runner
rebase after approval is rare (only a "merge latest main first" on a freshly created worktree). The `conflict` source
(DevOps resolved a Finalize conflict, then `merge_review`) is the realistic base-merge case.

The GWP-71 case: tester commits an E2E spec edit in Test, test passes, Docs not needed → Finalize. The BA's shift start
sees the new head at stage `finalize` → `bugfix` → pin not moved → `baFinalizeEvents` lapses → Owner approval again.
With Docs in between the stage is `docs` → the pin moves regardless of what changed (so today a docs writer touching
product code would also keep the approval, which the constraint now forbids).

### Where the changed paths can come from

The server never has a git checkout. Options:

| Option | How | Verdict |
| --- | --- | --- |
| A. Runner computes at shift start | Server sends the approved SHA in `shift.start.prepare`; after preparing the worktree (rebase, main sync, sign-off) the runner runs `git diff --name-only` approved..start commit and returns the paths in `shift.started`. | **Chosen.** Every post-approval head move is observed exactly here, in the same message that carries the new head. One git call, local, cheap. Additive in both directions. |
| B. Runner computes at the tester's/writer's handoff | Attach paths to `shift.report` (it already carries `headSha`, `changedPaths` vs base for build handoffs). | Misses head moves made outside a handoff (sign-off rewrite at shift start, main sync, conflict resolution by DevOps). The head is not recorded at report time anyway. |
| C. Server asks the runner on demand (runner command) at Finalize | New runner command + async reply before the lapse check. | Async round trip inside the finalize path, a new command type, and the BA shift is already running. More moving parts for no gain. |
| D. Server reads the forge (GitHub compare API) | Needs the branch pushed; card branches are local until finalize. | Not possible. |

Fail closed in every case where the paths are not known: older runner (no field), the approved commit is not in the
clone, git error, a diff over the path cap, or the runner compared other commits than the server asked for.

`git diff --name-only` must run with `--no-renames`: with rename detection a move of `src/foo.ts` to `docs/foo.md` lists
only `docs/foo.md` and would look like a docs-only change. With `--no-renames` both the deleted and the added path are
listed. Use `-z` so unusual file names are not quoted.

### The classifier

`packages/shared/src/testing/index.ts` has `isE2eTestContent` and `e2eTestPathMatcher(globs)`. They are the builder
guard's rule (which E2E paths a builder may not touch) and must not change. The new classifier reuses
`e2eTestPathMatcher(e2eGlobs)` as one of its non-code tests, unchanged. `globToRegExp` from
`packages/shared/src/workflows/high-risk.ts` compiles the globs.

The project's E2E globs are in `projects.e2e_globs` (read the same way as `apps/server/src/commands/e2e-changes.ts:121`).
The E2E areas mapping (`setE2eAreas`) maps paths to specs; specs live inside the globs, so the globs alone are enough.

What this repository has as test setup (checked): `apps/server/test/global-setup.ts`, `apps/runner/test/global-setup.ts`,
`apps/runner/test/setup-git.ts`, `apps/web/src/test/setup.ts`, `e2e/global-setup.ts`, `e2e/guide-global-setup.ts`,
configs `*/vitest.config.ts`, `apps/web/vite.config.ts`, `e2e/playwright.config.ts`,
`e2e/combined/playwright.combined.config.ts`, `e2e/video/playwright.video.config.ts`. What's-new entries are
`apps/web/src/whats-new/entries/*.md` (the loader `entries.ts` next to the folder is code).

`packages/shared/src/release/user-guide.ts` is a parser for `docs/USER-GUIDE.md` and holds no guide text. The help
article is generated from the Markdown file, so only `docs/USER-GUIDE.md` changes for the docs requirement.

## Options compared (decision rule)

| Rule | Pros | Cons |
| --- | --- | --- |
| Keep the source label, add `bugfix` when the stage was Test | Smallest change | Still trusts the label: a tester or writer touching product code keeps the approval. Violates the constraint. |
| **Paths decide for every source (chosen)** | One rule, matches the requirement ("the head-move source label no longer decides"), fail closed | Needs the diff from the runner; a conflict resolution that merges base code now lapses the approval (see Risks). |

## Recommendation and design

### 1. Shared classifier: `packages/shared/src/workflows/non-code-paths.ts`

Export from `packages/shared/src/workflows/index.ts` (which the shared index re-exports). Pure, no I/O.

```ts
export type ChangeKind = 'e2e' | 'unit_test' | 'docs' | 'changelog' | 'whats_new' | 'code';

/** Paths that always count as code, even when a non-code pattern also matches (code wins). */
export const ALWAYS_CODE_GLOBS: readonly string[] = [
  // test configuration (any *.config.* also covers eslint, vite, jest, cypress, playwright.<x>.config.*)
  '**/*.config.*', '**/vitest.workspace.*', '**/tsconfig*.json', '**/.mocharc*', '**/cypress.json',
  // dependencies
  '**/package.json', '**/pnpm-lock.yaml', '**/pnpm-workspace.yaml', '**/package-lock.json',
  '**/npm-shrinkwrap.json', '**/yarn.lock', '**/bun.lock', '**/bun.lockb', '**/.npmrc', '**/.yarnrc*',
  // CI
  '.github/**', '.gitlab-ci.yml', '.gitlab/**', '.circleci/**', '.buildkite/**', '**/azure-pipelines*.yml', '**/Jenkinsfile',
  // scripts
  'scripts/**', '**/scripts/**', '**/*.sh', '**/*.bash', '**/*.ps1', '**/Makefile',
  // containers
  '**/Dockerfile', '**/Dockerfile.*', '**/*.Dockerfile', '**/*.dockerfile', '**/Containerfile', '**/.dockerignore',
  '**/docker-compose*.yml', '**/docker-compose*.yaml', '**/compose.yml', '**/compose.yaml', '**/compose.*.yml', '**/compose.*.yaml',
  // migrations and schema
  '**/migrations/**', '**/migration/**', '**/data-migrations/**', '**/*.sql', '**/prisma/**', '**/alembic/**',
  '**/schema.prisma', 'apps/server/src/db/**',
  // submodules
  '.gitmodules',
];

/** Test setup files (globalSetup, setupFiles): basename says setup/teardown, a script extension, and not a *.test/*.spec file. */
const SETUP_FILE = /(?:^|[-_.])(?:global[-_]?)?(?:setup|teardown)(?:[-_.][^/]*)?\.[cm]?[jt]sx?$|^setupTests\.[cm]?[jt]sx?$/i;

export const UNIT_TEST_GLOBS = ['**/test/**', '**/tests/**', '**/__tests__/**', '**/*.test.*', '**/*.spec.*'];
export const DOC_GLOBS = ['docs/**', '**/*.md', '**/*.mdx'];
export const WHATS_NEW_GLOBS = ['apps/web/src/whats-new/entries/*.md'];

export function changeKindOf(path: string, e2eGlobs: readonly string[]): ChangeKind;
export function isNonCodePath(path: string, e2eGlobs: readonly string[]): boolean;
/** Splits the changed paths; `code` empty means the approval may carry over. */
export function classifyChangedPaths(paths: readonly string[], e2eGlobs: readonly string[]):
  { code: string[]; nonCode: string[] };
/** "a, b, c and 4 more" for thread and Desk texts (default 10 names). */
export function pathListText(paths: readonly string[], max?: number): string;
```

Order inside `changeKindOf` (normalise `\` to `/`, strip leading `./`):

1. Matches `ALWAYS_CODE_GLOBS`, or the basename matches `SETUP_FILE` and the path is not `*.test.*`/`*.spec.*` → `code`.
2. `CHANGELOG.md` (any folder, case-insensitive) → `changelog`.
3. `WHATS_NEW_GLOBS` → `whats_new`.
4. `e2eTestPathMatcher(e2eGlobs)(path)` → `e2e`.
5. `UNIT_TEST_GLOBS` → `unit_test`.
6. `DOC_GLOBS` → `docs`.
7. Anything else → `code`.

Notes for the lists:

- `tests/**` is included next to `test/**` because the repository and most projects use both (`tests/e2e/**` is one of
  the project's E2E paths). Test fixtures and snapshots under these folders are non-code; a `.sql` or a `package.json`
  under them is still code (rule 1).
- Migration rule is narrower than the high-risk `data` category on purpose: high-risk's `**/*migration*` would make
  `docs/migration-guide.md` and `apps/server/test/migration-3028.test.ts` code. Folder-based globs plus `*.sql` keep real
  migrations out and leave their tests and docs as non-code.
- `SETUP_FILE` matches `global-setup.ts`, `guide-global-setup.ts`, `setup.ts`, `setup-git.ts`, `vitest.setup.ts`,
  `test-setup.ts`, `setupTests.ts`, `global-teardown.ts`; it does not match `setup-wizard.test.ts` (rule 1 excludes
  test files) or `docs/setup-guide.md` (not a script extension).
- Keep the constants exported so the user guide text and the tests read from one list.

### 2. Protocol (additive, `packages/shared/src/protocol/runner.ts`)

```ts
// ShiftStartSchema.prepare
/** lean team: the commit the owner approved; the runner reports the paths changed since it in `shift.started.approvalDiff`. */
approvalDiffFrom: z.string().regex(/^[0-9a-f]{7,64}$/).optional(),

// ShiftStartedSchema
/** The paths changed between `prepare.approvalDiffFrom` and the shift's start commit (absent: not asked, or an older runner). */
approvalDiff: z.object({
  from: z.string().min(7).max(64),
  to: z.string().min(7).max(64),
  paths: z.array(z.string().max(500)).max(CHANGED_PATHS_MAX),
  truncated: z.boolean().optional(),
  error: z.string().max(500).optional(),
}).optional(),
```

Add the same optional field to the `ShiftStarted` event payload in `packages/shared/src/events/shift.ts` only if the
builder wants it replayed; it is not needed (the decision is recorded on `CardHeadObserved`).

### 3. Runner (`apps/runner`)

- New `apps/runner/src/git/approval-diff.ts`:
  ```ts
  export async function approvalDiff(cwd: string, from: string, to: string): Promise<ApprovalDiffWire> {
    // 1. git cat-file -e <from>^{commit}  → error "the approved commit <from8> is not in this clone"
    // 2. git -c core.quotePath=false diff --name-only --no-renames -z <from> <to> --
    // 3. split on \0, drop empty; > CHANGED_PATHS_MAX → keep the first CHANGED_PATHS_MAX and truncated: true
    // never throws: any failure → { from, to, paths: [], error: <short git message> }
  }
  ```
- `apps/runner/src/shifts/supervisor.ts`: right after `s.startSha` is set (~1918), when
  `msg.prepare.approvalDiffFrom` is set and differs from `s.startSha`, store `s.approvalDiff = await approvalDiff(...)`.
  Send it with `shift.started` (~2459) next to `worktree`. No other runner behaviour changes; the runner does not
  classify.
- Unit test with a temporary git repository (the runner tests already have `setup-git.ts`): paths listed, rename lists
  both paths, missing commit → error, equal commits → empty.

### 4. Server

**Brief** (`apps/server/src/runner-gateway/brief.ts` ~832): add
`approvalDiffFrom: card.owner_approved_sha` to `prepare` when `card.owner_approval_required === true` and
`card.owner_approved_sha` is set (card shifts only).

**Decision** (new `apps/server/src/commands/owner-approval-carry.ts`, pure, unit-tested on its own):

```ts
export type ApprovalCarry =
  | { kept: true; from: string; paths: string[] }
  | { kept: false; from: string; codePaths: string[]; reason?: string };

export function approvalCarry(i: {
  approvedSha: string; headSha: string;
  diff: ShiftStartedApprovalDiff | undefined; e2eGlobs: readonly string[];
}): ApprovalCarry {
  if (!i.diff) return lapse('the runner did not report the changed paths (update the runner on this workstation)');
  if (i.diff.error) return lapse(`the changes since ${sha8(i.approvedSha)} could not be read: ${i.diff.error}`);
  if (i.diff.from !== i.approvedSha || i.diff.to !== i.headSha) return lapse('the runner compared other commits');
  if (i.diff.truncated) return lapse(`more than ${CHANGED_PATHS_MAX} paths changed`);
  const { code } = classifyChangedPaths(i.diff.paths, i.e2eGlobs);
  return code.length ? { kept: false, from: i.approvedSha, codePaths: code } : { kept: true, from: i.approvedSha, paths: i.diff.paths };
}
```

**`leanHeadEvents`** (shifts.ts): pass `msg.approvalDiff` in (today it only gets `wt`). For every `observed(source)`
branch (rebase, conflict, docs, shift_start, bugfix; not the `EvidenceLapsed` branch), when
`card.owner_approval_required === true && card.owner_approved_sha && card.owner_approved_sha !== wt.headSha`:

- read `projects.e2e_globs`, compute `approvalCarry`;
- add `ownerApproval` to the `CardHeadObserved` payload;
- when kept, append exactly one `cardMessage(card, {kind:'system'}, 'system', text)`:
  `Owner approval kept: only tests/docs changed since <sha8>: <pathListText(paths)>` — for an empty path list (a sign-off
  rewrite with an identical tree): `Owner approval kept: no file changed since <sha8> (the commit was rewritten)`.
- when lapsed, no message here (the lapse message comes at Finalize as today, now with the paths).

**Event** (`packages/shared/src/events/code-v6.ts`, `CardHeadObserved`), additive:

```ts
/** The owner's approval at this head move: kept (only non-code paths changed since the approved commit) or not, and why. */
ownerApproval: z.object({
  kept: z.boolean(),
  from: z.string().min(7).max(64),          // the approved commit compared against
  paths: z.array(z.string().max(500)).max(50).optional(),
  pathCount: z.number().int().nonnegative().optional(),
  codePaths: z.array(z.string().max(500)).max(50).optional(),
  reason: z.string().max(500).optional(),
}).optional(),
```

`OwnerApprovalLapsed`, additive: `codePaths: z.array(z.string().max(500)).max(50).optional()`,
`reason: z.string().max(500).optional()`.

**Projection** (`code-v6.ts` `CardHeadObserved`):

- Build evidence carry: unchanged (still by source).
- Owner pin: when `p.ownerApproval` is present it alone decides:
  `owner_approved_sha = CASE WHEN kept AND owner_approved_sha = p.ownerApproval.from THEN p.sha ELSE owner_approved_sha END`.
  When kept is false, store the cause for the later lapse:
  `approval = COALESCE(approval,'{}') || {"lapseCause": {from, to: p.sha, codePaths, reason}}`.
- When `p.ownerApproval` is absent (events recorded before this change, replay), keep today's rule (`carries` by
  source). This keeps a rebuild of old events identical.

**Lapse** (finalize.ts):

- `ownerApprovalLapse` returns, in addition, `codePaths`/`reason` from `card.approval.lapseCause` when its `from`
  equals `owner_approved_sha` and its `to` equals `head_sha`; otherwise `reason: 'the code changed after the approval'`
  is left out (today's text).
- `ownerApprovalLapsedEvents` puts them on the `OwnerApprovalLapsed` payload and extends the thread text:
  `… The card is back at the owner approval for the new commit. Code changed: apps/server/src/x.ts, package.json.` or
  `… The changes could not be read, so the approval lapsed: <reason>.`
- `applyFinalizeResult` `headMoved`: unchanged (the server never saw that head; fail closed).
- Projection `OwnerApprovalLapsed`: also merge `approval.lapse = {approvedSha, actualSha, codePaths, reason}`.

**Desk item** (approval.ts `deskQuestion`): for a non-design-gate stage, when `card.approval?.state === 'lapsed'` and
`approval.lapse` is set, append to `doing`: ` The earlier approval of <sha8> lapsed: code changed (<pathListText>).` or
` … lapsed: <reason>.` and put `lapse: {codePaths, reason}` into `data`. (`approvalMerge` merges, so `lapse` survives
`ApprovalRequested`; the desk event is built before that anyway.)

### 5. Docs

- `docs/USER-GUIDE.md`, the **Owner approval** paragraph (~line 1598) and the short lean-team paragraph (~1261): the
  approval is for that commit, except that a later change that touches only tests (E2E specs, unit tests), documentation,
  `CHANGELOG.md` or what's-new entries keeps it and the card thread says "Owner approval kept: …"; test configuration and
  setup, `package.json` and lockfiles, CI workflows, scripts, Dockerfiles and compose files, migrations and anything else
  lapse it and the desk item names the files; a merge of the base branch that brings code from other cards lapses it;
  when the changes cannot be read the approval lapses.
- `packages/shared/src/release/user-guide.ts`: no change (it parses the guide; the help article is generated from the
  Markdown).
- What's-new entry `apps/web/src/whats-new/entries/2026-12-06-owner-approval-kept.md`, `audience: owner`,
  `help: /help/…` pointing at the owner-approval article (builder checks the slug used by the existing entries).

### Files to change

| File | Change |
| --- | --- |
| `packages/shared/src/workflows/non-code-paths.ts` (new) + `workflows/index.ts` | Classifier |
| `packages/shared/test/non-code-paths.test.ts` (new) | Table tests |
| `packages/shared/src/protocol/runner.ts` | `prepare.approvalDiffFrom`, `shift.started.approvalDiff` |
| `packages/shared/src/events/code-v6.ts` | `CardHeadObserved.ownerApproval`, `OwnerApprovalLapsed.codePaths/reason` |
| `apps/runner/src/git/approval-diff.ts` (new), `apps/runner/src/shifts/supervisor.ts` | Compute and send the diff |
| `apps/runner/test/approval-diff.test.ts` (new) | Git temp repo tests |
| `apps/server/src/runner-gateway/brief.ts` | Send `approvalDiffFrom` |
| `apps/server/src/commands/owner-approval-carry.ts` (new) | Decision |
| `apps/server/src/commands/shifts.ts` | `leanHeadEvents` uses the decision, thread line |
| `apps/server/src/projections/code-v6.ts` | Pin by decision, `lapseCause`, `lapse` |
| `apps/server/src/commands/finalize.ts` | Lapse carries paths/reason into payload and text |
| `apps/server/src/commands/approval.ts` | Desk `doing` names the paths |
| `apps/server/test/…` | Carry/lapse tests (extend `code-v6.test.ts` helpers so `runAt` can send `approvalDiff`) |
| `docs/USER-GUIDE.md`, what's-new entry | Docs |

No database migration (the cause lives in the existing `approval` jsonb).

## Acceptance criteria mapping

| Criterion | Where |
| --- | --- |
| Classifier tests: each non-code kind, each always-code kind, both-matching paths (`apps/server/test/global-setup.ts`, `.github/PULL_REQUEST_TEMPLATE.md`, `e2e/playwright.config.ts`, `packages/x/test/package.json`, `docs/x.sql`) → code; project-specific E2E globs (e.g. `qa/flows/**` with globs `['qa/**']`) | `non-code-paths.test.ts` |
| Server: E2E-only, unit-test-only, docs/CHANGELOG-only and mixed moves keep the approval, re-pinned to the new head, exactly one "Owner approval kept" line | `owner-approval-carry` unit tests + a `code-v6.test.ts` flow: approve → Test → tester shift run at SHA2 → Finalize BA shift starts at SHA2 with `approvalDiff` → `owner_approved_sha = SHA2`, no `OwnerApprovalLapsed`, one thread line |
| Server: product file, test config, lockfile, `package.json`, `.github/**`, script, Dockerfile/compose, migration → lapse; Desk item and thread name the path | Same flow with code paths: `OwnerApprovalLapsed.codePaths`, thread text, desk `doing` |
| Same result for every source | Parameterised test over stage `docs` / `finalize` / `merge_review` (conflict) / rebased start |
| Base merge with code lapses; base merge with only non-code keeps | `merge_review` start (source `conflict`) with code paths vs only `*.md` paths |
| Diff not computable → lapse with reason | No `approvalDiff`; `error`; `truncated`; `from`/`to` mismatch |
| GWP-71 case: large/high-risk card, tester E2E edit in Test, straight to Finalize | Flow test above reaches `finalize.execute` (or the merge) without returning to `owner_approval` |
| User guide + what's-new | Docs section above |

## Risks and traps

- **Behaviour change for merge-conflict resolutions.** Today `conflict` (and `rebase`) carry the approval by label.
  With the path rule a resolution that merges base code lapses the approval, so after a Finalize conflict on an
  owner-approved card the owner approves once more before the merge. This is what requirement 5 asks ("the comparison is
  the full diff approved SHA → new head"); it is not an automatic loop (each round needs a new real base change). The
  merge-review stage text "The earlier approvals stand" still holds for review approvals; mention the owner approval in
  the user guide.
- **Old events must replay identically**: the projection uses the new field only when present.
- **Existing tests** that move the head at Docs and expect the approval kept now need an `approvalDiff` in the
  simulated `shift.started` (without one the server fails closed). `code-v6.test.ts` 409-471 and
  `regression-loop.test.ts` must stay green.
- **Renames**: `--no-renames` is required (see Findings).
- **The approved commit can be missing** (rewritten history after a sign-off, another clone): fail closed with the
  reason; do not fetch.
- **Do not touch** `isE2eTestContent` / `e2eTestPathMatcher` (builder guard), the merge gate, who approves, or the
  completion action.
- **UI note (no change asked)**: after a carry the approval view's `stale` flag (`approval.sha !== head_sha`) is true,
  as it already is after a `docs` carry today. A follow-up could show "kept for <sha8>".
- Runner/server versions: both new fields are optional; an older runner leads to a lapse as today.
