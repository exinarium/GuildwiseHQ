# Core CI can be started by hand (workflow_dispatch on ci.yml)

## Question

Can `.github/workflows/ci.yml` get a `workflow_dispatch` trigger so CI runs on any branch without a pull request,
with the same jobs as a pull request run, the existing `push` (main) and `pull_request` triggers unchanged, and
nothing else in CI changed? What else in the file depends on the event type and would need a fallback?

## Findings

### Current triggers (ci.yml, lines 12-15)

```yaml
on:
  push:
    branches: [main]
  pull_request:
```

### Model: the hosted repository's ci.yml

```yaml
on:
  push:
    branches: [main]
  pull_request:
  # Bot pull requests opened with GITHUB_TOKEN (disposable-domains.yml) trigger no pull_request run; that workflow
  # dispatches this one on its branch instead, and the result shows on the pull request's commit.
  workflow_dispatch:
```

A bare `workflow_dispatch:` with no inputs, below the other two triggers, with a comment that says why. Its
concurrency differs (`ci-${{ github.ref }}`, always cancel), but that is not part of this card.

### Everything in ci.yml that reads the event

| Place | Expression | On workflow_dispatch |
|---|---|---|
| `concurrency.group` (line 21) | `ci-${{ github.workflow }}-${{ github.event.pull_request.number \|\| github.sha }}` | `pull_request.number` is empty, so the group is `ci-CI-<sha>`. Valid, no error. |
| `concurrency.cancel-in-progress` (line 23) | `${{ github.event_name == 'pull_request' }}` | `false`: a manual run never cancels another run. |
| `desktop` step `if:` (lines 187, 198) | `runner.os == 'Linux'` | Not event-dependent. |
| Job-level `if:` | none | All seven jobs run on every event. |
| `github.base_ref`, `github.head_ref`, `github.event.*` elsewhere | none | n/a |

Jobs (all unconditional): `boundary`, `audit`, `checks`, `shared-web`, `runner`, `desktop` (matrix
ubuntu-24.04 / macos-15 / windows-2025), `server`. `actions/checkout` with no `ref:` checks out `github.ref`/`github.sha`,
which on a dispatch is the head of the chosen branch. No step uses a secret and the token is read-only, so the
fork-safety note in the header comment still holds (dispatch needs write access to the repository anyway).

### Concurrency behaviour on a manual run (no change needed)

- Manual run on a branch: group `ci-CI-<head sha>`, no cancellation. Valid.
- If a run with the same sha is already running in the same group (for example a push-to-main run of the same
  commit, or a second dispatch of the same commit), the new run waits as *pending* until the first finishes; a third
  one replaces the pending one. That is GitHub's normal queueing, not a failure, and it never cancels a pull
  request run (those use the PR number as the group).
- Pull request runs keep their own group and their cancel-on-new-push behaviour; push-to-main runs are unchanged.

### Difference worth knowing (not a defect)

A `pull_request` run tests the merge commit `refs/pull/<n>/merge`; a manual run tests the branch head as it is.
The acceptance criteria ask for exactly this ("job results otherwise reflect the code on that branch").

### Where the "Run workflow" button appears

GitHub shows the button only when the workflow file on the repository's **default branch** has
`workflow_dispatch`. Until the change reaches the default branch, start it with
`gh workflow run ci.yml --ref <branch>` (or `POST /repos/{owner}/{repo}/actions/workflows/ci.yml/dispatches`
with `{"ref":"<branch>"}`) against a branch that contains the change. The dispatched branch's own copy of ci.yml is
what runs.

## Options

1. **Add a bare `workflow_dispatch:` only (recommended).** One added trigger plus a one-line comment. The concurrency
   and job conditions already work on a manual run, as shown above.
2. Also rewrite the concurrency group to `github.ref` like the hosted repository. Rejected: it changes push and PR
   behaviour, which the card forbids, and no fallback is needed.
3. Add inputs (for example a job filter). Rejected: the model has none and the card asks for the same jobs as a PR.

## Recommendation and design

### File to change

`.github/workflows/ci.yml` only. Change the `on:` block to:

```yaml
on:
  push:
    branches: [main]
  pull_request:
  # Start CI by hand on any branch: Actions > CI > Run workflow, or gh workflow run ci.yml --ref <branch>.
  workflow_dispatch:
```

Everything else in the file stays byte-identical: header comment, `permissions`, `concurrency`, all jobs and steps.
(The `audit` job comment "it runs on the pull_request and main pushes above, as every job does" stays as it is; the
job also runs on the manual trigger, and the comment's point, that `audit` adds no trigger of its own, still holds.)

No other workflow (`codeql.yml`, `dco.yml`, `desktop-release.yml`, ...) is touched. No data model, API or
application code is involved.

### Verification for the builder

- `actionlint` is not installed on this workstation; parse the file instead, for example
  `node -e "require('yaml').parse(require('fs').readFileSync('.github/workflows/ci.yml','utf8'))"` if the `yaml`
  package resolves from the workspace, or `python3 -c "import yaml,sys; yaml.safe_load(open(sys.argv[1]))" .github/workflows/ci.yml`.
  Check the parsed `on` keys are `push`, `pull_request`, `workflow_dispatch` (note: some YAML 1.1 parsers turn the
  key `on` into `true`; that is expected and harmless for GitHub).
- `git diff <base>...HEAD --stat` shows only `.github/workflows/ci.yml`, two added lines, no removed lines.
- The live run cannot be started from the sandbox. The builder (or tester) asks DevOps or the owner to run
  `gh workflow run ci.yml --ref <card branch>` and to report the run URL, event (`workflow_dispatch`) and job list,
  and says in the handoff which path was used.

### Risks

- Very low. A manual run on the same sha as a running push-to-main run queues instead of running in parallel;
  acceptable and documented above.
- The "Run workflow" button is absent until the change is on the default branch; testers must use `gh workflow run`.

### Acceptance criteria mapping

| Criterion | How the design meets it |
|---|---|
| ci.yml declares `workflow_dispatch` next to unchanged `push`/`pull_request` | The `on:` block above; push and pull_request lines untouched. |
| Manual run on development has the same job list as a PR run | No job has an `if:`; the only `if:`s are `runner.os` step checks. All seven jobs (nine with the desktop matrix) run on every event. |
| Manual run completes without event-type errors | Concurrency falls back to `github.sha`; `cancel-in-progress` evaluates to `false`; nothing reads base/head refs or PR fields elsewhere. |
| PR still triggers ci.yml with the same jobs | `pull_request:` and concurrency unchanged. |
| Push to main still triggers as before | `push: branches: [main]` byte-identical in the diff. |
| Diff touches only ci.yml; nothing in CI added or removed | Two added lines in the `on:` block only. |
