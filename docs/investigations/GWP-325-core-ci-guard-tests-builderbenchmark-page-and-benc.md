# GWP-325: guard tests for the Builder Benchmark page and the benchmark staging push

## Question

Core CI on `development` (d07af1cc1) fails two guard tests:

1. `apps/web/src/test/video-screens.test.ts` › "puts every page in a video, in planned or in exclude"
2. `apps/runner/test/private-pushes.test.ts` › "no file other than the listed ones passes a quoted push to git"

How do we make both pass by registering the new files, without weakening either guard?

## Findings

Both failures show up locally on the base commit, and each has exactly one cause:

- Web: `AssertionError: apps/web/src/pages/BuilderBenchmark.tsx: expected false to be true`. The page is routed at
  `/costs/benchmark` (`apps/web/src/router.tsx:207`). It is not listed in any video, `planned` entry or `exclude` entry
  in `e2e/video/screens.json`.
- Runner: `expected [ 'review/benchmark/stage.ts' ] to deeply equal []`. A grep with the guard's own `PUSH_ARGV` regex
  over `apps/runner/src` finds no other unlisted file.

### Is the push in `stage.ts` local only?

Yes. There is one push, at `apps/runner/src/review/benchmark/stage.ts:82`:

```ts
const host = join(dir, 'host.git');           // dir = join(root, opaque), the case folder under stageRoot(dataRoot, …)
mkdirSync(host);
await setGit(host, ['init', '--bare', '-q']); // created right here, empty
await setGit(seed, ['push', '-q', host, 'main:refs/heads/main', 'pr:refs/pull/1/head']);
```

- The push target is an absolute filesystem path to a bare repository that the same function creates a few lines
  earlier. It is not a remote name or a URL.
- `setGit` is `git` from `benchmarks/review-defects/src/materialise.ts:20`. It passes `args` through unchanged and adds
  only `-c user.*`, `commit.gpgsign=false`, `core.hooksPath=/dev/null`, `core.autocrlf=false` and
  `init.defaultBranch=main`. It runs with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`, so no global or
  system `url.*.insteadOf` can rewrite the target, and hooks are off.
- `seed` is created by `materialiseCase` (`git init`, `add`, `commit`, `apply`). It never adds a remote or a local
  config entry, so `seed` has no remote at all.
- The later `clone` (line 84) clones from `host`, so its `origin` is the same local bare repository.

So option (a) from the card applies: add the file to the allow-list.

### Video map options

| Option | Effect | Verdict |
|---|---|---|
| `exclude` | The page never asks for a video. There is precedent for non-auth pages (`WorkstationDevopsLog.tsx`, `CopyAccess.tsx`). | **Chosen.** Smallest change; the card accepts it. |
| `planned` (new slug) | Release prep would ask for a video that nobody has planned in VIDEO-PLAN.md. | No. It invents a plan entry. |
| Add to the `costs` video `files` | Every change to the benchmark page would re-render the Costs video, which does not show the page. | No. |

The `exclude` schema is a plain array of globs (`VideoScreenMapSchema`, `packages/shared/src/release/docs-prep-videos.ts`).
It has no field for a reason, and JSON allows no comments, so the reason goes in the PR description.

## Recommendation / design

Two edits. Nothing else changes.

1. `e2e/video/screens.json`: add one line at the end of the `exclude` array, after `CopyAccess.tsx`:

   ```json
       "apps/web/src/pages/WorkstationDevopsLog.tsx",
       "apps/web/src/pages/CopyAccess.tsx",
       "apps/web/src/pages/BuilderBenchmark.tsx"
     ],
   ```

   PR description reason: the Builder Benchmark is an internal analytics/report page under Costs and is not covered by
   the product video yet.

2. `apps/runner/test/private-pushes.test.ts`: add one entry at the end of the `ALLOWED` object, after
   `shifts/supervisor.ts`, in the same style:

   ```ts
       'shifts/supervisor.ts': 'the broker op name and plan; the push goes through brokerPushFromPrivate',
       'review/benchmark/stage.ts':
         "the benchmark staging: pushes a case only to its own local host.git (a bare repository it creates), never to a forge or project remote",
     };
   ```

   Do not change `PUSH_ARGV`, the walk or the assertions. Do not add wildcards or directory keys.

Biome formatting: the `ALLOWED` value fits the existing wrapped style (key on one line, string on the next). Run the
formatter check on the touched files.

## Risks

- None functional. Neither edit changes product code.
- If someone later changes `stage.ts` to push to a remote, the entry would hide it. The reason text records the local-only
  rule, so a reviewer can see when the entry is no longer true.
- Formatting: `biome check` may want the long string wrapped differently. Follow the formatter's output.

## Acceptance criteria mapping

| Criterion | Covered by |
|---|---|
| video-screens test passes | Edit 1 (exclude entry) |
| private-pushes test passes | Edit 2 (ALLOWED entry) |
| Builder confirmed the push is local only and says so in the PR | Findings above. Repeat the check and quote it in the PR description. |
| No other test changes | Only the ALLOWED entry is added to a test file; the guard logic is untouched |
| Core CI green, no new failures | Run both test files, `private-pushes-ops.test.ts`, then the full `apps/web` and `apps/runner` unit suites |
