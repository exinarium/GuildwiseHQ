# GWP-456: Combined E2E A7 / A7-L2 — configure a merge repository so computeCardDiff works

## Question

Lanes A7 and A7-L2 of the combined E2E suite now fail with `the runner merge repository is not configured`. What do the
specs have to set up so `computeCardDiff` runs the same diff as before, without changing the product?

## Findings

1. **Root cause.** `computeCardDiff` (`apps/runner/src/git/card-diff.ts`) runs inside `withMergeRepo`
   (`apps/runner/src/git/merge-repo.ts`) since d2b0a6f2a (2026-12-02). `openMergeRepo` throws `MergeRepoError('the runner
   merge repository is not configured')` while the module-level root is unset. The runner sets it in
   `apps/runner/src/runner.ts:938` (`setMergeRepoRoot(join(this.paths.root, MERGE_REPO_DIR))`). The benchmark runtime does the same
   (`review/benchmark/runtime.ts:27`), and so does the vitest setup (`apps/runner/test/setup-git.ts`). Nothing under `e2e/` sets
   it, and the specs call `computeCardDiff` in the Playwright worker process, not in a runner host process.

2. **Two specs fail, not one.** The card's acceptance criteria name the tags "A7" and "A7-L2":
   - `[A7-L2]` is in `e2e/combined/specs/a-real-sandbox.spec.ts:225` (`computeCardDiff(cwd, 'main')`).
   - `[A7]` is in `e2e/combined/specs/a-placeholders.spec.ts:119` (`computeCardDiff(worktreeOf('PLH', ref), 'main')`). This
     test also runs in the Playwright process, so it fails with the same error.
   Both are in scope.

3. **A7-L2 also needs the runner's tip store. Setting the merge root alone is not enough.** The A7-L2 repository
   (`<lane root>/repos/P-1`) has **no origin**. For a clone without a remote, `resolveReviewRefsIn` (`review-refs.ts`) uses
   the local base only when `trustedLocalBase` (`local-only.ts:115`) finds that the tip matches the runner's latest
   record in the push-records store (`pushable-tips.ts`, `setTipStore`). With no store, `latestTip` returns null and
   `computeCardDiff` throws `DiffBaseError: the diff base main was not found, or its tip is not one this runner made or
   recorded`. The runner sets the store next to the merge root (`runner.ts:936`:
   `setTipStore(TipStore.forRoot(this.paths.root, …))`), and the vitest setup does the same. Before the D1 / gate-fixes-4
   changes, the diff used the local `main` directly (`baseRef`), so the spec never needed the store.

4. **Reproduced read-only** with a throwaway script in a temp dir that mirrors the A7-L2 repository layout (no-origin repo,
   linked worktree, a WIP commit with `docs/L2.md`, an empty `.bashrc` stub):

   | setup before `computeCardDiff(cwd, 'main')`                                  | result                                                  |
   | ---------------------------------------------------------------------------- | ------------------------------------------------------- |
   | nothing (today's spec)                                                       | `MergeRepoError: the runner merge repository is not configured` |
   | `setMergeRepoRoot(join(root, MERGE_REPO_DIR))` only                          | `DiffBaseError: the diff base main was not found, or its tip is not one this runner made or recorded` |
   | merge root + `setTipStore(TipStore.forRoot(root))`                           | OK, `changedPaths: ['docs/L2.md']`, base `main`         |
   | merge root + store + early `knowClone(repo)` (the clone path, as `seedOnce` does) | `DiffBaseError` (see finding 6)                      |
   | merge root + store + early `knowClone(cwd)` (the worktree path)              | OK                                                      |

   The same check for the A7 shape (a clone with a local bare origin, as `makeRemote` builds it): with no merge root it fails
   with `MergeRepoError`. With **only** the merge root set it gives OK, `changedPaths: ['D.md']`, base `origin/main`. A7
   does not need the tip store, because origin has `main`.

5. **The setup is module state in a reused worker.** The combined config runs one worker that loads the spec files in order
   (`a-placeholders` → `a-real-box` → `a-real-sandbox` → …), and the runner modules are cached across files. So whatever a
   spec sets must be reset to `null` in its `afterAll`. Otherwise a later spec inherits a merge root or store in a folder
   that was already deleted.

6. **Side observation, outside this card.** For a repository with no origin, `ledgerRepoKey` keys the push records by
   `realpath(<path given>)`. A seed made through the clone path (`seedOnce(store, catalog.map(r => r.localPath))` in
   `runner.ts:2330`, or `recordTip(repoPath, …)` in `worktrees.ts`) is therefore not found by `trustedLocalBase(worktree, …)`,
   which looks it up by the worktree path. `knowClone(worktree)` then does nothing, because the clone already has an entry.
   This suggests that a real no-origin project could fail the card diff the same way. It is a product question, so it is
   filed as a backlog suggestion and not handled here. For this card it means: **do not seed with the clone path.** Let
   `trustedLocalBase` seed lazily, which is the product's own path.

7. **Cleanup is already covered.** The A7-L2 lane root is `$AOM_COMBINED_TOOLS/lane2`, inside the
   `~/.aom-combined-tools.XXXXXX` folder that `e2e/scripts/combined.sh` creates and removes on exit. The A7 remote lives under
   `remotesDir('placeholders')` = `$AOM_E2E_DIR/combined/placeholders`, inside the run's `/tmp/aom-combined.XXXXXX`, which is
   removed on success and kept for diagnosis on failure, like every other file of the run. Nothing needs to be deleted by hand.

## Options

| option | verdict |
| ------ | ------- |
| A. Set the merge root (and, for A7-L2, the tip store) in each spec with the runner's own setters, in the spec's temp folder; reset in `afterAll` | **Chosen.** Uses the same functions the runner uses, writes only inside each lane's own folder, and changes no product code. |
| B. Point the specs at a runner host's data dir (`host.home/merge`) | Rejected. The A7 host is a live runner process that uses the same merge repository. `withRepoLock` works only within one process, so the two would race. A7-L2 has no host at all. |
| C. A fallback in `computeCardDiff` or `withMergeRepo` when no root is set | Forbidden by the card, and it would remove the fail-closed design (D1). |
| D. Add an origin to the A7-L2 repository so the tip store is not needed | Rejected. It changes what the lane exercises (`origin/main` instead of the local `main`), and the card asks for the same diff as before. |
| E. A shared helper in `e2e/combined/support/` | Not worth it. The two specs need different setup (A7 has no tip store) and about 5 lines each. |

## Design

All changes are in E2E spec files. There is no product code and no unit test change, so this is a tests-only card: the tester makes
the change in the Test stage.

### `e2e/combined/specs/a-real-sandbox.spec.ts` (`[A7-L2]`)

- Imports:
  ```ts
  import { MERGE_REPO_DIR, setMergeRepoRoot } from '../../../apps/runner/src/git/merge-repo.ts';
  import { setTipStore, TipStore } from '../../../apps/runner/src/git/pushable-tips.ts';
  ```
- Just before `const diff = JSON.stringify(await computeCardDiff(cwd, 'main'));`, after the guard, the auto-commit and their
  assertions, so the Claude session never sees these files:
  ```ts
  // the runner's own push records and private merge repository, in the lane root (as runner.ts sets them for its data dir)
  setTipStore(TipStore.forRoot(root));
  setMergeRepoRoot(join(root, MERGE_REPO_DIR));
  ```
  `root` is the lane root `join(laneRoot, 'lane2')`, which is `paths.root` for this lane (`runnerPaths(root)`), so this is
  exactly `runner.ts:936-938`. Do **not** call `seedOnce`/`knowClone` with the clone path (finding 6).
  `trustedLocalBase(cwd, 'main')` seeds the clone lazily through `knowClone(cwd)`. The session did not move `main`, and no
  writer mark exists, because the spec starts `claude` directly and not through `writerStart`. So the seed records `main`
  at the init commit and the base is trusted.
- In the existing `test.afterAll`, next to `for (const s of fakeServers) s.close();`:
  ```ts
  setMergeRepoRoot(null);
  setTipStore(null);
  ```
- No assertion changes. The placeholder loop on `diff` stays as it is.

### `e2e/combined/specs/a-placeholders.spec.ts` (`[A7]`)

- Imports: `MERGE_REPO_DIR, setMergeRepoRoot` from `../../../apps/runner/src/git/merge-repo.ts`, and `remotesDir` from
  `../fixtures/remotes.ts`, which is already imported from for `git, makeRemote, pushToMain, type Remote`.
- In the `[A7] the architect hands over…` test, just before `computeCardDiff(worktreeOf('PLH', ref), 'main')`:
  ```ts
  // the runner's private merge repository, in this spec's remote folder (not the host's: a live runner uses that one)
  setMergeRepoRoot(join(remotesDir('placeholders'), MERGE_REPO_DIR));
  ```
  No tip store is needed: origin has `main` (finding 4).
- In the existing `test.afterAll`, add `setMergeRepoRoot(null);`, before or after `await host?.stop();`.
- No assertion changes.

### Unchanged

- `withMergeRepo`, `openMergeRepo`, `computeCardDiff`, `resolveReviewRefsIn`, `trustedLocalBase`: no change.
- `playwright.combined.config.ts`, `e2e/support/env.ts`, `combined.sh`: no change. The A10 browsers are GWP-457.

## Risks

- **Forgetting the tip store in A7-L2.** The lane would then fail with a `DiffBaseError` and not the old error. This is
  the main trap.
- **Seeding with the clone path.** This also gives a `DiffBaseError` (finding 6).
- **Module state leaking to later spec files.** Both `afterAll` hooks must reset to `null`.
- **A7 and the live host.** The test's merge repository is separate from the host's (`host.home/merge`). It only fetches
  from the shared clone (upload-pack, read-only on the clone), so the host's state is untouched.
- **A7-L2 skips** on hosts without `claude`, bwrap or `AOM_COMBINED_TOOLS`. The setters sit after the skip, so nothing changes
  on such hosts. The `afterAll` reset to `null` is harmless when nothing was set.

## Acceptance criteria → design

| criterion | how it is met |
| --------- | ------------- |
| `pnpm -C e2e combined` passes A7 and A7-L2 on Linux with bubblewrap | merge root (A7, A7-L2) + tip store (A7-L2), shown working in the read-only reproduction (finding 4) |
| The 'merge repository is not configured' text is gone | `openMergeRepo` sees a root |
| Same assertions, none removed or loosened | only setup lines and `afterAll` resets are added |
| Merge repository under the spec's temp dir, nothing in the real runner home, merge folder or other repos | A7-L2: `<AOM_COMBINED_TOOLS>/lane2/merge` (+ `pushable-tips.json` there). A7: `<AOM_E2E_DIR>/combined/placeholders/merge`. Both are removed by `combined.sh` |
| `withMergeRepo` still fails when nothing is configured | no product change. Covered by `apps/runner/test/merge-repo.test.ts` (`setMergeRepoRoot(null)` case, line ~159) |
| Other lanes of a-real-sandbox keep their results | only the A7-L2 test body and the file's `afterAll` change. The credential-guard lanes do not touch git |

## Verification (test plan)

1. On devbox (bubblewrap): `pnpm -C e2e combined`. A7 and A7-L2 pass, and neither the merge error nor a `DiffBaseError`
   appears in the output.
2. The other lanes of `a-real-sandbox.spec.ts` and `a-placeholders.spec.ts` (A8) give the same result as before.
3. After the run, `ls ~/.aom-combined-tools.*` shows nothing left behind. No `merge/` folder appears in the real runner data dir.
4. `pnpm -C apps/runner exec vitest run test/merge-repo.test.ts test/card-diff.test.ts test/review-refs.test.ts`.
5. Typecheck the e2e package (`pnpm -C e2e exec tsc --noEmit`, or the package's typecheck script).

## Addendum: build stage (typecheck blocker in packages/shared)

The spec change is done and committed on this branch (`6ca3f67a8`, `a-placeholders.spec.ts` and `a-real-sandbox.spec.ts`).
The handoff typecheck refuses it because of an error that is already on `development` and is not caused by this change:

```
src/index.ts(73,1): error TS2308: Module './ceo/index.ts' has already exported a member named 'InvolvementKind'.
```

Cause: `packages/shared/src/public-api/never.ts:21` declares its own `type InvolvementKind` (6 kinds), and
`packages/shared/src/ceo/involvement-schema.ts:32-33` exports `InvolvementKind` as a zod enum and type (11 kinds, a
superset of the 6). `src/index.ts` re-exports both modules with `export *`, so the name is ambiguous. Reproduced with
`pnpm -C packages/shared typecheck` on this branch and confirmed the same `never.ts` is on origin `development`.

### Fix (product code, one file)

In `packages/shared/src/public-api/never.ts`, delete the local `InvolvementKind` union and import the canonical type:

```ts
import type { InvolvementKind } from '../ceo/involvement-schema.ts';
```

- No import cycle: `involvement-schema.ts` imports only `zod`, and `never.ts` already imports `../ceo/policy.ts`.
- `OWNER_DECISION_KINDS` keeps its six literals; they are all members of the wider type, so it still typechecks and the
  never-list behaviour is unchanged (`involvementKindOfDesk` still returns only `recipe_approval` or `null`).
- The only external caller of `KeyDeskFacts.ownerKeeps` is `apps/server/src/commands/org-key-actions.ts:84`
  (`ownerKeeps: () => true`), which accepts the wider parameter type.
- Rejected: renaming the local type (e.g. `KeyInvolvementKind`). It would keep two diverging lists of the same concept.

### Builder rules for this card

- Do not edit the E2E specs; commit `6ca3f67a8` stays as it is.
- Check: `pnpm -C packages/shared typecheck`, `pnpm -r --no-bail --if-present typecheck`, the shared unit tests
  (`packages/shared/test/ceo-involvement.test.ts`, `packages/shared/test/public-api-never.test.ts`) and the server tests
  that use the gate (`apps/server/test/org-api-writes.test.ts`, `apps/server/test/involvement-*.test.ts`).
- The E2E checks in the verification list above remain for the tester.
