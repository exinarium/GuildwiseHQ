# End-to-end tests

Playwright specs that run against a real server, a real database, a mock-adapter runner and a real browser. They share one
stack and run in one worker, in the order the projects in `playwright.config.ts` declare.

## Tester shift setup

Follow these steps in order. Run every command from the repository root (the worktree). Nothing here needs a question to
anyone: when a check fails, step 10 says whom to ask for what.

1. **Toolchains.** `node-nvm 22.23.4`, `pnpm-12.8.1`, `gwp-core-caa6a44` (cached dependencies),
   `gwp98-hosted-app` (the hosted build). Do not run `pnpm install`.
2. **Copy the cached dependencies** (instead of installing): `bash e2e/scripts/copy-cached-deps.sh`. It refuses when the
   cache's `pnpm-lock.yaml` differs from this worktree's and says so. The build needs no hand step: before your shift
   the runner builds the worktree (`apps/runner/dist`, `apps/server/dist`, `apps/web/dist`) from the card's current
   commit and rebuilds it when a source outside `e2e/` and `docs/` changed. The progress shows `Built the worktree for
   E2E at <commit>` or `Build up to date at <commit>`; a failed build returns the card to the queue as a preparation
   problem, not as a test failure. The setup also checks that the three builds belong to the sources under test and
   rebuilds them or stops with one line (see *Running E2E in a box*).
3. **Environment.** In a tester shift the runner already sets `AOM_E2E_DIR`, `AOM_AGENT_TMP_ROOT` and
   `PLAYWRIGHT_HTML_OUTPUT_DIR`; do not override them. Add `AOM_E2E_RESULTS="$TMPDIR/e2e-results"`. The runner
   **Browser.** On a platform whose Chromium download is pinned in the runner (`PLAYWRIGHT_CHROMIUM` in
   `apps/runner/src/toolchain/pins.ts`), the Development environment check installs Playwright's Chrome Headless Shell,
   checksum-verified, into the shared cache `<toolchainsRoot>/playwright-browsers` (by default
   `~/.local/share/guildwise/toolchains/playwright-browsers`). The runner then sets `PLAYWRIGHT_BROWSERS_PATH` to it in
   tester shifts. Do not run `playwright install` and do not override the variable. On a platform that is not pinned
   (Check again shows *Playwright Chromium* as skipped, "not managed on this platform"), the runner installs no browser and
   sets no `PLAYWRIGHT_BROWSERS_PATH`: ask DevOps for the browser
   (`aom devops "install Playwright's chromium-headless-shell for revision <rev> and tell me its PLAYWRIGHT_BROWSERS_PATH"`).
   Outside a shift set `AOM_E2E_DIR` yourself and install the browser with
   `pnpm exec playwright install chromium-headless-shell`.
4. **Services and ports.** The project's *Local test services* setting must declare the ports the suite connects to, and
   must not declare the ports the harness listens on (every shell of a shift bridges each declared port, so a declared port
   cannot be bound).

   | Service | Port | Declared? |
   |---|---|---|
   | Postgres | 127.0.0.1:5433 | yes |
   | Mailpit web / SMTP | 127.0.0.1:8025 / 1025 | yes |
   | Hosted build | 127.0.0.1:4710 | yes |
   | E2E server | a free port per run (or `AOM_E2E_PORT`) | **no** (the suite starts it) |
   | TLS proxy | 4711 | **no** (the suite starts it) |
   | Docker journey containers | 4720-4723 | no (Docker runs outside tester shifts) |

   Docker is not available in tester shifts. The Docker projects are run by DevOps (step 6a).
5. **Preflight** (one `ready` / `NOT READY` line per check, exit code 1 when any check is not ready):
   `aom-env --timeout 5 -- pnpm -C e2e preflight --no-docker`. Every line must be `ready` (docker shows `skipped`). If not,
   go to step 10. `--no-hosted` skips the hosted build and TLS proxy checks.
6. **Full suite**, in one Bash call (the harness's own listeners live only in that call):
   `aom-env --timeout 40 -- sh -c 'export pnpm_config_verify_deps_before_run=false; pnpm -C e2e full:shift; pnpm -C e2e summary'`.
   `full:shift` sets `AOM_E2E_NO_DOCKER=1`, which leaves the Docker projects and `storage-vault` out and lists them
   in the report as "not run here". Baseline outside the sandbox at `caa6a44f`: 154 passed, 5 failed, 19 skipped, 201 did not run, 13.2 min
   (that includes the Docker projects).
   - **Suite and regression cards.** The runner runs the whole suite itself as a job, in batches, outside the sandbox
     (Docker projects included when the computer has Docker; otherwise they are listed as "not run: no Docker"). The
     tester reads the results in `$AOM_SUITE_RESULTS` (`summary.json`, `tests.json`) and does not rerun the suite.
   - **6a. Projects outside the session.** (Docker projects, `storage-vault`, `approval-passkey` and the local-approval
     tests, see [Agent sessions and local approvals](#agent-sessions-and-local-approvals).)
     `aom devops "run pnpm -C e2e outside-shift outside the sandbox at <commit> and send me its output"`.
     Record DevOps's result (command, commit, the per-project lines and `outside-shift: PASS|FAIL`) in the card and as a
     separate line in your report. Do not wait for the answer; finish the rest first. A full regression is `full:shift`
     plus `outside-shift`.
7. **Regression subset:** `aom-env --timeout 20 -- pnpm -C e2e regression -- --project=<name> [--project=<name>]`. Dependencies
   of a project run automatically; `pnpm -C e2e regression -- --list` shows the names. A Docker project, `storage-vault`,
   `approval-passkey` or a local-approval test goes to DevOps (6a): inside a session it skips with the local-approval reason.
8. **Results and logs.** `$AOM_E2E_RESULTS/results.json` (counts), `$AOM_E2E_RESULTS/test-results/` (traces, screenshots),
   `$AOM_E2E_RESULTS/screenshots/`, `$AOM_E2E_RESULTS/report/` (HTML; in a shift `$PLAYWRIGHT_HTML_OUTPUT_DIR` wins and
   lies inside `$AOM_E2E_DIR`, which the next run deletes). Server log `$AOM_E2E_DIR/server.log`, runner logs
   `$AOM_E2E_DIR/runner*.out.log`. `$TMPDIR` is emptied at shift end: attach what must be kept.
9. **Report.** `pnpm -C e2e summary` prints `passed N, failed N, skipped N, did not run N, flaky N, duration N min`, the
   failed titles, the did-not-run count per project and the "not run here" lines. Paste it with DevOps's Docker result.
   On a suite or regression card, report from `$AOM_SUITE_RESULTS` instead: the job already ran the suite.
   Known failures that also occur outside the sandbox (ceo-chat "Archive all", devops AC4, release-docs-prep AC2/AC9,
   business-card-types Software view) are reported as failures. Never skip or change a spec to make a run green.
   - **Storage vault test in a tester shift.** `storage-vault.spec.ts` (the vault folder of Storage connections) needs its
     test runner to clone a new organization vault. That needs the owner's local approval, which the runner never writes
     from an agent session; in a shift its log shows `could not hold the command for a local approval: the local approval
     settings are never written from an agent session`. Option chosen: leave the project out (`full:shift`, "not run here"
     with that reason) and skip it with the same reason on a direct run inside an agent session (`IN_AGENT_SESSION`);
     DevOps runs it with `outside-shift`. Outside a shift the spec writes the approval into its own runner's policy folder
     (`$AOM_E2E_DIR/runner-storage-vault-policy`) before the first start, never into `~/.config/aom-runner`.
   - **Other vault specs.** Every suite runner has its own policy folder `<runner home>-policy` in `$AOM_E2E_DIR`, never
     `~/.config/aom-runner`; global teardown removes the folders. Outside a shift, research, architect, interests,
     interests-migration, ranking, devops and project-convert register their git vaults before the runner starts and write
     the owner's approval for exactly those vaults into that folder (`approveVaultsBeforeStart`, `support/vault.ts`). In a
     shift their vault tests are **skipped** with the local-approval reason; the projects stay in the run because other
     projects depend on them. ranking's first two tests and devops AC1, AC5a-c and reset still run. business-terms has no
     runner, so nothing waits for an approval there.
10. **When a preflight line is `NOT READY`:**

    | Line | Ask | For |
    |---|---|---|
    | dependencies, build | yourself, then DevOps | build: `node scripts/build.mjs`; if the lockfile differs: `aom devops "refresh the gwp-core cache"` |
    | scratch | DevOps | `aom devops "check the runner version: AOM_E2E_DIR is not writable"` |
    | test services | the project Owner | add or remove the port in Project settings > Local test services (applies from the next shift) |
    | postgres, mailpit, smtp, hosted build | DevOps | `aom devops "start <service> on <port>"` |
    | app port, tls proxy | yourself | a stale E2E server or proxy still runs, or the port is declared (remove it, see 4) |
    | docker | DevOps | run `pnpm -C e2e docker` outside the sandbox |

    Do not stall: send the request, record that part of the run as not run, and carry on with the rest.
11. **Hosted build and HSTS.** The HSTS spec is `hosted-edge.spec.ts` in guildwise-cloud. `e2e/support/tls-proxy.ts` is a
    transparent TLS proxy: it terminates TLS with a per-run certificate (trusted through `NODE_EXTRA_CA_CERTS`) and never
    adds, changes or removes a response header, so the check passes or fails on the hosted build's own
    `Strict-Transport-Security` header. A hosted build started with an `http` public origin sends none, and the check then
    fails on the missing header: that is the build's real behaviour. Use it as
    `node e2e/with-tls-proxy.ts -- <command>` (it sets `HOSTED_TLS_URL`), or as `e2e/hosted-global-setup.ts` in a hosted
    Playwright config.
12. **Seeding.** The setup creates `admin@e2e.test` (owner of an organization) and `platform@e2e.test` through the server's own
    CLIs, only when they are missing, so `pnpm -C e2e seed` can be repeated. For a hosted database run
    `pnpm -C e2e seed --database-url <url> --app <built app dir>`. Test-only passwords are in `support/env.ts`.

13. **E2E changes required.** When the shift prompt has an *E2E changes required (tasks)* section, each numbered entry
   is a change to an existing spec that the card needs (builders never change specs). Make exactly that change, commit it
   on the card branch, run the affected spec(s), and report every entry on `aom test pass|fail` with
   `--e2e-change-made <n>` (the runner finds the commit) or `--e2e-change-not-made "<n>: <why>"`. The report is refused
   while an entry is not accounted for.

## Running E2E in a box

In a tester box `node_modules` is read-only. Before every `pnpm run`, pnpm checks whether the installed dependencies are
up to date and, when it thinks they are not, starts an install. That install writes the bin shims and fails with
`ERR_PNPM_CMD_SHIM_CHMOD`. (Vite's default config loader also writes into `node_modules/.vite-temp`; the web and desktop
builds use `--configLoader runner` for that reason.)

- **Build:** `node scripts/build.mjs`. Never `pnpm build` in a box. It first compares `pnpm-lock.yaml` with what is
  installed, then builds server, web and runner with pnpm's own check switched off for that one command, and checks
  that every `dist` is current. `node scripts/build.mjs --check` only prints the state of each app.
- **`e2e` or `e2e:run`:** set `pnpm_config_verify_deps_before_run=false` for the command, for example
  `pnpm_config_verify_deps_before_run=false pnpm -C e2e e2e`. `e2e` runs the build above and then all specs. `e2e:run`,
  `full:shift` and `regression` have no build step; the stale-build guard builds when needed.
- **The stale-build guard.** Each build writes `dist/.build-stamp.json` holding a key of the sources (everything tracked
  outside `e2e/` and `docs/`, including uncommitted edits to tracked files). Before any server starts, the setup compares
  it with the work copy. The outcomes are: the builds are current (nothing happens), `e2e build: rebuilt <apps> in <n>s`,
  or one line that starts with `E2E build:` and names the command, for example
  `E2E build: apps/web/dist is missing (no dist/index.html): run: node scripts/build.mjs`. No spec runs against an old
  build.
- **The lockfile differs.** The line says `pnpm-lock.yaml differs from what is installed in node_modules ...: an install
  is needed`. In a shift run `aom devops install pnpm`; elsewhere `pnpm install --frozen-lockfile`. Do not run
  `pnpm install` in the box.

## Agent sessions and local approvals

- **The rule.** `IN_AGENT_SESSION` in `support/env.ts` is the only place that reads the shift variables. Every spec and
  helper that must know whether it runs inside an agent session imports it; none reads the variables itself. The runner
  never writes local approval settings (approvals, grants, a local yes or no on a held request) from an agent session
  (`assertNotAgentSession`), and the owner helpers in `support/runner.ts` refuse the same way. No spec or helper sets,
  clears or fakes the shift variables to get around it.
- **What skips inside a session**, with the shared reason `LOCAL_APPROVAL_REASON`:
  - `storage-vault` and `approval-passkey`: the whole spec.
  - the local-approval tests of `devops`, `devops-cancel` (its three local-yes tests), `hygiene`, `test-loop` ("app not
    deployed": the step where the DevOps request is done and the card goes on to finalize; the park itself runs
    everywhere), `research`, `architect`, `interests`, `interests-migration`, `ranking`, `project-convert`, `phases` (AC4 and AC5: the
    deploy follow-ups need a DevOps shift), `run-steps` (the two DevOps scan tests) and `journey-waits` (its local-yes tests).
- **The outside-session command.** `pnpm -C e2e outside-shift` runs exactly these projects (and the Docker projects).
  Inside an agent session it refuses to start (exit code 2) and runs nothing. Outside, it prints the summary, one
  `ran` or `NOT RUN` line per project and a last line `outside-shift: PASS` or `outside-shift: FAIL`.
- **Who runs it.** DevOps or the owner, outside any shift. A tester asks
  `aom devops "run pnpm -C e2e outside-shift outside the sandbox at <commit> and send me its output"` and records the
  command, the commit and the result in the card.
- **Full regression** = `full:shift` (in the shift) plus `outside-shift` (DevOps or the owner). The report lists
  `storage-vault` and `approval-passkey` as run, with their result, from the `outside-shift` run.

## Database and port of a run

Every run gets a database and a port of its own, so two runs on one workstation (two tester shifts) do not break each other.

- **Database.** `AOM_E2E_DB` if set: it is dropped and created at setup and kept afterwards, as before. Otherwise
  `aom_e2e_<AOM_TEST_RUN_ID>` when the runner gives a run id, else `aom_e2e_w<12 hex>` derived from the worktree path (stable
  per worktree). The harness creates it, marks it with the database comment `aom-test-run <time>`, and drops it at the end of
  the run, pass or fail.
- **Leftovers.** A run that was killed leaves its marked database. The next run from the same worktree replaces it. Every
  per-run setup also drops marked `aom_e2e_*` databases older than 12 hours (the stale limit). A database without the
  marker (the legacy `aom_e2e`, anything made by hand) is never dropped. If an unmarked database has the run's name, the
  setup stops and says so.
- **Port.** `AOM_E2E_PORT` if set. Otherwise a free loopback port, picked once per run. The test environment's `BASE_URL` /
  `API_URL` are the card's deployed app, not the E2E stack: the suite starts its own server and never binds those ports.
- **Pinning.** `AOM_E2E_DB=<name> AOM_E2E_PORT=<port>` use exactly those values. Pin both for `AOM_GUIDE_KEEP` /
  `AOM_GUIDE_REUSE`, and set `AOM_E2E_DB` for `pnpm -C e2e seed` against a run's database (a per-run database is gone
  after the run).
- **Log.** The setup prints `e2e stack: database <name> (<source>), server <url>` and the summary prints `stack: <database> on <url>`.
- Two runs from one worktree at once, without a run id, share the name: pin `AOM_E2E_DB` for the second.

## Mail of a run

Concurrent runs share one Mailpit (`AOM_MAILPIT_API` / `AOM_E2E_SMTP_URL`; in a tester shift the shared Mailpit from
`test-services.env`), so every run has a mail tag of its own and the mail helpers act only on that run's messages.

- **Tag.** `AOM_E2E_MAIL_TAG` if set (1-24 of `[a-z0-9]`; pin it to reuse a pinned database's accounts). Otherwise random,
  picked once per run. The setup prints it on the stack line: `e2e stack: ..., mail tag <tag>`.
- **Addresses.** `runEmail('<name>')` from `support/env.ts` gives the run's address `<name>+<tag>@e2e.test`
  (`runEmail('<name>', 'client.example')` for another domain). `MEMBER`, `ORGMEM`, `NEWORG`, `BIZORG`, `RANKMEM`,
  `SCHEDULER` and the combined run's `person()` use it. Any address a spec sends mail to must come from `runEmail`.
- **Helpers.** `waitForMail`, `waitForMailMatching`, `runMail` (this run's mail now, for "nothing was mailed" checks) and
  `deleteMailFor` in `support/mail.ts`:
  - a tagged address: only messages to exactly that address;
  - an `@e2e.test` address without the run tag: refused (`... is shared between runs: use runEmail('<name>')`);
  - any other address (display addresses such as `@demo.local`, which guide screenshots and videos show and so carry no
    tag): only messages that link to this run's `BASE_URL`. Mail without such a link is never returned or deleted.
- **Deleting.** `deleteMailFor` deletes the run's own messages by their IDs. No helper deletes all mail or all mail for a
  shared address, and specs never call the Mailpit API directly.
- **Why a tag.** A Mailpit per run cannot work in a tester shift (one shared Mailpit, no containers), and a test-only
  mail header would change the production sender. A plus tag needs neither.

## A test's limit follows its waits

A test that waits for several things can have waits whose own limits add up to more than the test limit (120 s), and a busy
computer then stops it in the middle of a step that is still fine. `withWaitBudget(limitMs, wait)` in
`support/wait-budget.ts` fixes that in one place: while a wait runs, the limit of the running test is raised to cover the
wait's own limit (plus 5 s), and when the last overlapping wait ends the test keeps only the time it really waited. Code,
page actions and assertions between waits count against the normal limit.

- `waitFor` (`support/db.ts`) uses it, and so does every local poll helper with its own deadline. A new poll helper must
  wrap its loop in `withWaitBudget(<its own limit>, ...)`; a helper with no limit of its own must not.
- Each wait keeps its own limit and message: a wait that never ends still fails inside itself.
- `TEST_TIMEOUT_CAP_MS` (15 minutes) is the upper limit of a whole test; a test that set a higher limit is never lowered.
- Outside a running test (global setup, worker fixtures, scripts, unit tests) the wait just runs.
- Inline `expect(...).toX({ timeout })`, `expect.poll` and `page.waitFor*` in a spec are not covered.

## Unit tests of the harness

`pnpm -C e2e test:unit` (node:test): seeding, test-services declaration, TLS proxy, preflight, summary, journey containers,
the wait budget (`wait-budget.test.ts`), the mail helpers (two runs on a fake Mailpit; `AOM_E2E_MAIL_LIVE=1` adds a check against the real Mailpit) and the Docker
switch in `playwright.config.ts`.
