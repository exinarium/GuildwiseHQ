# GWP-572: core CI is red on development, fix the tests that fail every time

Base: `development` at 2fc173b8d (the commit of CI run 51384160547).

## Question

Three CI jobs fail on every run: Runner tests, Shared and web tests, and Server tests (Postgres 18). For each failure,
find the cause and design a fix that keeps every test at the same strength or stronger: no skip, no removal, no longer
timeout, no wider allow-list. Item 5 must build on GWP-560's version of `bedrock-box-guard-real.test.ts`. The
`gate-fixes-3-units` failure is fixed here only if GWP-571 has not merged.

## Summary

| # | Job | Failure | Confirmed cause | Fix (where) |
|---|-----|---------|-----------------|-------------|
| 1 | Shared and web | `whats-new.test.tsx`: a title over 60 characters | `2026-12-23-devops-opencode-scans.md` has a 64-character title | Shorten the title (entry file only) |
| 2 | Runner | `workstation-override.test.ts`: 2 cases | GWP-522 put `vertex` in `DEVOPS_BOX_BACKENDS`. Since then every backend id is carried, so `backendRoleProblem` refuses no real backend | Update the expectations. Prove the real refusals that remain (test only) |
| 3 | Runner | `runner-bundle-inputs.test.ts`: the `aom-runner` build reads `benchmarks/review-defects/src/*` | `runner.ts` imports `sweepCheckoutRoots` from `review/benchmark/card-stage.ts`, which imports `set.ts`, which re-exports the benchmark sources (commit 574b58761) | Move the checkout-root helpers into a module with no `set.ts` import (source) |
| 4 | Server | `runner-gateway.test.ts` (3), `member-removal.test.ts` (4): no `shift.report.result` | The tests start shifts at an invalid head (`'abc123'`, `'abc'`). Since 22e02d8f4 the fake runner copies that head into `shift.report.headSha`, and the protocol requires 7 to 64 characters. The gateway drops the whole frame | Start those shifts at a valid head (tests only). The server check stays |
| 5 | Runner | `bedrock-box-guard-real.test.ts` inner and outer: time out after 180 s on CI | The stand-in reads the full content of everything under `/` in the box. That includes the host's `/usr`, which on the GitHub `ubuntu-24.04` image holds tens of GB of preinstalled SDKs, read from a cold disk | Run-unique sentinels. Walk every file the box can read, but grep only the files changed since the run started. Add a positive control (test only) |
| 7 | Runner | `gate-fixes-3-units.test.ts`: pinned tools list | Commit 8ca0085a2 made pnpm version-pinned on purpose (checksum-verified download). The test still lists six tools | Add `'pnpm'` to the expected list, the same as GWP-571 (GWP-571 is blocked, not merged) |

Items 1, 2 and 7 were reproduced in this worktree (`pnpm --dir apps/runner exec vitest run ...`). Item 3 was
reproduced, and the import chain was traced by hand. Item 4 was confirmed by reading the code, because Postgres is not
reachable from the design sandbox. Item 5 was confirmed by reading the code and the box mount plan; the CI run
measures the timing.

---

## 1. Web: whats-new title (64 > 60)

Findings: the title lengths of all entries were measured. The only one over 60 is
`apps/web/src/whats-new/entries/2026-12-23-devops-opencode-scans.md`:
`DevOps on opencode can now run read-only scans in the safety box` (64). No E2E spec or other source quotes this title.
The GWP-563 investigation doc only quotes it in prose, so leave that doc alone.

Design: change the `title:` line to
`DevOps on opencode can run read-only scans in the safety box` (exactly 60). This drops "now" and keeps the meaning.
The limit in `whats-new.test.tsx` line 72 stays `toBeLessThanOrEqual(60)`.

## 2. Runner: workstation-override.test.ts (two cases)

Findings:
- `packages/shared/src/models/runtimes.ts:74`: `DEVOPS_BOX_BACKENDS = ['gateway', 'bedrock', 'vertex']`. This equals
  `BACKEND_IDS` (`backends.ts:15`). `splitBackendModel` returns null for any other prefix, so the refusal branch in
  `claudeBackendRoleProblem` cannot be reached by any real backend model since GWP-522 (a1465bbcc). GWP-522 updated
  the shared tests the same way: `devops-guarantees.test.ts` now expects `vertex` to be null.
- The failing cases are case 1 (line 25 expects `cannot carry a vertex credential`) and case 3 ("refuses when the
  switch names another backend or model"). Case 3 now gets null in both calls, because without an underlying refusal a
  mismatched switch changes nothing.
- The refusals that still exist for a DevOps box on a backend:
  - (a) Work the box does not carry: `devopsWorkProblem('claude-code', '<backend>:<m>', 'scan' | 'prep')`. This is
    refused for every backend, and it is not lifted by any workstation switch, because `devopsWorkProblem` takes no
    switch.
  - (b) A Bedrock model the box route cannot carry: an ARN (application inference profile).
    `ClaudeCodeAdapter.boxModelMissing({ model: 'bedrock:arn:aws:bedrock:...' })` returns
    `... not ARNs, for now` (`claude-code.ts:1023-1024`). It is checked after `backendRoleProblem`, so a matching
    workstation switch cannot lift it.
  - (c) A backend outside `DEVOPS_BOX_BACKENDS` reaching the box credential: `boxCredential` throws
    `runtime_role_refused` (already tested in `bedrock-route.test.ts` with `backend: 'other'`).

Design (test only, `apps/runner/test/workstation-override.test.ts`):
- Case 1: rename it to say DevOps runs on every backend its box carries (gateway, Bedrock and, since GWP-522, Vertex AI).
  Change `devopsVertex` to `toBeNull()`. Update the comment on `devopsVertex` (line 18), which says the box carries no
  Vertex credential.
- Case 3: keep it a refusal case, now on real refusals:
  - A switch for another backend or model lifts nothing. Assert that the result equals the shared rule without the
    switch:
    `expect(backendRoleProblem({ ...devopsVertex, workstationOverride: { backend: 'vertex', model: 'other' } })).toBe(backendRoleProblem(devopsVertex))`.
    Do the same for the gateway switch.
  - The real refusal of a backend model the DevOps box cannot carry, with a matching switch: build a
    `ClaudeCodeAdapter` whose `providers.getBackend` returns a Bedrock config (the same pattern as `bedrock-route.test.ts:428-441`).
    Then for `model = 'bedrock:arn:aws:bedrock:us-east-1:123:application-inference-profile/abc'` assert both:
    `backendRoleProblem({ roleKey: 'devops', isDevops: true, model, workstationOverride: { backend: 'bedrock', model: 'arn:...' } })`
    is null (the switch matches), and `adapter.boxModelMissing({ model })` matches `/not ARNs/`. The box still refuses.
  - The DevOps work the box does not carry on a backend stays refused:
    `devopsWorkProblem('claude-code', 'vertex:qwen3-coder', 'scan')` and `'prep'` are not null (import from `@aom/shared`).
- Cases 2 and 4 stay as they are; they pass.

Keep the case names in the file's style (plain sentences). No product code changes. GWP-522's behaviour stays.

## 3. Runner: the release bundle reads benchmarks/review-defects/src

Findings (reproduced: the test lists `manifest.ts, checksum.ts, intent.ts, match.ts, materialise.ts` under
`../../benchmarks/review-defects/src/`):
- The tsup plugin `reviewBenchmarkSourceOnly` stubs only `./source-entry.ts` imported from `review/benchmark/load.ts`.
  That part still works.
- The leak takes another path:
  `src/cli.ts` → `src/runner.ts:485` (`import { sweepCheckoutRoots } from './review/benchmark/card-stage.ts'`) →
  `card-stage.ts:23` (`import { type BenchmarkCase, setGit } from './set.ts'`) → `set.ts` re-exports five modules from
  `../../../../../benchmarks/review-defects/src/`.
- The import came with 574b58761 ("Keep a running review benchmark's folders across a runner restart"). The runner now
  sweeps old checkout roots at start, and the sweep code lives in the benchmark's `card-stage.ts`.
- `sweepCheckoutRoots`, `removeCheckoutRoot`, `createCheckoutRoot`, `newCheckoutRootName`, `CHECKOUTS_DIR` and
  `ROOT_NAME` need only `node:fs`, `node:path` and `node:crypto`. They do not use the set.
- No other bundled module imports anything under `review/benchmark/` except `cli.ts` → `default-set.ts` (no imports)
  and `load.ts` (stubbed).

Design (source):
- New module `apps/runner/src/review/benchmark-checkouts.ts`, a sibling of `benchmark-lease.ts`, the runtime half that
  ships. Move into it unchanged: `CHECKOUTS_DIR`, `ROOT_NAME`, `newCheckoutRootName`, `createCheckoutRoot`,
  `sweepCheckoutRoots` and `removeCheckoutRoot`, with their doc comments. Its imports: `node:crypto` (randomBytes),
  `node:fs` (existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync), `node:path` (basename, dirname, join,
  resolve). A header comment says that the shipped runner uses it, so it must import nothing from `review/benchmark/`.
- `card-stage.ts`: delete the moved code and re-export it,
  `export { CHECKOUTS_DIR, createCheckoutRoot, newCheckoutRootName, removeCheckoutRoot, sweepCheckoutRoots } from '../benchmark-checkouts.ts';`.
  Then `run.ts`, `card-run.ts`, `benchmark-lease.test.ts` and `review-benchmark-card-isolation.test.ts` keep their
  imports. Also import what `card-stage.ts` still uses itself (for example `cardCheckoutPath` uses `join`; check
  whether `CHECKOUTS_DIR` is used locally). Remove `node:fs` and `node:crypto` names that are no longer used, or Biome
  fails.
- `runner.ts:485`: `import { sweepCheckoutRoots } from './review/benchmark-checkouts.ts';`.
- Do not touch `ALLOWED` in `runner-bundle-inputs.test.ts`, or the tsup plugin. The test's third case ("without the stub
  the runner reaches benchmarks/") still holds through `load.ts` → `source-entry.ts`.
- Optional: point the two test imports at the new module. Not needed.

Review benchmark features keep working: only the file that holds the helpers changes, and every call site gets the
same functions.

## 4. Server: review reports get no shift.report.result

Cause, confirmed by reading the code (Postgres cannot be reached from the design sandbox):
1. 22e02d8f4 made `FakeRunner.report()` (`apps/server/test/helpers/fake-runner.ts:217-225`) attach
   `headSha: <the head the shift started at>` to every outcome of a verdict role (pre-reviewer, reviewer, tester).
2. `runner-gateway.test.ts:40` starts shifts with `headSha = 'abc123'` (6 characters), and
   `member-removal.test.ts:47` with `headSha: 'abc'` (3 characters). `shift.started` accepts any string
   (`protocol/runner.ts:1077`).
3. `shift.report` requires `headSha: z.string().min(7).max(64)` (`protocol/runner.ts:2503`). The reviewer's report
   fails `RunnerToServerSchema`, and `gateway.ts:116-126` logs "invalid runner message" and returns. No result is
   sent, and the test's `waitFor('shift.report.result')` times out. Even 7 characters would not be enough: the server's
   `SHA_RE` is `/^[0-9a-f]{7,64}$/` (`commands/shifts.ts:1171`), so a non-hex head would be refused with
   `verdict_head_missing`.
4. The failing cases are the reviewer reports. runner-gateway: "build -> review -> rework -> review -> test",
   "rejects review data that does not match the outcome", and "large-risk cards need two distinct senior reviewers".
   member-removal: the "setup" case fails at the review report (`mr` reviewer, line 118). The next 3 cases depend on
   its state.

So the suspected cause (22e02d8f4) is right in effect. More precisely: the tests do send a head, through the fake
runner, but it is not a valid commit id.

Design (tests only):
- `runner-gateway.test.ts:40`: change the default of `startShift` to `headSha = 'abc1234'` (7 hex, the same as the
  fake runner's own default). Nothing else in the file asserts `'abc123'`.
- `member-removal.test.ts:47`: change `headSha: 'abc'` to `headSha: 'abc1234'`.
- Change the shift-start head, not only the report. Then `card.head_sha` (recorded at start) and the reported verdict
  head agree, and the lean head comparisons see one commit.
- Do not change `fake-runner.ts`. Other server tests also start at short heads (`devops-scoping`, `delegate-grants`,
  `devops-queue`: `'abc'`; `architect`: `'abc123'`) and pass, because they report no verdict. Making the helper strict
  could break them, and the whole server suite cannot be run in an agent sandbox.
- The check stays as it is. `verdict-head-missing.test.ts` (lean and classic), `verdict-binding.test.ts` and
  `verdict-binding-classic.test.ts` still cover the refusal, and they are not touched.

## 5. Runner: bedrock-box-guard-real inner and outer box time out on CI

Findings:
- GWP-560 (in build, not merged) changes this file. Its changes to the inner and outer cases only add assertions on
  the placeholder bearer in the environment. Its "fail fast on a refused path" change is in the opt-in real-binary
  case (`AOM_CLAUDE_REAL_BIN`), which CI does not run. So after GWP-560 the CI slowness is still there and has nothing
  to do with the GWP-560 hang.
- The stand-in runs `grep -rIlF --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev <4 patterns> /`, which reads
  the content of every regular file the box can see.
- What the DevOps box can see (`harness-sandbox.ts:94`, `BASE_RO_BINDS = ['/usr', '/etc']`, plus `SYSTEM_DIRS`; and
  `box/launch.ts:743-779`): the host's whole `/usr` and `/etc`; the node and claude folders; the runner's bin and
  plumbing; the request folders; home, tmp and config dir; plus tmpfs `/tmp` and `/run`.
- On the GitHub `ubuntu-24.04` image, `/usr` holds the preinstalled toolchains: Android SDK under `/usr/local/lib/android`,
  `.ghcup`, dotnet, Swift, JVMs, PowerShell, the Google Cloud SDK, global node modules and more. That is tens of GB and
  millions of files on a freshly booted VM with a cold page cache, read while the other runner test files run in
  parallel. One full content read of that `/usr` does not fit in 180 s. Devbox has a much smaller `/usr` that is
  usually in the page cache, which explains 2 s (warm) to 35 s (cold).
  Cause for the card: **the guard search reads the content of the CI image's huge `/usr` (bound read-only into the box)
  twice, once per box, from a cold disk.**
  Optional confirmation, not needed: a one-off `du -sh /usr; find /usr -type f | wc -l` on the CI runner.

Options:
- A. **Run-unique sentinels, a metadata walk of everything, grep of what changed since the start (recommended).**
  The four sentinel values get a random suffix per test run. A file can hold such a value only if it was written
  after the value existed. Any write, create, rename, link or chmod sets the file's ctime to the current time, and
  ctime cannot be set back by a process. So "every file the box can read whose ctime is at or after the start" holds
  every file that could contain a sentinel. `find` still visits every file the box can read (a metadata walk, much
  cheaper than reading tens of GB of content). grep reads only the files changed since the start: the runner's
  config, home, tmp, the request folder, and anything it bound that was written during the run.
- B. Parallel grep (`xargs -P`). It still reads every byte, and the CI disk is the limit. Rejected: not reliably
  inside the limit.
- C. Leave out the host's system roots (`/usr`, `/etc`) because the runner cannot write there. Rejected: it stops
  covering everything the box can read, and rests on an argument instead of a check.
- D. Raise the timeout. Not allowed by the card.

Design (A), test only, in GWP-560's version of `apps/runner/test/bedrock-box-guard-real.test.ts`:
- Sentinels, built once at module load and kept in the same shapes:
  ```ts
  const RUN = randomBytes(4).toString('hex'); // node:crypto
  const SENTINEL = {
    accessKeyId: `AKIASENT${RUN.toUpperCase()}`,   // 16 characters, [0-9A-Z], like today's
    secretAccessKey: `SENTINEL-SECRET-${RUN}`,
    sessionToken: `SENTINEL-SESSION-${RUN}`,
    bearerToken: `SENTINEL-BEARER-${RUN}`,
  };
  ```
  `shellPattern` still splits each value, so the stand-in's own file does not match itself. The real-binary case's
  `Credential=${SENTINEL.accessKeyId}/` check works unchanged.
- Stand-in: make `STANDIN` a function of the start time (epoch seconds, taken in the test just before `startBox`,
  minus 2 s for clock granularity). Replace the grep line with:
  ```sh
  find / \( -path /proc -o -path /sys -o -path /dev \) -prune -o -type f -newerct "@$SINCE" -print0 2>/dev/null \
    | xargs -0 -r grep -IlF ${patterns} -- 2>/dev/null | sed 's/^/HIT=/'
  ```
  Pruning `/proc`, `/sys` and `/dev` only at the top level covers more than today's `--exclude-dir`, which drops every
  folder with those names at any depth. Like `grep -r`, `find` does not follow symlinks, and it crosses the box's
  bind mounts.
- Positive control, so a search that finds nothing because it is broken cannot pass. Before starting the box, the test
  writes a canary file into a read-only folder the box shows: the folder of the stand-in (`binHome()`, bound read-only
  as the CLI's folder), for example `join(dir, 'canary.txt')` containing `CANARY-${RUN}`. The stand-in runs the same
  find and grep pipeline for that pattern (split the same way) into `CANARY=` lines. The test asserts exactly one
  `CANARY=` line, ending in `/canary.txt`, next to the existing `HIT=` assertion (still `[]`).
- Also print `DONE` after the search (as today). Keep the 180_000 timeout. Do not raise it.
- Keep all of GWP-560's assertions on the inner and outer cases (the placeholder bearer, no `ANTHROPIC_AUTH_TOKEN`).
- The doc comment at the top of the file: describe the search as "every file the box can read (a walk of `/` without
  /proc, /sys and /dev), grepping the ones written since the run started, for this run's credential values" and say
  why.

Coverage argument for the review: the walk lists every regular file the box can read. Only files with a ctime before
the run's start are left out of the content check, and they cannot contain a value that did not exist yet. The canary
proves that a file written during the run, in a read-only bound folder, is found.

Order: block this card on GWP-560 (recorded with `aom block --on dependency GWP-560`). The build starts after GWP-560
has merged, from its version of the file.

## 7. Runner: gate-fixes-3-units (pnpm version-pinned)

GWP-571 is blocked (an open devbox question) and has not merged. Commit 8ca0085a2 ("Install pnpm as a
checksum-verified download ... GHSA-jg5c-8mvg-5wph") set `versionPinned: true` on pnpm (`toolchain/stacks.ts:782`).
The test at line 425 still expects six names.

Design: add `'pnpm'` to the expected list at `apps/runner/test/gate-fixes-3-units.test.ts:425-427`, exactly as on the
GWP-571 branch (a multi-line array sorted with `.sort()`). If GWP-571 merges first, this becomes a no-op merge: take
its version. Note for whoever runs it in an agent sandbox: five other cases in this file fail there only because
`AOM_SHIFT_ID` / `AOM_SHIFT_TOKEN` are set and a Unix-socket `listen` gives EPERM. They pass on CI. Run it with
`env -u AOM_SHIFT_ID -u AOM_SHIFT_TOKEN` if possible, and do not "fix" those cases.

---

## Files to change

| File | Change |
|------|--------|
| `apps/web/src/whats-new/entries/2026-12-23-devops-opencode-scans.md` | title, 60 characters |
| `apps/runner/test/workstation-override.test.ts` | cases 1 and 3 as in section 2 |
| `apps/runner/src/review/benchmark-checkouts.ts` (new) | the checkout-root helpers moved from card-stage.ts |
| `apps/runner/src/review/benchmark/card-stage.ts` | the moved code removed, re-exported from the new module |
| `apps/runner/src/runner.ts` | import `sweepCheckoutRoots` from the new module |
| `apps/server/test/runner-gateway.test.ts` | `startShift` default head `'abc1234'` |
| `apps/server/test/member-removal.test.ts` | started head `'abc1234'` |
| `apps/runner/test/bedrock-box-guard-real.test.ts` (GWP-560's version) | run-unique sentinels, ctime-filtered full walk, canary |
| `apps/runner/test/gate-fixes-3-units.test.ts` | `'pnpm'` in the expected list (only if GWP-571 has not merged) |

About 150 changed lines, most of them the moved helpers. No E2E spec, schema, protocol or product behaviour change.

## Risks

- Item 3: a later change that puts a `review/benchmark/*` import back into the runtime graph breaks the guard test
  again. The new module's header says why it must stay separate, and the guard test catches it.
- Item 5: `-newerct` needs GNU find (Ubuntu CI and devbox have it; the case is Linux-only and skipped without
  bubblewrap). If the metadata walk alone were still slow on CI (not expected: a few million inodes, then warm for
  the second case), the next step is to measure it, not to cut what is walked. The tester should watch the case
  durations in the CI log.
- Item 4: the change is limited to the started heads of two files. If another verdict-sending test starts at a short
  head later, it fails the same silent way. A follow-up could make `FakeRunner.report()` throw on an invalid bound
  head (backlog suggestion, not in this card).
- Item 2: GWP-559 and GWP-561 (backend-routes group) touch the box routes. If one of them narrowed
  `DEVOPS_BOX_BACKENDS` again, case 1 would fail visibly, which is the intended signal.

## Acceptance criteria → design

| Acceptance criterion | Covered by |
|----|----|
| One full CI run on development, after the merge, green in Runner tests, Shared and web tests, and Server tests; the run link on the card | All items. The link is posted after the merge (tester or CEO) |
| whats-new passes, title ≤ 60, limit unchanged | Section 1 |
| workstation-override passes; Vertex accepted for DevOps; a real refusal kept | Section 2: case 1 null for Vertex; case 3 proves the Bedrock ARN box refusal with a matching switch, and scan and prep refused on a backend |
| runner-bundle-inputs passes unchanged; nothing from benchmarks/; `ALLOWED` not widened | Section 3: the import chain is cut in the source, the test is not touched |
| runner-gateway (3) and member-removal (4) pass; the cause stated; the head check in force and tested | Section 4: cause stated; tests start at a valid head; `verdict-head-missing.test.ts` and the binding tests untouched |
| bedrock-box-guard-real inner and outer pass on CI within the timeout, built on GWP-560; the cause stated; the search covers everything | Section 5: cause stated; full walk with a ctime filter, run-unique values and a canary; blocked on GWP-560 |
| gate-fixes-3-units passes | Section 7 |
| Nothing skipped, removed, todo/only, timeout raised or loosened | Every change keeps or strengthens its assertions; no timeout touched; `ALLOWED` and the server check unchanged |

## How to verify (builder)

- `pnpm --dir apps/web exec vitest run src/test/whats-new.test.tsx`
- `pnpm --dir apps/runner exec vitest run test/workstation-override.test.ts test/runner-bundle-inputs.test.ts test/benchmark-lease.test.ts test/review-benchmark-card-isolation.test.ts test/gate-fixes-3-units.test.ts`
- `bedrock-box-guard-real.test.ts` skips in an agent sandbox (no nested bwrap). Ask for a devbox run outside the
  sandbox (`pnpm --dir apps/runner exec vitest run test/bedrock-box-guard-real.test.ts --reporter=verbose`), and rely
  on CI for the timing.
- The server files need Postgres 18 (127.0.0.1:5433). If the builder sandbox cannot reach it, leave
  `runner-gateway.test.ts`, `member-removal.test.ts` and `verdict-head-missing.test.ts` to the tester or CI, and say so
  in the handoff.
- Typecheck and Biome for the runner (the moved imports).
