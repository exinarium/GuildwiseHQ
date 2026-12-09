# GWP-189: the post-merge run builds the images a merge changed (no push, no tag), with the release weight and size checks

Status: design, first written before GWP-187 and GWP-188 landed (read-only checkout of development at f419bea3).
Reviewed against the landed code at 9b10f18a (GWP-187 merged in 23a59178, GWP-188 merged in 9b10f18a). The review
is in section 0. Where it changes the design, sections 4.1 to 4.4 and 9 have been updated. Everything else stands as first written.
Builds on: GWP-187 (post-merge run, coalescing, recording, page), GWP-188 (bug card, no duplicates, DevOps Desk item).

## 0. Review against the landed GWP-187 and GWP-188 (2026-12-09)

| # | Assumption | Verdict | What the landed code does |
|---|---|---|---|
| 1 | `postmerge.run` with a checkout of the merged head, a results message, `post_merge_runs`, `test_suite_results.post_merge_run_id`/`outcome`, an `isBusy` wait | **Revised (shape)** | The pieces exist: `apps/runner/src/checks/post-merge.ts` `PostMergeRuns.execute` (detached checkout, `busy()`/`waitIdle()`, cleanup in `finally`), one answer message `PostMergeRunResult { suites[] }`, `post_merge_runs` (migration 3044), `test_suite_results.post_merge_run_id` and `outcome IN ('passed','failed','could_not_run')`. The details differ from the design in five places. (a) The outcome vocabulary is `passed / failed / could_not_run`, with no `green/red/skipped`. (b) The projection (`projections/runs.ts` `PostMergeRunFinished`) writes `post_merge_runs.suites` jsonb and inserts `test_suite_results` rows with a hard-coded `kind='unit'`. It also stores could-not-run as `status='skipped'`. (c) `queuePostMergeRun` and `dispatchWaiting` return or cancel when the repository has **no unit suites**. (d) `runBudgetMs` counts the suites' timeouts only, and the sweeper times out a run past its deadline. (e) `capableWorkstation` picks a workstation by `post-merge-units:1` only. Sections 4.1, 4.2 and 4.3 are updated for all five. |
| 2 | The payload names the merge commits folded into a run, or its base | **Did not hold** | `PostMergeRunPayload` has only `commit` (the newest head). `post_merge_runs` keeps `card_ids` and `ran_commit`, not the folded merge commits. **New fallback**, computed by the server: `sinceSha` = the image's last evaluated commit, else the `ran_commit` of the newest earlier `done` run of the same repository and branch, else `null`. When it is `null`, the runner uses `HEAD^1`. That fallback is only reached on the very first post-merge run of a repository. |
| 3 | The page query returns the latest row per repository and suite without filtering by kind | **Did not hold** | `postMergeRunsOf` does not read `test_suite_results`. It shows the `suites` jsonb of the **latest finished run** only. An untouched image writes nothing in a run, so the page would show it as "not built yet" after every merge that did not touch it. **New**: images get their own `post_merge_runs.images` jsonb. The page shows, for each configured image, its newest entry across runs (4.2). |
| 4 | GWP-188 takes identities (file + name) with capped output, keyed repository + suite; known list; one Desk item per could-not-run | **Holds** | `FailingTest { file, name, message? }` (`message` capped at `POST_MERGE_MESSAGE_MAX` = 1500), `postMergeFingerprint` / `failureKey`, `post_merge_suite_bugs.suite_key = lower(btrim(suite))`, `KnownEnvFailure { repoId, suite, file, test }`, Desk `subject_key post-merge-env:<project>:<repo>:<suite>`. The only mapping change: the design's `output` field is called `message`. The image identities (`build` / `check <name>` / `size limit …`) stay as designed. |
| 5 | GWP-188 handles result rows of any kind; only its wording depends on kind | **Did not hold** | `JudgedSuite` and `judgeSuite` are generic (the code comment says "or, later, one image build"). But `applyPostMergeOutcome` loops over `o.suites` only and looks up `cmd`/`cwd` from `unitSuites`. `postMergeRange` looks for the last green entry in `post_merge_runs.suites` only. The wording says "unit suite" in the title, context, requirements, acceptance criteria, test plan, comment, green comment and Desk title. **New**: `PostMergeRunOutcome.images`, `JudgedSuite.kind`, image wording, and `postMergeRange` reading `images` for an image (4.2). |
| 6 | The checkout brings the core submodule and the media files | **Holds** | `delivery/checkout.ts` `detachedCheckout` calls `fillDeploySubmodules`, which fills `core/` at its pin. When a submodule cannot be filled, the whole run is `not_run` / `checkout` (GWP-188 raises the Desk item). `core/media/videos/*.mp4` are plain git files (no LFS; `core/.gitattributes` has only the CHANGELOG union rule), so `COPY --from=media videos/*.mp4` has its inputs. |

Nothing in the review changes the main decisions. The images stay owner-confirmed settings. The build runs in the runner process, gated by `runDockerAccess`, with no tag or push. The checks run inside the image. The identities stay stable. Results go through GWP-188.

## 1. The question

After a merge, the post-merge run from GWP-187 should also:

1. find which of the project's images the merged range touches (a Dockerfile, a compose build section, a file the image copies in);
2. build each touched image locally, with no push and no registry tag, and clean up afterwards;
3. run the same weight and size checks as the release build on it;
4. record each image like a suite (suite name = the image) and show it on the project page;
5. send failures through GWP-188: a real build or check failure opens or extends one bug card per repository and image; Docker unavailable or out of disk raises the DevOps Desk item.

The planner left one open question: can the Guildwise-Cloud check scripts run against an untagged local image as they are?

## 2. Findings

### 2.1 Where the "release weight and size checks" really are

The release *deploy* scripts (`deploy/gwp/deploy-prod.sh`, `deploy-uat.sh`) only build images. They run no weight or size check. The checks are spread over three places in Guildwise-Cloud (origin/development, 1083121):

| Check | Where it is | Can the post-merge build reuse it? |
|---|---|---|
| Weight check inside the build: the `image-runtime` stage runs `find ... -name '*.pth' ... -size +1023k` and fails the build (Dockerfile lines 123-124). This is what flagged `distutils-precedence.pth` in 1.11.0 (fixed by 3a61672). | `Dockerfile` | **Yes, automatically.** It is part of `docker build`, so a violation fails the build. |
| `scripts/check-no-model-weights.sh`: weight-like names, GGUF magic, approved digests, an empty `/data/image-weights`. It runs **inside** the image: `docker run --rm --entrypoint sh -v script:/check.sh:ro -v digests:/digests:ro <img> /check.sh /digests`. | script, called from `ci.yml` (image-scan job) | **Yes.** Nothing in it needs a tag: it runs on any image reference, including a bare image ID (`sha256:…`). It needs a digests file (one 64-hex per line). CI builds that file with an inline `grep` over `core/packages/video/src/image-weights.ts`. |
| Publisher size limit (≤ 600 MB, `docker image inspect -f {{.Size}}`), the publisher's role refusal, and the renderer's runtime asserts (read-only `/opt/aom-image`, no `AOM_IMAGE_WEIGHTS_DIR`, `image-gen.py` present). | **inline steps in `.github/workflows/ci.yml`**, not in a script | **Not as they are.** They are YAML steps that only CI can run. The size limit is one number, so the runner can apply it natively (`maxSizeMb`). The role and runtime asserts need to move into a script first (see 2.5). |
| `scripts/check-release-images.sh`: version, `source=build`, `ENV APP_VERSION`, OCI version and revision labels against a **release tag**; media-hash and recipe labels. | script | **No, and it should not.** It is a release provenance check, not a weight or size check. It needs `--version` and a local release tag, and it fails any build without `APP_VERSION` and `APP_REVISION`. A post-merge build has neither. Running it after a merge would fail every time. |
| Trivy scan of the saved tar (the job that ran out of disk with the 9.8 GB renderer). | `ci.yml` | Out of scope. It is a vulnerability scan, not a weight or size check, and it needs the vulnerability database from the network. |

The answer to the open question: `check-no-model-weights.sh` runs on an untagged local image as it is. `check-release-images.sh` cannot run after a merge, and should not. The size limit and the role and runtime asserts are not reusable until Guildwise-Cloud moves them out of `ci.yml`. That move is a separate Guildwise-Cloud card (2.5). This card does not depend on it.

### 2.2 Docker from the check sandbox is not possible, by design

- `apps/runner/src/runs/manager.ts` `checkLaunch()` throws `checks never run Docker`. Handoff checks and the GWP-187 unit run go through that launcher.
- `apps/runner/src/box/docker-proxy.ts` header (e): BuildKit (`/session`, `/grpc`, `/build`) is refused through the gatekeeper, so `docker build` cannot work in any box.

So the image build cannot be a "check command" in the sandbox. It has to run **in the runner process itself**, on the runner's own daemon. Test services already work this way (`box/test-services.ts`: "The runner itself (never a box) creates, on the runner's Docker daemon…"), and so do the Docker steps of a run environment (`sandboxKind() === 'docker'`, outside the sandbox).

### 2.3 The existing permission for "branch code uses Docker"

A run environment's docker or compose steps (for example `docker compose up --build` of a card branch) already build branch code on the runner's daemon. That network is the daemon's own, so they get it too. The permission is `runDockerAccess(projectOn, localOff)` in `packages/shared/src/runs/docker.ts`:

- project switch: `projects.run_settings.allowDocker` ("Branch code may use Docker");
- workstation: `localRunDockerOff(policy)` (`apps/runner/src/runs/docker-local.ts`: `ceiling.docker`, Docker mode not `none`, setup done). The runner already wires it as `localDockerOff: () => localRunDockerOff(this.authority.policy())` (`runner.ts` ~1207).

A post-merge image build is merged branch code, built the same way, so it uses **the same switch**. No new network grant and no new ceiling are needed. When either side is off, images are **skipped** with the reason (no failure, no Desk item, no card). The page shows the reason.

### 2.4 How images are described today

Nothing in the project settings describes images. `IntegrationTestsSchema` (`packages/shared/src/runs/integration.ts`) holds suites only. A Dockerfile alone is not enough to build the Guildwise-Cloud images. They need a target (`runtime`, `video-worker`, `video-publisher`), build args (`RUNNER_RELEASE=dev`) and a named build context (`--build-context media=core/media`). The project has to describe each image. Guessing would build the wrong thing (`runner-release` without its assets fails within seconds by design).

What "a file the image copies in" means in practice: the Guildwise-Cloud `build` stage does `COPY . .`, so almost every merge into cloud touches `runtime`, `video-worker` and `video-publisher`. That is correct by the requirement. To keep the 9.8 GB renderer from building on every docs merge, the owner can narrow an image with an explicit `paths` list (2.6). The automatic detection stays conservative: when in doubt, it builds.

### 2.5 Gaps in Guildwise-Cloud (separate card, out of scope here)

1. The publisher and renderer asserts and the size limit are inline in `ci.yml`. Proposal: `scripts/check-image.sh <app|video-worker|video-publisher>` that runs **inside** the image (like `check-no-model-weights.sh`) with the role refusal and runtime asserts. `ci.yml` calls it, so the post-merge run and CI share one copy.
2. `check-no-model-weights.sh` wants a digests file, and CI makes it with an inline grep. Proposal: let it also take the core's `image-weights.ts` directly (extract `[0-9a-f]{64}` itself), or ship the extraction in the same wrapper. Until then the post-merge check gets an empty digests list. That matches today's state, because the GWP-145 pins are still empty (ledger 0ff67014), but it would miss pins added later.

I file this as a backlog suggestion (owner decides). This card works without it: the build-time weight check, `check-no-model-weights.sh` and `maxSizeMb` already cover the 1.11.0 cases.

## 3. Options compared

### 3.1 Where the build runs

| Option | Verdict |
|---|---|
| A. In the check sandbox through the Docker gate | Impossible: the gate refuses BuildKit by design (2.2). Opening it would weaken the box for every shift. |
| B. **In the runner process, on the runner's daemon, with the docker CLI** (like test services and run-environment Docker steps) | **Chosen.** Same trust as the existing "Branch code may use Docker" path. Argv only, no shell. The runner composes every argument from validated settings. |
| C. A DevOps shift that builds the image | Slow and costly, an agent per merge, and the result is not structured. Rejected. |

### 3.2 How a project names its images and checks

| Option | Verdict |
|---|---|
| A. Auto-discover Dockerfiles and compose files | Cannot know targets, build args or named contexts (2.4). Could still be added later as *proposals* the owner confirms, like suite detection. |
| B. A file in the repository (`.guildwise/images.json`) | A builder could change it, and it decides what the runner runs outside the sandbox. Rejected. |
| C. **Project setting, next to the suites (`integration_tests.images`), owner-edited and confirmed** | **Chosen.** Same place, same owner-only edit, same `confirmed` flag as suites. Generic per project. |

### 3.3 How the checks run

| Option | Verdict |
|---|---|
| A. A host shell command per check (`bash scripts/check.sh $IMAGE`) | It would run merged repository code on the host, unsandboxed, with the Docker socket. Rejected. |
| B. **Declarative: a repository script run inside the built image** (`docker run --rm --network none --pull never --entrypoint sh`, read-only copies of the script and the listed files), plus a native size limit | **Chosen.** This is exactly how `check-no-model-weights.sh` is meant to run. The merged code runs only inside a throwaway container with no network. |

### 3.4 Which range decides "touched"

| Option | Verdict |
|---|---|
| A. Only the merge commit of the card that queued the run | Loses the merges folded into a coalesced run. Rejected. |
| B. Since the last green build of the image | A failing image would rebuild on every merge (the 9.8 GB renderer) and comment on its open card each time. Rejected. |
| C. **Since the image's last evaluated build** (the commit of its latest post-merge result with a verdict: `passed` or `failed`). With no result yet: since the `ran_commit` of the newest earlier done run of the repository and branch (revised, section 0 #2), else `HEAD^1`. | **Chosen.** "A merge that touches none builds no image" holds exactly. A fix that touches the image rebuilds it, and GWP-188 then writes "green again". A could-not-run or skipped image does not move its base, so the next run still covers the range. An unknown or missing commit is treated as touched (conservative). |

## 4. Design

### 4.1 Data model (packages/shared)

New file `packages/shared/src/runs/post-merge-images.ts`, re-exported from `runs/index.ts`:

```ts
const RelPath = z.string().trim().min(1).max(300);              // validated with isSafeRelativeDir
const ImageName = /* same regex and length as IntegrationSuiteSchema.name (max 60, the result name limit) */;

export const ImageCheckSchema = z.object({
  name: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  /** A repository file, run inside the built image: `sh /aom-check/<script> <args…>`. */
  script: RelPath,
  args: z.array(z.string().max(500)).max(20).default([]),
  /** Repository files the script reads, mounted read-only at /aom-check/<path>. */
  files: z.array(RelPath).max(5).default([]),
  shell: z.enum(['sh', 'bash']).default('sh'),
  timeoutMin: z.number().int().min(1).max(60).default(15),
});

export const ImageSourceSchema = z.discriminatedUnion('from', [
  z.object({
    from: z.literal('dockerfile'),
    dockerfile: RelPath.default('Dockerfile'),   // relative to the repository (or its project folder)
    context: RelPath.default('.'),
    target: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).optional(),
    buildArgs: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), z.string().max(500)).default({}),
    /** Named build contexts: repository folders only (never docker-image://, URLs or git refs). */
    buildContexts: z.record(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/), RelPath).default({}),
  }),
  z.object({ from: z.literal('compose'), file: RelPath, service: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/) }),
]);

export const PostMergeImageSchema = z.object({
  name: ImageName,                       // the "suite" name in results and in GWP-188's fingerprint
  repoId: z.uuid(),
  source: ImageSourceSchema,
  /** Globs (picomatch) that replace the automatic detection when set. */
  paths: z.array(z.string().max(300)).max(50).optional(),
  maxSizeMb: z.number().int().min(1).max(200_000).optional(),
  minFreeGb: z.number().int().min(1).max(2000).default(10),
  timeoutMin: z.number().int().min(5).max(180).default(60),
  checks: z.array(ImageCheckSchema).max(5).default([]),
  confirmed: z.boolean().default(true),
});
export const POST_MERGE_IMAGES_MAX = 10;
export const POST_MERGE_IMAGES_CAPABILITY = 'post-merge-images:1';
```

- `IntegrationTestsSchema` gets `images: z.array(PostMergeImageSchema).max(POST_MERGE_IMAGES_MAX).default([])`. The default keeps old rows valid, and an empty list builds nothing.
- `validateIntegrationTests` adds: image names unique **across suites and images** (case-insensitive). This is required because GWP-188 keys bug cards and Desk items by `lower(btrim(suite))` (`post_merge_suite_bugs.suite_key`, `post-merge-env:<project>:<repo>:<suite>`), so an image and a unit suite with the same name would share a card. It also checks that the repository is in the project, that every path is safe (`isSafeRelativeDir`), and that check names are unique per image.
- `postMergeImages(s, repoId)`: the confirmed images of one repository.
- Result kind: add `INTEGRATION_RESULT_KINDS = [...INTEGRATION_SUITE_KINDS, 'image']` and use it in `TestSuiteResultDtoSchema.kind` (and the `kind` at integration.ts ~225 if that is the DTO). Do **not** add `'image'` to `INTEGRATION_SUITE_KINDS`, so `testerSuites`, `requiredSuites`, `checkSuites` and `unitSuites` stay untouched.

**Revised (section 0 #1, #4): the result transport follows GWP-187's shape.** In `packages/shared/src/runs/post-merge.ts`:

- `PostMergeRunPayloadSchema` gets, optional so older servers and runners stay compatible:
  ```ts
  images: z.array(PostMergeImageSchema.extend({ sinceSha: z.string().max(64).nullable() }))
          .max(POST_MERGE_IMAGES_MAX).default([]),
  allowDocker: z.boolean().default(false),   // projects.run_settings.allowDocker
  ```
- New `PostMergeImageResultSchema`. It reuses GWP-187's names and outcome vocabulary, so GWP-188 can judge it like a suite:
  ```ts
  export const PostMergeImageOutcomeSchema = z.enum(['passed', 'failed', 'could_not_run', 'skipped']);
  export const PostMergeImageResultSchema = z.object({
    name: z.string().max(60),
    outcome: PostMergeImageOutcomeSchema,          // skipped = Docker not allowed (never judged, never a row)
    reason: z.string().max(500).nullable(),        // skipped / could-not-run reason; failed: the one-line summary
    environment: z.string().max(100).nullable().optional(), // could_not_run: 'docker', 'buildx', 'disk', 'network'
    durationMs: z.number().int().min(0),
    sizeBytes: z.number().int().min(0).nullable(),
    failing: z.array(PostMergeFailingTestSchema).max(10), // identities below; `message` capped at POST_MERGE_MESSAGE_MAX
    outputTail: z.string().max(POST_MERGE_OUTPUT_TAIL).nullable(), // redacted build output tail
    /** The build command line the runner used (no push, no tag), for the bug card. */
    command: z.string().max(2000).nullable(),
  });
  ```
- `PostMergeRunResultSchema` gets `images: z.array(PostMergeImageResultSchema).max(POST_MERGE_IMAGES_MAX).default([])`. Touched images only: an untouched image is not in the list.
- `postMergeVerdict(status, suites, images = [])`: images with `skipped` do not count, and the others count like suites.
- `PostMergeRepoSchema` gets `images: Array<{ name, outcome | 'not_built', reason, sizeBytes, commit, shortCommit, finishedAt, failing: [{label, known}], known }>` and `imagesSkipped: string | null`. The latter is the skip reason of the latest run that had touched images, or the "needs a newer runner" text.

`failing` uses fixed identities, so GWP-188's fingerprint (repository + suite + test file + test name) stays stable between runs:
- build failed: `{ file: '<dockerfile path>', name: 'build', message: <failing step + last error lines> }`;
- a check failed: `{ file: '<check script path>', name: 'check <check name>', message: <check output tail> }`;
- over the size limit: `{ file: 'image size', name: 'size limit <maxSizeMb> MB', message: 'actual <n> MB' }`.
Numbers that change between runs (the actual size) go into `message`, never into the identity.

### 4.2 Server (apps/server)

- **Migration 3046** (the next free number; 3044 is used twice and 3045 is GWP-188):
  - `test_suite_results_kind_check` becomes `kind IN ('integration','e2e','unit','image')`;
  - `ALTER TABLE post_merge_runs ADD COLUMN images jsonb NOT NULL DEFAULT '[]'`.
- **Events** (`packages/shared/src/events/project.ts`): `PostMergeRunFinished.payload` gets `images` (default `[]`, so old events replay unchanged). `finishAndNext`/`appendFinished` pass `r.images` through. Update the round-trip sample (`de0e5dbf` added one for `postmerge.progress`; do the same for the changed event if the sample suite covers it).
- **Queue and dispatch** (`commands/post-merge-suites.ts`), revised (section 0 #1 c, d, e):
  - `queuePostMergeRun` and `dispatchWaiting` today return or cancel when `unitSuites(...)` is empty. Change both to "no unit suites **and** no confirmed images". A repository with images and no unit suites must still get a run.
  - `capableWorkstation`: unchanged (`post-merge-units:1`). After choosing it, send `images` only when that workstation also has `POST_MERGE_IMAGES_CAPABILITY`. Otherwise send `images: []`, and remember the run as "images need a newer runner": for example the run's `images` jsonb is stored with one `skipped` entry per image, the reason "needs a newer runner", at finish time. A simpler option: the page shows the text when the configured images have no entry and the run's workstation lacks the capability. The builder picks one.
  - `allowDocker = projects.run_settings?.allowDocker === true`.
  - `runBudgetMs` adds `Σ image.timeoutMin × 60 000` plus `Σ checks.timeoutMin × 60 000` for the images sent. Otherwise `sweepStalePostMergeRuns` times out a run with a long renderer build.
  - Per image `sinceSha`: the image's last evaluated commit. That is the `ran_commit` of the newest `done` run of this project, repository and branch whose `images` jsonb has the image (case-insensitive name) with outcome `passed` or `failed`. Else the `ran_commit` of the newest earlier `done` run of the repository and branch. Else `null`. Use `post_merge_runs.images`, not `test_suite_results`: could-not-run is stored there as `status='skipped'`, and `post_merge_runs` already has the repository and branch.
- **Projection** (`projections/runs.ts` `PostMergeRunFinished`): store `images` jsonb. When `status='done'`, insert one `test_suite_results` row per image with an outcome other than `skipped`: `kind='image'`, `suite=<name>`, the same columns as the suite rows (passed/failed/skipped counts 0 or 1, failures as `file > name` labels, note for could-not-run, `outcome`). `skipped` images and untouched images write **no** row.
- **Failure handling** (`commands/post-merge-bugs.ts`), revised (section 0 #5):
  - `PostMergeRunOutcome` gets `images: PostMergeImageResult[]` (`postMergeRunOutcome` reads `r.images`).
  - `JudgedSuite` gets `kind: 'unit' | 'image'` and `command: string | null` (for an image, the runner's build line; `cmd`/`cwd` stay null).
  - `applyPostMergeOutcome`: after the suite loop, loop over `o.images` with an outcome other than `skipped` and call `judgeSuite` with `kind: 'image'`. Nothing else in the no-duplicates logic changes: the same lock key, `post_merge_suite_bugs` row, known list and Desk subject key, with the image name as the suite.
  - Wording by kind (pure helpers, unit-tested):
    - title: `Post-merge: image "<name>" does not build in <repo>` (`build`), `… fails its check <check>` (`check <name>`), `… is over its size limit` (`size limit …`), or `… fails in <repo>: <first>` when it is a mix;
    - context first line: `The image "<name>" of <repo> fails on <branch> …`; `- Build: \`<command>\``, never "Command … in cwd";
    - requirements: "Make the image "<name>" build and pass its checks on <branch>. Fix the Dockerfile or the code it copies in; change a check only when it is stale against an intended change, and say which.";
    - acceptance criteria and test plan: build with the given command (no push, no tag) and run the listed checks;
    - comment / green comment: `image "<name>"` instead of `unit suite "<name>"`; Desk title: `<repo>: image "<name>" could not be built after a merge on <ws>`.
  - `postMergeRange(db, o, suite, knownList, kind)`: for `kind='image'`, read the entry from `r.images` instead of `r.suites`. Skip `could_not_run` and `skipped` (the same rule as today for `could_not_run`).
  - `runErrorNotice` (whole run not run): unchanged. It already covers images, because they cannot run without the checkout either.
- **Page query** (`postMergeRunsOf`), revised (section 0 #3): for each repository and branch, also select the newest finished run per configured image. A simple form: `DISTINCT ON (repo_id, branch, lower(e->>'name'))` over `post_merge_runs r, jsonb_array_elements(r.images) e` with `r.status='done'`, ordered by `finished_at DESC`. Prefer entries with an outcome other than `skipped`, but if the newest entry is `skipped`, show that. Configured images without any entry are `not_built`. Known-list marks are the same as for suites. The repository verdict includes the images (`postMergeVerdict`).
- **No new route.** Images are edited through the existing `PUT /api/projects/:id/integration-tests` (owner only, like suites) and confirmed through `…/suites/:name/confirm`, extended to look up images by name too.

### 4.3 Runner (apps/runner)

New files:

- `checks/dockerfile-inputs.ts` (pure, unit-tested): what a target reads from its build context.
  - Parse the Dockerfile: line continuations, comments, `# syntax`/`# escape` directives, `FROM <ref> [AS name]`, `COPY`/`ADD` (flags `--from=`, `--chown`, `--chmod`, `--link`, `--parents`, `--exclude`), `RUN --mount=type=bind,from=…,source=…`.
  - From the target (last stage when none is set), follow the stage closure (`FROM <stage>`, `COPY --from=<stage>`, bind mounts from a stage).
  - Inputs: every `COPY`/`ADD` source (no `--from`, or `--from=<named build context>`, resolved to that folder) of a stage in the closure, plus the Dockerfile itself, `<context>/.dockerignore` and `<dockerfile>.dockerignore`.
  - `COPY .` or `ADD .` = the whole context. Globs are matched with picomatch (Docker's `filepath.Match` plus `**`).
  - **Conservative fallback**: anything it cannot resolve (`${VAR}` in a source, heredoc `COPY <<EOF`, an `ADD` URL or git source, an unknown instruction form) makes the input "the whole context".
  - `.dockerignore`: a path the file excludes does not count. Implement Docker's rules (`**`, `!` re-includes, the last match wins). On a parse doubt, count the path.
  - A changed path that is a submodule gitlink (for example `core`) matches as a folder: any input under it.
- `checks/post-merge-images.ts`:
  - `touchedImages(images, changed(since), read(file at head))`. `paths` set: picomatch over the changed paths only. Else: Dockerfile source → `dockerfile-inputs`. Compose source → touched when the compose file itself changed (conservative superset of "its build section changed"), or when its resolved build (below) is touched by the Dockerfile rules.
  - Range (revised, section 0 #2): `git diff --name-only <since>..<head>` in the GWP-187 checkout, where `since = image.sinceSha ?? 'HEAD^1'`. The server already falls back to the previous run's `ran_commit`. An unknown `since` (not in the clone after one `git fetch origin <sha>` attempt, or not an ancestor) counts as touched. The checkout is a `git worktree` of the local clone, so the history is there.
  - `runImageBuilds({ images, checkout, head, runId, allowDocker, localDockerOff, docker: DockerCli, signal, waitIdle, logDir })` returns `PostMergeImageResult[]` (touched images only). One image at a time, in the same checkout. Before each image it calls GWP-187's `waitIdle()`.
- `checks/docker-cli.ts`: a small injected interface (`run(argv, {timeoutMs, signal}) => Captured`) over `execa` and the existing `capture()` from `checks/run.ts`. It uses the same docker CLI and `DOCKER_HOST` the runner already resolved (`applyDockerEnv`, `cli.ts`), with a scrubbed environment (`scrubbedEnv()` plus `DOCKER_HOST`, `DOCKER_BUILDKIT=1`, `BUILDX_NO_DEFAULT_ATTESTATIONS=1`). Unit tests use a fake.

**Call site (revised, section 0 #1):** in `PostMergeRuns.execute`, inside the existing `try` and after the suite loop, before `pruneLogs()` and before the `finally` that calls `co.cleanup()`, do `const images = p.images.length ? await runImageBuilds(...) : []`, then return `{ …, images }`. The checkout must still exist. `PostMergeRunsDeps` gets `docker?: DockerCli` and `localDockerOff(): RunDockerOff[]`. `runner.ts` `createPostMergeRuns()` wires `localDockerOff: () => localRunDockerOff(this.authority.policy())`, the same way as the RunsManager at ~1207. When the abort signal fires, leave the loop the same way the suites do. `notRun` results carry `images: []`. The redelivery file `result.json` holds the images too.

Per touched image:

1. **Gate**: `runDockerAccess(p.allowDocker, localDockerOff())`. Off: `outcome 'skipped'`, `reason = runDockerOffText(off)`. No Docker command runs.
2. **Preflight**, where any failure is `could_not_run`:
   - `docker info --format '{{.ServerVersion}} {{.DockerRootDir}}'` answers;
   - `docker buildx version` answers (named contexts need BuildKit; deploy-prod.sh demands the same);
   - free space on the Docker root (`statfs` of `DockerRootDir`) ≥ `minFreeGb`.
3. **Compose resolution** (compose source only): `docker compose -f <file> config --format json <service>` in the checkout, with an empty environment. Take `build.context`, `dockerfile`, `target`, `args` and `additional_contexts`, then validate them with the same rules as 4.1 (paths inside the repository, no `docker-image://` or URL contexts). Anything else, or no `build` section: `failed`, with the reason "the service has no local build".
4. **Build**, argv only, never a shell:
   `docker build --progress plain --iidfile <tmp>/iid --label guildwise.post-merge=<runId> --file <df> [--target T] [--build-arg K=V]… [--build-context name=<abs dir>]… <abs context>`.
   **Never** `-t`/`--tag`, `--push`, `--output`, `--secret`, `--ssh`, `--cache-to` or `--cache-from` with a registry. Timeout `timeoutMin`. `cwd` is the checkout. Run it at low priority (`nice`, like GWP-187's `capture(..., { lowPriority: true })`), keeping in mind that the daemon does the work. The output is capped (`POST_MERGE_OUTPUT_TAIL`), redacted (`redactSecrets`), and written to `<logDir>/image-<name>.log`.
5. **Classify the build** (the GWP-164 split; reuse `noVerdict`/`environmentProblem` where they fit):
   - `could_not_run`: timeout; aborted; `no space left on device`; daemon connection errors (`Cannot connect to the Docker daemon`, `error during connect`); registry or network errors before any step ran (`failed to resolve source metadata`, `dial tcp`, `i/o timeout`, `TLS handshake timeout`, `Temporary failure in name resolution`, `toomanyrequests`).
   - `failed`: any other non-zero exit. The failing step is parsed from `--progress plain` output (`#N [stage k/n] RUN …` plus the `ERROR:` lines) and goes into the `build` failure's `message`.
6. **Size**: with `maxSizeMb`, `docker image inspect -f '{{.Size}}' <id>`. Over the limit: `failed` (`image size`). Same rule as CI's publisher step.
7. **Checks**, each in a throwaway container:
   - Copy the script and `files` from the checkout into `<runTmp>/check/<n>/…`. They must be regular files inside the repository (`fs-safe`, no symlinks out).
   - Run: `docker run --rm --name aom-pm-<runId8>-<n> --label guildwise.post-merge=<runId> --network none --pull never --cap-drop ALL --security-opt no-new-privileges --pids-limit 1024 --memory 4g --entrypoint <sh|bash> -v <copy>:/aom-check/<path>:ro… <imageId> /aom-check/<script> <args…>`, as the image's own user (CI does the same).
   - Exit 0: pass. Non-zero: `failed` (`check <name>`). Timeout, daemon or disk errors: `could_not_run`. On timeout, `docker rm -f aom-pm-<runId8>-<n>`.
8. **Clean up** (`finally`, also on abort):
   - `docker image rm -f <id>`;
   - `docker container rm -f` of anything labelled `guildwise.post-merge=<runId>`;
   - prune the build cache to a cap (`docker builder prune -f --max-used-space <cap>`, or `--keep-storage <cap>` on an older buildx; runner config `postMergeImageCacheGb`, default 20). The cap keeps the next build fast and keeps the disk bounded.
   - Remove the run tmp directory.
   - At runner start, remove leftovers of a crashed run: images and containers labelled `guildwise.post-merge`. When the runner restarts during a run, `PostMergeRuns.run` already answers `interrupted`.
9. **Result**: `passed` when it built and every check and the size limit passed. `sizeBytes` is always reported when known. `command` is the build line with absolute checkout paths replaced by repository-relative ones.

Capability: `runner.ts` advertises `POST_MERGE_IMAGES_CAPABILITY` next to `POST_MERGE_UNITS_CAPABILITY` (~2721).

### 4.4 Web (apps/web)

- `components/runs/IntegrationTestsSettings.tsx`: an "Images built after a merge" section. Per image: name, repository, Dockerfile or compose source, target, build args, build contexts, paths (optional), size limit, free disk, timeout and checks. Proposed (unconfirmed) images get the existing Confirm button. A help line explains that images build only when "Branch code may use Docker" is on and the workstation allows Docker.
- `components/PostMergeUnitsPanel.tsx` (landed by GWP-187/188): under each repository, an "Images" group with each configured image: passed (size), failed with the failing identities (build / check `<name>` / size) and known marks, could not run (reason), skipped (reason: Docker off or newer runner needed), not built yet. Use the same row component as the unit suites. Each image row shows its own commit and time, because image entries can come from an older run than the suites (4.2).

### 4.5 Example settings for Guildwise-Cloud (for the owner to enter; not hard-coded anywhere)

```json
[
  { "name": "cloud app image", "source": { "from": "dockerfile", "target": "runtime",
      "buildArgs": { "RUNNER_RELEASE": "dev" } } },
  { "name": "cloud video-worker image", "source": { "from": "dockerfile", "target": "video-worker",
      "buildArgs": { "RUNNER_RELEASE": "dev" }, "buildContexts": { "media": "core/media" } },
    "minFreeGb": 40, "timeoutMin": 120,
    "checks": [ { "name": "no-model-weights", "script": "scripts/check-no-model-weights.sh",
                  "args": ["/aom-check/core/packages/video/src/image-weights.ts"],
                  "files": ["core/packages/video/src/image-weights.ts"] } ] },
  { "name": "cloud video-publisher image", "source": { "from": "dockerfile", "target": "video-publisher",
      "buildArgs": { "RUNNER_RELEASE": "dev" }, "buildContexts": { "media": "core/media" } },
    "maxSizeMb": 600,
    "checks": [ { "name": "no-model-weights", "script": "scripts/check-no-model-weights.sh",
                  "args": ["/aom-check/core/packages/video/src/image-weights.ts"],
                  "files": ["core/packages/video/src/image-weights.ts"] } ] }
]
```

Passing `image-weights.ts` as the digests file gives an empty digest list today. That is the same as CI while the pins are empty, and the name, GGUF and cache checks still run. The Guildwise-Cloud card (2.5) closes that gap. The 1.11.0 `distutils-precedence.pth` case fails the video-worker build itself (the in-Dockerfile check).

`maxSizeMb: 600` is CI's publisher limit, so the size check matches the release one. The publisher bakes in help videos from `core/media`. The review confirmed (section 0 #6) that GWP-187's checkout fills `core/`, and the MP4s are plain git files, so `COPY --from=media videos/*.mp4` has its inputs.

## 5. Risks

- **Disk**: the renderer is 9.8 GB, and its layers plus cache need more. Mitigations: `minFreeGb` preflight (could-not-run, not a crash), image removal, a build-cache cap, crash cleanup at start, one image at a time.
- **Workstation load**: a build cannot be paused. The runner waits for idle before each image, and images run after the unit suites. A long image phase delays the next coalesced run. This is accepted, because the run never blocks a card or a release.
- **Run deadline** (new from the review): `runBudgetMs` must include the image and check timeouts (4.2), or the sweeper marks long builds `timed_out` and the run's suite results are lost.
- **Network during the build**: the BuildKit RUN steps of merged code reach the network through the daemon. This is the same exposure the existing "Branch code may use Docker" switch already accepts for run environments, and it is gated by the same switch. No secrets (`--secret`/`--ssh`) are ever passed.
- **Misclassification**: network errors from a pinned URL that really moved (404) are `failed`, while DNS or connect errors are `could_not_run`. The patterns live in one table with unit tests.
- **Over-building**: `COPY . .` makes most cloud merges touch three images. This is correct per the requirement, and `paths` narrows it per image.
- **Name collisions** (new from the review): GWP-188 keys cards and Desk items by the lower-cased suite name. The cross-suite-and-image uniqueness check in `validateIntegrationTests` is what keeps an image and a unit suite from sharing a bug card.

## 6. Acceptance criteria → design

| Acceptance criterion | Where |
|---|---|
| A merge that changes a Dockerfile, a compose build section or a copied-in file builds that image; a merge that touches none builds no image | `touchedImages` + `dockerfile-inputs` (4.3), range since the last evaluated build (3.4, `sinceSha` from the server, 4.2). Tests: Dockerfile change, compose file change, `COPY` source change, `.dockerignore`d file, unrelated file, stage outside the target's closure, `paths` override, unknown `since`. |
| No push, no registry tag; local artefacts removed after the run | Build argv (4.3 step 4) has no `-t`/`--push`/`--output`; `--iidfile` + `image rm` + labelled container removal + cache cap (step 8). Test: the fake CLI records argv and asserts the forbidden flags are absent and the cleanup calls happen, also on failure and abort. |
| Same weight and size checks as the release build; a weight-check violation fails the image | Build-time Dockerfile check (automatic), `check-no-model-weights.sh` in the image (step 7), `maxSizeMb` (step 6). Tests: a failing check exit gives `failed` with `check <name>`; over the size limit gives `failed`; a build failure at a RUN step gives `failed` with the step. |
| A failed build or check opens one bug card (origin post_merge_suite, image as suite) with the no-duplicates rule; Docker unavailable or out of disk raises the DevOps Desk item | Image results in `PostMergeRunOutcome.images` go through `judgeSuite` with `kind: 'image'` (4.2), which uses the same `post_merge_suite_bugs` and Desk subject keys. Classification (step 5). Server tests: a failed image opens one card with the image wording, a second failed run only comments, an extra identity is marked new, `could_not_run` gives the Desk item and no card, `skipped` gives nothing; projection writes a `kind='image'` row and none for `skipped`; `sinceSha` selection. Runner tests: daemon down, no buildx, low disk and `no space left on device` give `could_not_run`. |
| The project page shows the latest image build result per repository next to the unit suites | `post_merge_runs.images` + the per-image newest entry in `postMergeRunsOf` (4.2) + the `PostMergeUnitsPanel` "Images" group (4.4). Web test: passed, failed with identities, could not run, skipped with reason, not built yet; an image from an older run than the suites. |

## 7. Test plan for the builder

- packages/shared: schema defaults (old settings without `images` parse; old `postmerge.run` payloads and results without `images` parse), validation (unique names across suites and images, unsafe paths, URL build contexts refused), `INTEGRATION_RESULT_KINDS`, `postMergeVerdict` with images.
- apps/runner (vitest): `dockerfile-inputs` (multi-stage closure, `--from` stage vs named context, globs, `COPY . .`, `${VAR}` fallback, heredoc fallback, `.dockerignore` with `!`); `touchedImages`; `runImageBuilds` with a fake `DockerCli` (argv, cleanup, classification, skip when Docker is off without any Docker call, wait while busy); `PostMergeRuns` runs the image phase before the checkout cleanup and returns `images`; crash cleanup at start.
- apps/server: migration; queue/dispatch with images and no unit suites; payload contains confirmed images only for a capable workstation, with the right `sinceSha` (last passed/failed entry; previous run's `ran_commit`; null); `runBudgetMs` includes images; projection (`images` jsonb, `kind='image'` rows, none for skipped); GWP-188 routing with an image (card with image wording, comment, new marks, Desk item, environment-only list, green again); `postMergeRunsOf` with an image built in an older run.
- apps/web: settings section (owner only, confirm) and the panel states.
- Run the full unit suites of apps/runner, apps/server, apps/web and packages/shared before handoff.
- Manual, on a workstation with Docker and "Branch code may use Docker" on: merge a throwaway Guildwise-Cloud change to the Dockerfile and attach the run's evidence (the image result, `docker images` showing no leftover, no tag). A deliberate weight-like file in a throwaway branch should open one bug card.

## 8. Docs

- `docs/ARCHITECTURE.md`, checks section: the image phase of the post-merge run; why it runs in the runner and not in the sandbox; the Docker switch; cleanup.
- `docs/RUNNER.md`: `post-merge-images:1`, `postMergeImageCacheGb`, the `guildwise.post-merge` label and the start-up cleanup.
- `docs/USER-GUIDE.md`, project settings: how to describe an image, when it builds (touched since its last build), the checks inside the image, the size limit, what Docker must allow, and how failures become cards (the same no-duplicates rule; image names must differ from suite names).
- The help article that GWP-187 adds: one paragraph on images.

## 9. Assumptions about GWP-187 and GWP-188 (checked against the landed code, section 0)

1. Run command, checkout, results, busy wait: **revised in shape.** The image phase is called inside `PostMergeRuns.execute` before the checkout cleanup. Results travel as `PostMergeRunResult.images` with GWP-187's outcome vocabulary plus `skipped`. Queue and dispatch also accept image-only repositories. `runBudgetMs` includes images.
2. Folded merges in the payload: **did not hold.** The server falls back to the previous done run's `ran_commit`, and the runner to `HEAD^1` only on a repository's first run.
3. Page query by row: **did not hold.** The page reads the run's jsonb. Images get `post_merge_runs.images`, and the page picks the newest entry per image.
4. GWP-188 identity shape: **holds** (`message`, not `output`).
5. GWP-188 handles any kind: **did not hold.** Add `PostMergeRunOutcome.images`, `JudgedSuite.kind`, the image wording, and `postMergeRange` over `images`.
6. Checkout brings `core` and the media: **holds.**
