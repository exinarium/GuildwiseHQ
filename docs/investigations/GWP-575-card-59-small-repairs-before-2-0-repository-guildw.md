# GWP-575: Small repairs before 2.0 (design)

Repository: GuildwiseHQ, target branch `development`. Design base: `5c516527d`.
Four independent repairs, one commit each. Repairs 1–3 are builder work. Repair 4 changes only E2E specs, so it is
recorded for the tester (`aom e2e-change`, already done) and the builder does not touch it.

| # | Area | Who | Commit message (suggested) |
|---|---|---|---|
| 1 | apps/runner: reviewer shell in the PR review checkout | builder | Make the PR review checkout carry `.git/info/exclude` before it turns read-only |
| 2 | apps/server: release and archived backlog triage end states | builder | End a failing or orphaned backlog triage run of any kind as failed or cancelled |
| 3 | apps/web: What's new 2026-12-22 DevOps entry | builder | Correct the opencode line of the 2026-12-22 DevOps What's new entry |
| 4 | e2e: project keys of public-api-cards / public-api-read | tester | Give the public API card and read specs their own project keys |

---

## 1. Reviewer shell: `bwrap: Can't create file at …/checkout/.git/info/exclude`

### Question

In the GWP-510 PR review run, 13–18 Bash calls per run failed with
`bwrap: Can't create file at …/checkout/.git/info/exclude: Read-only file system`
(`docs/benchmarks/review-remeasure/GWP-510/report.md`, section "Reviewer shell"). Why does the sandbox need that path,
and how can it work without making the checkout writable?

### Findings

1. **The path is a bwrap mount point.** "Can't create file at <path>" is what bwrap prints when the destination of a
   bind does not exist and it tries to create it as a mount point. The same thing happened before with `.gitconfig`,
   `node_modules` and `.git/modules`. The runner fixed each of those by creating the name before the tree loses its write
   bit (`apps/runner/src/adapters/sandbox-placeholders.ts`, `createSandboxPlaceholders`, called from
   `createReviewCheckout` in `apps/runner/src/review/review-checkout.ts:148`).
   Claude Code's scrub mode keeps its own stub names out of `git status` through `info/exclude` (see
   `SCRUB_EXCLUDE_HEADER` in `apps/runner/src/sandbox/scratch-git.ts`). In a repository whose `.git` is a directory, its
   sandbox binds over `.git/info/exclude`.
2. **The PR review checkout has no `.git/info` at all.** `createReviewCheckout` builds the standalone repository with
   `git init -q --template= checkout` (`review-checkout.ts:124`). With an empty template, git creates only `HEAD`,
   `config`, `refs/` and `objects/`. I checked this with git in my scratch folder. So `.git/info/` and
   `.git/info/exclude` do not exist. A normal `git init` or clone copies them from the default template.
3. **That is why the earlier real-sandbox test passed.** `apps/runner/test/claude-sandbox-real.test.ts` ("reviewer with
   the scrub on in a checkout that is read-only on disk") builds its repository with a plain `git init -q -b main`, so
   `.git/info/exclude` already exists and bwrap only binds over it. The test never reproduced the template-less checkout
   the runner really makes. `review-checkout-scrub-dirs.test.ts` uses the real `createReviewCheckout`, but it does not
   start a sandbox and does not check `.git/info`.
4. **Why only some calls fail.** The GWP-510 `transcript.jsonl` files are on the owner's devbox (results folder
   `benchmarks/review-defects/results/review-remeasure-20261223T134730Z`, git-ignored). They are not in the repository
   or in any folder I can read, so I could not list the failing commands myself. The report says they are mostly
   caller searches and test runs (`cross-01`, `cross-03`, `clean-03`), and that the other calls in the same sample
   worked. So Claude Code adds the `info/exclude` bind for some commands only, not at shell start-up. The exact trigger
   does not change the fix: whatever command adds the bind, the destination must already exist. The builder's real test
   (below) runs a caller search (`git grep`) and `git status` as well as `ls`, so it covers the reported kinds.
5. `ensureReadOnlyCheckout` / `ReadOnlyCheckout` in `git/worktrees.ts` is the read-only checkout of the board's
   Review stage. It is a linked worktree, whose `.git` is a file, so Claude Code does not mount inside it there. It is
   not affected, and nothing changes in `worktrees.ts`, `reviewer-sandbox.ts` or `sandbox/sandbox.ts`.

### Options

| | Mechanism | Read-only kept | Verdict |
|---|---|---|---|
| A | `createSandboxPlaceholders` also makes `.git/info/` and an empty `.git/info/exclude` when they are missing, in a `.git` **directory**. It runs before `setTreeWritable(checkout, false)`, so both lose their write bit with the rest of the tree. | yes: the file and folder are created by the runner and then made read-only; bwrap binds over an existing name | **recommended** |
| B | Only `createReviewCheckout` writes `.git/info/exclude` after `git init --template=` | yes | works, but splits the list of mount points across two files; the real-binary tests use `createSandboxPlaceholders`, not `createReviewCheckout` |
| C | `git init` with the default template | yes | pulls in the sample hooks and `description`; GWP-196 chose an empty template on purpose (no hooks) |
| D | Deny or drop the bind in the generated sandbox settings | n/a | the bind belongs to Claude Code, not to the runner's settings; not controllable |

### Design (option A)

`apps/runner/src/adapters/sandbox-placeholders.ts`:

- Document the new mount point next to `SANDBOX_PROTECTED_GIT_FILES`. Name the failure
  (`bwrap: Can't create file at <checkout>/.git/info/exclude: Read-only file system`) and the cause: a template-less
  `git init` has no `info/`.
- Add `export const SANDBOX_PROTECTED_GIT_INFO_FILES = [join('info', 'exclude')] as const;` (or a single constant),
  so tests can import it like the other lists.
- In the `if (isDir(gitDir))` branch, **before** the files loop:

```ts
// a template-less `git init` (the PR review checkout) has no info/: the sandbox binds over info/exclude
if (!throughLink(gitDir, 'info')) {
  makeDir(join(gitDir, 'info'));
  for (const n of SANDBOX_PROTECTED_GIT_INFO_FILES) makeFile(join(gitDir, n));
}
```

  `makeDir` and `makeFile` are the existing helpers: they create a name only when it is missing (`'wx'`, never over an
  existing name or a dangling link), they record what they made, and the returned cleanup removes only the empty file
  and the empty folder (files first, then folders deepest first, as today). An existing `info/exclude` (any normal
  repository, including the real-test fixtures) is never touched or removed.
- An empty `exclude` is valid for git (no extra ignore rules). It is a 0444 file like the other stubs.

`apps/runner/src/review/review-checkout.ts`: no code change. The call order there (placeholders, then
`setTreeWritable(checkout, false)`) already makes the new folder and file read-only. Only update the comment at line
146 to name `.git/info/exclude` with the other mount points.

Read-only and symlink guarantees (GWP-196, GWP-222): unchanged. The `.git` folder is made by the runner itself (it is
never a PR path, so no PR symlink can be in it), and `throughLink` is checked anyway. Nothing about the reviewer token,
the settings or the deny lists changes.

### Tests (repair 1)

1. `apps/runner/test/review-checkout-scrub-dirs.test.ts` (runs everywhere, no bwrap needed; real `createReviewCheckout`).
   Extend the existing case:
   - `.git/info` is a directory, not a symlink, and `mode & 0o222 === 0`.
   - `.git/info/exclude` is a regular empty file with `mode & 0o222 === 0`.
   - `writeFileSync(join(co.path, '.git', 'info', 'exclude'), 'x')` and
     `writeFileSync(join(co.path, '.git', 'info', 'x'), 'x')` throw `EACCES`.
   - The existing working-tree and `.git` write checks stay. `git status --porcelain` shows no `M`/`D`/`A` entries, and
     `git rev-parse HEAD` still works.
   **(AC 1b: the checkout stays read-only.)**
2. `apps/runner/test/sandbox-placeholders.test.ts`:
   - A standalone repository made with `git init --template=`: `createSandboxPlaceholders` creates `.git/info/` and an
     empty `.git/info/exclude`, and the cleanup removes both.
   - A repository with a real `info/exclude` (default template, non-empty): the file's content is unchanged and it is
     still there after cleanup.
   - `.git/info` is a symbolic link to a folder outside: nothing is created through it.
   - A linked worktree (`.git` is a file): no `info` is created (unchanged behaviour).
3. `apps/runner/test/claude-sandbox-real.test.ts` (real Claude Code + bwrap; skipped where they are missing):
   - Add a `templateless?: boolean` option to `runBashAs`. It inits the fixture with `git init -q --template= -b main`
     instead of the plain `git init`, so the fixture matches `createReviewCheckout`.
   - New case: "reviewer with the scrub on in a template-less checkout read-only on disk (PR review): caller search and
     status work". Use `{ scrub: true, readOnlyOnDisk: true, templateless: true }`, with one plain command per call (the
     reviewer's permission rules refuse compound writes): `git grep -n init -- . ; echo PROBE-GREP`, `git status --short;
     echo PROBE-STATUS` and `ls -a; echo PROBE-LS`. For each, expect no `Can't create file`, no `Can't mkdir`, no
     `has been denied`, and the PROBE marker in the output. Reuse the existing `git tag PROBE-write` write probe on the
     same options: expect it to fail with `Read-only file system|Permission denied|cannot lock|unable to`, and `git tag
     --list` stays empty. **(AC 1a and 1b against the real sandbox.)**
   - The red-then-green proof is `AOM_REAL_NOFIX=1` (no placeholders), or the test run on the base commit. It should show
     the `.git/info/exclude` error.
   - The builder sandbox cannot run bwrap (ledger 5f2001c0). If the case is skipped there, say so in the handoff. Ask for
     a devbox run of `npx vitest run test/claude-sandbox-real.test.ts -t 'template-less'` (and the same with the base
     file of `sandbox-placeholders.ts`), as was done for GWP-496 (ledger f6d18744). The unit tests in 1 and 2 are the
     tests that always run.
4. Regression: run all of `sandbox-placeholders.test.ts`, `review-checkout-scrub-dirs.test.ts`, the
   `review-checkout*` and `symlink-guard*` tests, and `scratch-git.test.ts`.

Manual check (test plan): a PR review benchmark smoke after merge. Its `transcript.jsonl` should have no
`Read-only file system` bwrap lines. Grep `transcript.jsonl`, not `events.jsonl`.

---

## 2. Backlog triage: release triage that throws, and runs on archived projects

### Question

(a) A release triage that throws ends the organization's operator pass and is retried on every pass. (b) A triage run
whose project is archived never ends. Give both an end state with the GWP-540 mechanism.

### Findings

- `carryOut` (`apps/server/src/ceo/operator.ts:492-516`) catches a throw from `runBacklogTriage`, but for any trigger
  other than `sweep` it rethrows (`if (f.triage.trigger !== 'sweep') throw err;`). The throw leaves `operatorPass`, so
  later findings and `closeCleared` are skipped. It is only caught in the operator step ("operator pass failed"). The
  run row stays open (`completed_at IS NULL`), so `detectTriageNeeds` lists it on every pass, which retries it every
  time. GWP-540 left this on purpose (its report, "Follow-up").
- `runBacklogTriage` (`apps/server/src/ceo/backlog-triage.ts:373-379`) ends a run on a project that is no longer
  `active` with `endTriageRun(…, 'cancelled')`, but only for `trigger === 'sweep'`. The open-run query in
  `detectTriageNeeds` (lines 85-92) does not filter on project status. So an open release (or asked) run of an
  archived project is listed and carried out on every pass. Its acts fail or do nothing on the archived project, so it
  never completes.
- `endTriageRun` (lines 172-187) upserts the run row with `completed_at` and `counts.ended`. Its INSERT branch, used when
  the throw came before the run row existed, does not write `release_label` or `release_at`. For a sweep that does not
  matter. For a release run it does. The release detection skips a release only when
  `max(release_at) of the project's release runs >= the release time` (lines 114 and 124). A release run ended through
  the INSERT branch would have `release_at = NULL`, so the same release is detected again on the next pass, with the
  same `release:<ship id>` key. `runBacklogTriage` then does `INSERT … ON CONFLICT DO NOTHING` on the completed row and
  triages again: a retry. So `endTriageRun` must write `release_label` and `release_at` too.
- `trigger: 'asked'` exists in the type and the CHECK constraint, but no production code creates it (only tests). It
  has the same rethrow and the same archived gap.
- The operator log already records the error: the sweep branch returns a row with `outcome: 'failed'` and
  `why: err.message` (first 300 characters), and logs `ctx.log.error`. In `operatorPass`, an open row with outcome
  `failed` is not carried out again while the key is still found, and `closeCleared` closes it once the run is no longer
  listed.

### Design

Reuse GWP-540 exactly: drop the sweep-only guards. There is no new state, column or migration.

`apps/server/src/ceo/operator.ts`, `carryOut`, triage branch:

```ts
} catch (err) {
  // A triage run that stops on an error ends as failed, whatever started it: the rest of this pass goes on and the run
  // is not tried again (a sweep frees the organization's sweep slot for a later pass).
  const what = f.triage.trigger === 'sweep' ? 'backlog sweep' : 'backlog triage';
  ctx.log.error({ err, orgId: ceo.orgId, runKey: f.triage.runKey, trigger: f.triage.trigger }, `${what} failed`);
  await endTriageRun(ctx.pool, f.triage, level, 'failed', now);
  return {
    ...base,
    verdict: 'act',
    outcome: 'failed',
    did:
      f.triage.trigger === 'sweep'
        ? 'Started a backlog sweep; it stopped on an error'   // unchanged text
        : f.triage.trigger === 'release'
          ? 'Started the backlog triage after a release; it stopped on an error'
          : 'Started a backlog triage; it stopped on an error',
    why: (err as Error).message?.slice(0, 300),
  };
}
```

Keep the sweep's log message and `did` text exactly as they are, because existing tests and the operator line read
them.

`apps/server/src/ceo/backlog-triage.ts`:

- `runBacklogTriage`: drop `run.trigger === 'sweep' &&` from the "project no longer active" check, so it applies to
  every trigger. The sweep text stays. Others get
  `'Stopped the backlog triage: the project is no longer active.'`. The result is `complete: true`, so the log row is
  `acted`, as for the sweep today.
- `endTriageRun`: also write `release_label` and `release_at` from the run. Update the doc comment from "Ends a sweep"
  to "Ends a triage run", and explain that `release_at` is what stops a release from being detected again:

```ts
`INSERT INTO backlog_triage_runs (run_key, org_id, project_id, trigger, release_label, release_at, level, started_at,
                                  completed_at, counts)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,jsonb_build_object('ended',$9::text))
 ON CONFLICT (run_key) DO UPDATE SET completed_at=EXCLUDED.completed_at,
   counts = backlog_triage_runs.counts || EXCLUDED.counts`,
[run.runKey, run.orgId, run.projectId, run.trigger, run.releaseLabel ?? null, run.releaseAt ?? null, level, now, ended]
```

  On a conflict the existing row keeps its own label and time. They came from the same `TriageRunInput`.
- The top-of-file comment and the `detectTriageNeeds` comment ("an open sweep holds the slot until it completes, fails
  or is cancelled") stay true. You may add one line saying that a run of any trigger ends as failed or cancelled.

Not changed: a successful release triage or sweep (same code path, same texts, same counts), the sweep slot rule, the
detection queries, `packages/shared/src/backlog/triage.ts` (no new state is needed), and the operator log schema.

Why "cancelled" for archived and "failed" for throws: that is what GWP-540 chose for the sweep, and the card asks for
consistency.

### Tests (repair 2)

Add a describe block to `apps/server/test/ceo-operator-sweep-queue.test.ts` (it already has the world, the `pass()`
helper, the `failOn` mock of `triageVerdict` and the `release_ships` insert), or add a new file
`ceo-operator-release-triage-end.test.ts` that copies that set-up. Do **not** mock `backlog-triage.ts` (it has an
import cycle with `operator.ts`, see the GWP-540 report). Use a project key the file does not use yet, and keep each
project small (below the 15-item sweep threshold) so no sweep gets in the way.

1. **Release triage that throws** (AC 2a):
   - Projects REA and REB, 2 open items each. Tag a release on REA, then `pass(31)`: its `release:<ship>` run
     completes. Reopen it with the existing `reopen` helper (the open-run list comes first in `detectTriageNeeds`). Add
     one open item to REA whose title is in `failOn`. Tag a release on REB.
   - `pass()`: REA's run has `completed_at` set and `counts.ended === 'failed'`. Its operator-log row for
     `backlog:release:<ship>` has `outcome 'failed'` and `why` containing `verdict failed` (the error is recorded).
     **On the same pass**, REB's `release:<ship>` run exists and is completed (the pass went on after the failure;
     REA's open run was handled before REB's new one).
   - Two or three more passes with `failOn` still set: REA's run row is unchanged (same `completed_at`, still one row for
     that key), there is no new operator-log row for the key, and `detectTriageNeeds` no longer lists
     `release:<ship>` (not retried).
2. **Throw before the run row exists** (part of AC 2a, the `release_at` fix): call `endTriageRun` directly with a
   release `TriageRunInput` whose key has no row yet, with `releaseAt` set to the ship time. Then `detectTriageNeeds`
   does not return a release need for that ship, and the row has `release_at` and `release_label` set. Without the
   change, this test returns the need again.
3. **Archived project** (AC 2b): a release run on project REC, reopened as above. Then
   `UPDATE projects SET status='archived'`. Then `pass()`: the run has `completed_at` set and
   `counts.ended === 'cancelled'`. Two more passes: still one row, the same `completed_at`, and `detectTriageNeeds` no
   longer lists it. Optionally, do the same with `trigger: 'asked'` through `runBacklogTriage` directly, as in
   `ceo-operator-backlog.test.ts`.
4. Regression: run `ceo-operator-sweep-queue.test.ts` (the sweep failed/cancelled texts and counts are unchanged),
   `ceo-operator-backlog.test.ts`, `backlog-triage-cutoff.test.ts` and `ceo-operator.test.ts`. These are server
   integration tests on the test database, as the existing files are. Run them file by file with a hang limit.

Callers checked: `endTriageRun` is used only in `operator.ts` and `backlog-triage.ts`. `runBacklogTriage` is used only
by `carryOut` and `ceo-operator-backlog.test.ts`. `backlog_triage_runs` is read only in `backlog-triage.ts`, in
`triageEntriesOfPeriod` (reads `counts`, so the extra columns do no harm) and in the tests.

---

## 3. What's new: the 2026-12-22 DevOps entry

### Findings

- The entry is `apps/web/src/whats-new/entries/2026-12-22-devops-runtime-refusals.md`. Its opencode bullet says work
  outside the inner box is refused for the approval ceiling, and read-only scans are refused for all three guarantees.
- Current behaviour (`packages/shared/src/models/runtimes.ts`, `devopsWorkProblem`): for opencode, outer-box work (an
  approved job, a request to leave the box) runs through the runner's guard shell (GWP-518, lifted in GWP-519, merge
  `f5dba97cb`). It is refused only where the guard shell cannot start on that computer. Read-only scans run in the
  inner box with the guard shell (GWP-563, entry 2026-12-23 "…read-only scans…"). Release prep is still refused for
  the approval ceiling.
- The entry's title ("DevOps on opencode and on a Claude Code gateway", 47 characters) is fine and stays.
- **The What's new test fails on base today.** The title of `2026-12-23-devops-opencode-scans.md`, "DevOps on opencode can
  now run read-only scans in the safety box", is **64** characters, and `whats-new.test.tsx:72` allows at most 60. I
  ran `pnpm --dir apps/web exec vitest run src/test/whats-new.test.tsx`: 1 failed, 8 passed. This is the only title
  over 60. I asked the manager (non-blocking) whether this card shortens that one title or GWP-572 does. See "Open
  point" below.

### Design

Change only the opencode bullet of `2026-12-22-devops-runtime-refusals.md`. Suggested text:

```md
- **opencode:** work outside the inner box (an approved job, a request asking to leave the box) now runs through the runner's guard shell, which checks and logs each command against the three guarantees; it is refused only on a computer where the guard shell cannot start. Read-only repository scans run in the safety box too (see "DevOps on opencode runs read-only scans in the safety box"). Release prep is still refused for the approval ceiling.
```

If the manager leaves the 2026-12-23 title as it is, quote it exactly in the "see" reference, or drop the reference
sentence's quote. Leave the intro paragraph and the other bullets as they are.

Test: `pnpm --dir apps/web exec vitest run src/test/whats-new.test.tsx`. Also grep the entry: no "refused" next to
"outside the inner box", and "guard shell" is present.

**Open point (AC 3, "existing tests pass").** Unless the manager decides otherwise, the default is the option my
question recommends: in the same commit, the builder shortens only the title of `2026-12-23-devops-opencode-scans.md` to "DevOps
on opencode runs read-only scans in the safety box" (57 characters). The body stays the same. Otherwise the test stays
red on this card. If GWP-572 has already fixed that title when this card is built (check `development` first), do
nothing there. If the manager says GWP-572 owns it, leave it alone and name the pre-existing failure in the handoff.

---

## 4. E2E: shared project keys

### Findings

All three public API specs log in as the same `ADMIN`, so they share one organization. Project keys are unique per
organization, and Playwright runs `workers: 1`, `fullyParallel: false` in one database.

| Spec | Keys today |
|---|---|
| `public-api-cards.spec.ts:52,55` | `PAW`, `PAX` |
| `public-api-read.spec.ts:28,356` | `PAR`, `PAX` |
| `public-api-writes.spec.ts:20,103` | `PAW`, `PAX` |

So `PAX` collides three ways, and `PAW` collides between cards and writes. That breaks the card's "not used by another
spec". No spec asserts a ref built from these keys (`PAW-`, `PAX-`). The repositories `paw-repo`/`pax-repo` are only
names.

### Design (tester, recorded with `aom e2e-change`)

- `public-api-cards.spec.ts`: `PAW` → `PCW`, `PAX` → `PCX`. Optionally rename the repos to `pcw-repo`/`pcx-repo`.
- `public-api-read.spec.ts:356`: `PAX` → `PRX`.
- `public-api-writes.spec.ts`: unchanged. `PAW` and `PAX` are then its own.
- I checked that `PCW`, `PCX` and `PRX` are used nowhere in `e2e/`.
- Check: run the three public API specs in one Playwright run.

---

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| R1: a Bash call succeeds in the read-only review checkout, no `.git/info/exclude` error | §1 design (placeholders make `.git/info/exclude` before the tree turns read-only); real test 1.3 (`templateless` case), unit tests 1.1/1.2 |
| R1: still no write into the tree or `.git` | test 1.1 (EACCES on tree, `.git`, `.git/info`, `.git/info/exclude`); real test 1.3 write probe |
| R2: a release triage that throws ends failed, the error is recorded, the pass goes on, no retry | §2 `carryOut` change and `endTriageRun` release columns; tests 2.1, 2.2 |
| R2: a run on an archived project ends and is not picked up again | §2 `runBacklogTriage` check for every trigger; test 2.3 |
| R3: the entry is corrected, mentions the guard shell, titles ≤ 60, tests pass | §3; `whats-new.test.tsx` (see the open point on the 2026-12-23 title) |
| R4: own keys, both specs pass in one run | §4, `aom e2e-change` recorded for the tester |
| One commit per repair | the table at the top; repair 4 is the tester's commit |
| Backlog items released with this card | no new card; the runner releases 9ec73c7b, ae610a6c, 13f63757, 13a7f3b2 with the card |

## Risks

- **Claude Code may want another missing name in a template-less `.git`.** The real test with `templateless: true`
  would show it. Add any such name to the same list the same way, and never make anything writable.
- **The real-binary test cannot run in the builder sandbox.** The unit tests always run. Ask for a devbox run for
  the real case, as for GWP-496.
- **Repair 2 changes the release path that GWP-540 kept on purpose.** This card asks for it, and only the error and
  archived paths change. The successful paths and texts are unchanged.
- **Repair 3 overlaps GWP-572** (same group) on the What's new files. Keep the diff to the one bullet (and the one
  title, if the manager agrees).

## Follow-ups

None new. The four backlog items are covered here.
