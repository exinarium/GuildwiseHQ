# GWP-4: the Docker refusal message points at a page that no longer exists

## Question

When a run environment refuses a Docker step, the runner says the switch is under
`Project settings > Run & test > "Branch code may use Docker"`. That place has not existed since the Environments page
arrived (1.10). The switch now lives under **Environments > Your app: how to start it > Notes for DevOps (technical
details) > "Branch code may use Docker"**. Two questions:

1. Which text must change so that the refusal, and every other message or doc that points at "Run & test", names the
   real place?
2. How does this fit with GWP-1 (A10), which rewrites the same refusal so that it says which switch is off?

Text, comments, docs and tests only. No behaviour change.

## Findings

### Where the settings live in 1.10 (checked in the code)

| Setting | Real place in 1.10 | Code |
|---|---|---|
| "Branch code may use Docker", run instructions, build guide, stop time, declared services | **Environments > Your app: how to start it > Notes for DevOps (technical details)** | `YourAppCard.tsx:38,45` renders `RunSettingsTechnical` (`RunSettings.tsx:223` label) |
| Run steps / run plan (health check) | **Environments > Your app: how to start it** | `YourAppCard.tsx` → `RunStepsCard` |
| Integration tests, suites, confirmed checks and unit suites | **Environments > Test copies > Tests and settings** | `TestCopiesCard.tsx:78,87` opens `IntegrationTestsSettings`; USER-GUIDE.md:1468 already uses this path |

`RunSettings` (the old `Panel title="Run and test"`, `RunSettings.tsx:83-97`) is no longer rendered by any page. Only
`apps/web/src/test/runs-ui.test.tsx` imports it, so it is dead UI and not user-facing.

### The refusal today

`apps/runner/src/runs/manager.ts:1161-1166` (`RunManager.checkDocker`, called from `step` :732, `replayPlan` :1425 and
`bringUp` :1625) throws:

```
this command uses Docker, which is not allowed for this project (Project settings > Run & test > "Branch code may use Docker"). End with `aom run fail --reason` if it cannot run without it
```

An existing test reaches it: `apps/runner/test/runs.test.ts:426` (it only matches `/Docker, which is not allowed/`), and
so does `runs-p2.test.ts:410-414` (it matches `/Docker/`). The planning note said no test reaches `checkDocker`, but
these two do. No test pins the location.

### The second `checkDocker` (`apps/runner/src/devops/rights.ts:19`)

It runs `docker info` for the DevOps rights check (`verifyRights`). Its messages are about Docker on the machine
(not installed, permission denied, daemon not running), and their fixes point to the installer, `systemctl --user` or
Docker Desktop. It names no project setting. **Leave it alone** (card requirement 3).

### GWP-1 (A10) already moves the text into one place

GWP-1's design (commit `d30a5902` on its branch, `docs/investigations/GWP-1-run-environments-can-never-use-docker-the-local-ch.md`)
adds `packages/shared/src/runs/docker.ts` with:

- `RUN_DOCKER_PLACES: Record<RunDockerOff, string>`, where each switch (`project`, `ceiling`, `docker_none`, `setup`)
  has the place where it is changed. **Its `project` entry still says
  `'Project settings > Run & test > "Branch code may use Docker"'`.**
- `runDockerOffText(off)`, used by the new `checkDocker` refusal ("…not allowed here: <what is off> (change it in:
  <place>)…") and by `runDockerLine`, which feeds both `info()` and the web `RunPanel` line.

So after GWP-1, the project location is one string in one shared constant, and three outputs use it: the refusal,
`aom run info` and the web panel line. GWP-1 also writes the per-switch wording (one message per case), which covers
this card's requirement 2 and acceptance criterion 2.

GWP-1 is in build now. Both cards are in group `docker-run-env`, so one builder works them.

### Every "Run & test" / "Run and test" hit (grep over apps, packages, docs, README.md)

The card's grep only searches for `Run & test`. The same stale place is also written `Run and test` (and once as
`Run &amp; test` in JSX), so I searched for all three spellings.

**User-facing, must change**

| File:line | Text today | Change to |
|---|---|---|
| `apps/runner/src/runs/manager.ts:1164`, after GWP-1 `packages/shared/src/runs/docker.ts` `RUN_DOCKER_PLACES.project` | `Project settings > Run & test > "Branch code may use Docker"` | `Environments > Your app > Notes for DevOps (technical details) > "Branch code may use Docker"` |
| `apps/web/src/components/builder/StepCard.tsx:452` (workflow builder checkbox) | `Needs a running environment (Run &amp; test settings)` | `Needs a running environment (Environments &gt; Your app)` (a pure label change; JSX needs `&gt;` or a `{'…'}` string) |
| `apps/server/src/commands/handoff-checks.ts:65` (desk alert body) | `…or unconfirm the check (Project settings > Run and test).` | `…or unconfirm the check (Environments > Test copies > Tests and settings).` |
| `apps/server/src/commands/shifts.ts:397` (card system message) | `Check the command in Project settings > Run and test, or the workstation's tools.` | `Check the command under Environments > Test copies > Tests and settings, or the workstation's tools.` |
| `docs/RUNNER.md:2136` | `Proposals wait unconfirmed (Project settings > Run and test).` | `(Environments > Test copies > Tests and settings)` |
| `docs/RUNNER.md:3002` | `Build guide setting (…, Project settings > Run and test; …)` | `Environments > Your app > Notes for DevOps (technical details)` |
| `docs/RUNNER.md:3107` | `needs the project's "Branch code may use Docker" opt-in` | add the place, plus the computer's Docker limit from GWP-1: `needs the project's "Branch code may use Docker" opt-in (Environments > Your app > Notes for DevOps (technical details)) and this computer's Docker limit (policy `ceiling.docker`, Docker mode not `none`, setup done); the refusal names the switch that is off` |
| `docs/RUNNER.md:3147` | `(Project settings > Run and test > Integration tests: off, local, remote)` | `(Environments > Test copies > Tests and settings: off, local, remote)` |
| `docs/RUNNER.md:3722` | `The health check comes from the run plan (Project settings > Run and test)` | `(Environments > Your app: how to start it)` |
| `docs/USER-GUIDE.md:1381` (4.21) | `the run instructions in Project settings` | `the run instructions (Environments, Your app, Notes for DevOps (technical details))` |
| `docs/USER-GUIDE.md:1394` (4.21) | `Docker steps need Docker allowed for the project; the page offers Allow Docker when it is off.` | append: `This computer's Docker limit must be on too (on the computer's Approvals page, "The most DevOps may get" > "Docker"); when a Docker step is refused, the message says which of the two is off and where to change it.` |
| `docs/USER-GUIDE.md:1396` (4.21) | `**Show technical details** keeps what developers set: …whether the branch's code may use Docker (off by default; …)` | `**Notes for DevOps (technical details)** keeps …whether the branch's code may use Docker (**Branch code may use Docker**, off by default; …)`. "Show technical details" is the label of the dead `RunSettings` panel; on the Environments page the label is "Notes for DevOps (technical details)" |
| `docs/guide/guide.html` | generated from USER-GUIDE.md | regenerate: `node docs/guide/assemble-guide.mjs` (do not hand-edit; do not rebuild the PDF) |

**Code comments (not user-facing; change them so later readers are not misled, and so the grep comes back clean)**

| File:line | New wording |
|---|---|
| `apps/server/src/commands/runs.ts:288` (required, criterion 4) | `/** Run settings (Environments > Your app: how to start it > Notes for DevOps): same permission as the other Project settings (the project owner). */` |
| `apps/server/src/projections/runs.ts:5` | `Run settings (Environments > Your app; migration 1880) and run plans …` |
| `apps/server/src/commands/cards.ts:280` | `…the card follows the project's integration-tests setting (Environments > Test copies) unless …` |
| `apps/server/src/commands/integration-tests.ts:22` | `…Same permission as the other run settings (the project owner).` |
| `apps/server/src/routes/runs.ts:48` | `…environments, and the run settings of a project (Environments > Your app).` |
| `apps/web/src/lib/builder.ts:67` | `(Environments > Your app; integration tests under Environments > Test copies)` |
| `apps/web/src/components/runs/RunStepsCard.tsx:44` | `Environments > Your app: how to start it: how to start this app, in plain words …` |
| `apps/web/src/components/runs/IntegrationTestsSettings.tsx:77` | `Environments > Test copies > Tests and settings (backlog #59): …` |
| `apps/web/src/components/runs/RunSettings.tsx:78` | `The old Project settings "Run and test" panel (no page renders it since the Environments page; YourAppCard uses RunSettingsTechnical). …` |
| `packages/shared/src/workflows/schema.ts:175` | `(Environments > Your app, integration tests under Environments > Test copies)` |
| `packages/shared/src/workflows/variant.ts:264` | `(\`environment: 'project'\`, Environments > Your app)` |
| `packages/shared/src/workflows/builtin/code-v4.ts:6` | `(set from the project's integration-tests setting, Environments > Test copies …` |
| `packages/shared/src/runs/plan.ts:251` | `A service the project declares under Environments > Your app > Notes for DevOps. …` |
| `packages/shared/src/cards/fields.ts:139` | `…the project's integration-tests setting when the card is specified; …` |
| `packages/shared/src/events/run.ts:12, 89` | `The run settings of a project …` / `…BUILD.md or the run settings: …` |

All of these are comments only. Changing them changes no hash, schema or output.

**Hits that stay (list them in the card thread with the reason)**

| Hit | Why it stays |
|---|---|
| `apps/server/migrations/1880_run_settings.sql:1`, `1990_integration_tests.sql:3` | Comments in migrations that have already been applied. History is not rewritten |
| `docs/design/run-and-integration-tests.md:27,116,184`, `docs/design/deploy-run-ux-design.md`, `docs/design/environments-ux.md` | Design records of what was built at the time (environments-ux.md itself records the move) |
| `docs/investigations/*` | Investigation records (card constraint) |
| `apps/web/src/whats-new/entries/2026-10-14-*.md`, `2026-10-15-run-a-branch-guides.md` | Dated release notes (historical) |
| `docs/USER-GUIDE.md:1389` (and its guide.html copy) "it used to be under Project settings, Run and test; the old link still lands here" | Explains the move to the reader; it is correct |
| `apps/web/src/components/runs/RunSettings.tsx:85,163` `Panel title="Run and test"`, `aria-label="Run and test settings"` | The `RunSettings` component is rendered only by `runs-ui.test.tsx`, never by a page. It is not user-facing. Removing the dead panel is a follow-up (backlog suggestion), not part of this text card |
| `apps/web/src/test/runs-ui.test.tsx:579` `describe('run and test settings')` | A test title |

USER-GUIDE.md:1648 and :2380 ("Environments, Show technical details" for deploy secrets) refer to the Environments
page's own "Technical details" dialog, not to Run & test. They are outside this card.

## Options

| Option | Verdict |
|---|---|
| A. Build after GWP-1 (dependency). Change `RUN_DOCKER_PLACES.project` (the one shared constant), then the other texts and docs, and pin the per-switch wording in tests | **Chosen.** One line fixes the refusal, `aom run info` and the web panel line together. No conflict in `checkDocker`, and criterion 2 ("with A10 merged") can be tested for real |
| B. Build first: put the location in a new runner constant and change the refusal in `manager.ts` | GWP-1 rewrites the same lines and adds its own (old) location string in `shared`. The two would conflict or duplicate the location, which goes against the card's "keep the location text in one place" |
| C. Ask GWP-1's builder to fix the string inside GWP-1 | GWP-1 is already claimed in build, and this card owns the docs and grep sweep. Same builder, next card in the group: A does the same with no hand-over risk |

**Dependency recorded:** `aom block --on dependency GWP-1`.

## Design

### 1. The location string (one place)

`packages/shared/src/runs/docker.ts` (added by GWP-1):

```ts
export const RUN_DOCKER_PLACES: Record<RunDockerOff, string> = {
  project: 'Environments > Your app > Notes for DevOps (technical details) > "Branch code may use Docker"',
  // ceiling, docker_none, setup: unchanged (GWP-1's wording)
};
```

The wording follows acceptance criterion 1 exactly ("Environments > Your app > Notes for DevOps (technical details) >
\"Branch code may use Docker\""). "Your app" is the start of the card title "Your app: how to start it". Leave GWP-1's
`WHAT` sentences and the `checkDocker` frame ("this command uses Docker, which is not allowed here: …") as they are:
the server's replay-failure path and the existing tests match on "Docker".

**If GWP-1 landed in a different shape:** find the one place where the project location now lives
(`grep -rn "Run & test" packages/shared/src/runs apps/runner/src/runs`) and change that. If it is still written inline
in `manager.ts`, move it into one exported constant next to the other place strings and use that constant everywhere
the location is shown. Do not add a second copy.

### 2. Other texts

Apply the "must change" and "code comments" tables above. Every change is a string or a comment. `>` inside JSX text
in `StepCard.tsx` must be escaped (`&gt;`) or written as a `{'…'}` expression (Biome's `noUnescapedEntities`-style
lint and React both accept those).

### 3. Docs

- `docs/USER-GUIDE.md` 4.21: lines 1381, 1394 and 1396 as in the table. Keep 1389.
- `docs/RUNNER.md`: lines 2136, 3002, 3107, 3147 and 3722 as in the table.
- Regenerate `docs/guide/guide.html` with `node docs/guide/assemble-guide.mjs`. It also rewrites the contents list in
  USER-GUIDE.md; that is expected. Commit both. Do not rebuild the PDF (Playwright; a release step).

### 4. Tests (unit only)

The tests must assert **literal strings**, not import `RUN_DOCKER_PLACES`. A test that imports the constant would still
pass if the old text came back.

- **Runner** (`apps/runner/test/runs.test.ts:426`, the existing "refuses Docker unless the project allows it" case,
  project off): add
  ```ts
  expect(docker.error).toContain('Environments > Your app > Notes for DevOps (technical details) > "Branch code may use Docker"');
  expect(docker.error).not.toMatch(/Run & test|Project settings/);
  ```
- **Runner, per switch** (GWP-1's `apps/runner/test/run-docker-switches.test.ts`, or a new `describe` in
  `runs.test.ts` if GWP-1 put its cases there). Use `localDockerOff` (GWP-1's dependency) to set up three refusals:
  - project off, local on: the error contains the project location above and does **not** contain `--ceiling-docker`
    or "Docker limit".
  - project on, ceiling off: the error contains GWP-1's ceiling wording ("Docker limit" and `--ceiling-docker`) and does
    **not** contain `Branch code may use Docker`.
  - both off: the error contains both.
  - every case: `not.toMatch(/Run & test/)`.
- **Shared** (`packages/shared/test`, next to GWP-1's docker.ts tests): `runDockerOffText(['project'])` contains the
  new location, and `runDockerLine({ allowed: false, off: ['project'] })` contains it too and does not contain
  `Run & test`. This covers the web panel line.
- **Existing tests that may need the new text:** grep `apps/*/test`, `apps/web/src/test` and `packages/shared/test`
  for `Run & test`. Today there are none. If GWP-1 added a web or shared assertion on the old place, update it to the
  new place.
- Server: the two server messages keep the substrings that `handoff-checks-units.test.ts:157` ("unconfirm the check")
  and `handoff-checks.test.ts:358` ("could not run: …") assert. Those tests need Postgres, so leave them to the testers
  and say so in the handoff.

**Commands:** `pnpm --filter @aom/shared test`, `pnpm --filter @aom/runner test` (or only `runs.test.ts` and the
switches test, with a hang limit), `pnpm --filter @aom/web test`, the typecheck of runner, server and web, and Biome on
the changed files. Then `grep -rniE "run (&|&amp;|and) test" apps packages docs README.md` should return only the hits
in the "stay" table.

## Acceptance criteria → design

| Criterion | Where |
|---|---|
| Refusal names Environments > Your app > Notes for DevOps (technical details) > "Branch code may use Docker" | `RUN_DOCKER_PLACES.project` (§1), used by `checkDocker` through `runDockerOffText` |
| With A10 merged, one message per switch | GWP-1's `WHAT`/`RUN_DOCKER_PLACES` per `RunDockerOff`; pinned by the per-switch tests (§4) |
| Grep finds no user-facing "Project settings > Run & test"; remaining hits listed in the thread | "Must change" + "code comments" tables; post the "stay" table as a card comment |
| `getRunSettings`/`setRunSettings` comment no longer says "Run & test" | `apps/server/src/commands/runs.ts:288` |
| A runner unit test pins the text and fails if the old text returns | `runs.test.ts:426` plus the per-switch cases, literal strings with `not.toMatch(/Run & test/)` |
| Existing runner, server and web suites pass | Text-only changes; the asserted substrings are kept |

## Risks

- **GWP-1 changes shape in build.** The fallback in §1 covers it: change whichever single constant holds the project
  location, and never add a second copy.
- **guide.html diff noise.** `assemble-guide.mjs` regenerates the whole file. Check that the diff is limited to the
  4.21 paragraphs (plus the contents list, if it changed).
- **JSX `>`.** An unescaped `>` in `StepCard.tsx` fails lint. Escape it.

## Follow-up (outside this card)

- Remove the dead `RunSettings` panel (`RunSettings.tsx:83-97`, "Run and test") and move its tests in
  `runs-ui.test.tsx` onto `RunSettingsTechnical`/`YourAppCard`. Filed as a backlog suggestion.
