---
title: Phases and follow-ups
summary: Creating phases, adding cards, when a phase is done, follow-ups, deploy and regression.
keywords: [phase, follow-up, deploy, regression, release, shipment]
order: 12
---

A **phase** is a named slice of work you want to ship together: "Phase 2: autosave" or "Sprint 3". When all the cards in a phase are finished and merged, you decide what happens next: deploy, run regression tests, or something custom. Nothing runs until you approve.

## Setting up {#setting-up}

To set up what can happen after a phase is done, open the project's **Environments** page (in the sidebar, under the board). Where your app runs is set up there, in one place: see [Environments](/help/phases#delivery-recipes). The phase-specific parts are:

- **What a new phase does when it is finished** (on the Environments page, under **Rules**): the list every new phase starts with, for example "Release to the test site, then to the live site (it waits for you)". A follow-up that releases picks an **environment**, not a technical target. Click **Save** after changing it.
- **New phase** (project settings, **Phases**): enter a name and a description, set the follow-ups, then **Create phase**.

Deploy and regression follow-ups need a repository on the project, and regression needs a test stage. In research projects or projects without repositories, **Add deploy** and **Add regression run** are greyed out (a phase has at most 10 follow-ups; **Add custom** is the third kind).

## Creating a phase {#creating-a-phase}

To create a phase:

1. Open the project's settings and go to **Phases**.
2. Click **New phase**.
3. Enter a name and an optional description.
4. Set the follow-ups that should happen when it is done (it starts with your defaults).
5. Click **Create phase**.

Cards join the phase afterwards: from the card's own page, or with **Add a card** on the phase page (reached from the list in the same settings section).

You can also let the BA propose a phase during intake: it will suggest the cards and follow-ups, and you confirm them on the desk.

## Phase done {#phase-done}

A phase is **done** when:

- Every card is finalized and its work is live on main, OR
- The card is closed by hand or cancelled.
- Research cards count as done when their note is published.
- Cards that arrived as a pull request count once the Guildwise app sees the pull request merged (it checks every few minutes).

With [expert mode](/help/testing-and-finalization#expert-mode) on, and if the Guildwise app cannot see the merge (a squash merge or deleted branch), click **Mark merged** on the phase page.

Full E2E suites that run after a merge never delay a phase: they are listed as passed, failed or still running.

## The "phase done" desk item {#followups}

When all cards are done, your BA writes a report and the desk shows a **Phase done** item titled like "PH-1 Autosave is done: approve 2 follow-ups?".

You can:

- **Edit follow-ups**: add, remove, reorder or change deployment targets, then **Save**.
- **Approve all N** (or **Approve the follow-up** when there is one): the follow-ups run in order, one at a time.
- **Reject**: nothing runs.
- **Reopen phase**: give a reason and the phase waits for its cards again (possible until you approve).

With no follow-ups the item is just an acknowledgement (**Acknowledge**).

If no BA is online (none hired or offline for 15 minutes), the server writes a template report so you are never left waiting.

## What runs after you approve {#what-runs-after}

Once you approve, the follow-ups are locked and run one at a time in order:

- **Deploy**: becomes DevOps request(s) with the target's details.
- **Regression run**: becomes a regression card pinned to the computer you just deployed, testing against that target.
- **Custom item**: goes to DevOps, a tester or the BA.

If any follow-up fails, the ones after it are skipped. At the end, a **Phase results** notice lists each result with evidence (pinned when something failed); click **Acknowledge** to close it.

The phase page shows live progress, the DevOps requests, regression cards and the full results thread.

## Environments: where your app runs {#delivery-recipes}

The **Environments** page of a project (sidebar, under the board) has one place for everything about running your app:

- **Your app: how to start it.** The steps that start the app. Test copies and environments on a computer that does not already run use them. Press **Scan with DevOps** (it reads the project and suggests the steps and the environments; it asks real questions with fields, and nothing is saved until you press **Use this**) or **Set up myself**.
- **Test copies**: one temporary copy per card, thrown away after the card. It shows how many run now and how long a failed copy is kept.
- **Environments**: the **test site** (always on, updates by itself after each merge), the **live site** (goes out only when you release it, after the test site is healthy, and you approve every release) and any extra site (a demo, a second live site). Each card shows the place it runs, its address, when it updates, its rules, and three steps: **Saved**, **Tried**, **Approved**. **Add an environment** is always there. A card has **Update now** or **Release**, and a **More** menu with **Edit**, **Change server** (or **Change computer**, for a place on this computer), **Go back to an earlier version** (on the live site, once approved) and **Remove**. **Move to a new server** is a button on the card where the place can move.
- **Places**: the computers and servers the project uses, each listed once, with what uses it and whether it can be reached. **Add a server** uses a sign-in this computer already has, or **Connect a new server** (address, user name, then a password used once, a key file, or a key you paste into your hosting panel; Guildwise shows the server's fingerprint for you to confirm first). A place nothing uses can be removed (optionally with Guildwise's own key on the server); a place an environment still uses is blocked until that environment changes its server or computer. A place that looks like another one offers **Merge**. **Move to a new server** copies the app and its data to another server and keeps the old one as a standby until the Owner retires it.
- **Rules** and **History**.

**What is already running is found first.** When you add an environment Guildwise looks at the place (read-only) and lists what it found: a Docker app, or an app that runs directly on the machine (a system service, a pm2 process or a program), with its folder and port. If it is not there, **My app is somewhere else** takes a folder, and the page says where it looked. Then it shows **Found and will be used**, **Each update will** and **Will not be touched**.

**How new versions get onto a server.** For a Docker app on a server you choose: **Build here and copy it** (the default), **Download a ready-made app from a registry**, or **Build it on the server**. For an app that runs directly on the machine each update gets the new version, builds it in a new folder, switches to it and restarts it the way you confirmed (the service, pm2, or a command), and keeps the last versions so you can go back. Docker apps and direct apps use the same cards.

**Try, then approve.** Press **Try it without changing anything** on each environment (it checks and prints what it would do), then the Owner presses **Approve**. Approval needs a successful try of exactly that version. Guildwise only restarts the app, never stops the database or the rest, backs up the database first when asked, and puts the previous version back if the site does not become healthy.

**Remove.** Removing an environment, a place or an old draft always says what happens and what is not touched: the running app is left exactly as it is.

The page also has a **Releases** switch, **On** or **Paused**. Pausing asks "Pause releases?" and stops automatic updates after a merge, the **Release** and **Update now** buttons, and deploy follow-ups that use these environments. Secrets and other technical details sit under **Show technical details**.

- **You approve one exact version** with **Approve** (only the Owner). If anything changes afterwards it needs a new approval and nothing deploys from it meanwhile.
- **A model never runs a deploy command.** It can only ask Guildwise; Guildwise checks the approved version and the rules (a test site healthy on the same version, tests passed, a time window, a freeze), and your computer runs the steps itself. Secrets are named in the setup, set on your computer and never stored on the server or in the vault.

## CI checks {#ci-checks}

The **CI checks** block on the Environments page holds your repositories' own CI steps, so Guildwise can run them before a gated release. It has one section per repository of the project: a hosting repository and the core repository it carries as a submodule each get their own.

- **A job** is a named list of **steps**, run in order. Each step has a name and a command, and can have its own folder (relative to the repository; it replaces the job's folder for that step). A job can have a working folder, a timeout and a **test Postgres** (the same test database the tester uses).
- **Variables:** a job and a step can set plain variables, edited as `NAME=value` lines (at most 40, values up to 2000 characters). A step gets the job's variables, then its own (the step wins); the test Postgres URL and granted secrets always win. Names that change how a program starts or that Guildwise manages itself (`PATH`, `HOME`, `LD_*`, `DYLD_*`, `BASH_ENV`, `ENV`, `IFS`, `NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `GIT_*`, `AOM_*`, `npm_config_*` and similar) are refused, as variables and as secret names; the test Postgres URL can go in an `AOM_*` variable such as `AOM_TEST_DB_URL`. A variable cannot have the name of a secret the job asks for or of its test Postgres URL variable. The change list for approval names the variables that were set, changed or removed, never their values.
- **Where it lives:** each repository's CI checks are one file in the project vault, `delivery/ci/<repository>.yml`. Nothing is written into your repositories, and the CI checks never change the delivery recipe.
- **Approval:** a new or changed file waits for the Owner's approval of that exact version. Any change, even one step, needs the Owner again. Only the Owner approves, removes CI checks and grants secrets.
- **Secrets:** a job only names the secrets it needs (for example `NPM_TOKEN`); a name stays "needs the Owner's grant" until the Owner grants it for that job. A file that holds a secret value is refused.
- **Covered or not checked:** the block says which repositories are checked (they have approved CI checks). A repository without CI checks is simply not checked; that is not an error.

**Running CI checks.** **Run CI now** runs a repository's approved CI checks on the newest commit of its working branch, on one of your computers (Linux with bubblewrap):

- **The private space only.** Every step runs in the same private space as the handoff checks, never on your computer itself, with no network except the job's own test Postgres. Without the private space, nothing runs and the result says so.
- **In order.** Jobs run in the order they are listed, and the steps of a job one after the other (like GitHub's `bash -eo pipefail`). A failing step stops its job; the other jobs still run, so the result is complete.
- **A throwaway Postgres.** A job with a test Postgres gets its own, removed afterwards; `DATABASE_URL` (or the variable you named) points at it.
- **Secrets.** A job gets a secret only when the Owner granted it for that job **and** said yes on the computer for exactly this version of the CI checks. Secrets are masked in every log. Masking is best effort: a step that prints a secret changed (reversed, encoded) is not caught.
- **Results.** Each job shows passed or failed, how long it took, the step that failed and the end of its log; the full log stays on the computer. A result is kept per commit and CI checks version: the same commit is not run again unless you choose **Run again**, and a changed version runs anew. "Could not run" means the computer could not run it (a missing tool or package, no Docker for the Postgres), not that the code is broken.
- `$GITHUB_ENV`, `$GITHUB_OUTPUT` and `uses:` actions do not exist here.

### Waiting for CI before an update {#ci-gate}

An environment can wait for the CI checks before it updates: tick **Wait for CI checks to pass before this updates** when you add or edit it (a new test site has it on by default once a repository has approved CI checks), or add `{ checksPassed: ci, sameCommit: true }` to its gate in the recipe. It shows under **Rules** like any other rule.

- **Every repository in the version.** Before such an environment updates, Guildwise runs the CI checks of the repository it deploys, on the exact commit, and of every repository of the project that commit carries as a submodule, on the commit it pins. A repository without approved CI checks is listed as "not checked". A result only counts for that exact commit and that approved version of the CI checks; a commit that already has a passing result is not run again.
- **Waiting for CI checks.** While the runs go, the update waits and the environment card says **Waiting for CI checks**, with each repository and its state. Nothing else of the rules changes: releases you approve, signing, a paused Releases switch and time windows still apply on top.
- **Blocked: CI failing.** When CI fails, the update does not go and the card shows **Blocked: CI failing in** the repositories that fail. The Owner gets **one** Desk item, "<Environment> is blocked: CI fails in <repository> on <commit>", listing each failing repository with its failing jobs and steps, the end of their logs (secrets masked) and a link to its CI checks. A later failing merge updates the same item; there is never one item per merge. The item stays in **Waiting on you** until CI passes again, when it closes itself.
- **CI passes again.** After a merge, CI runs again on the new commits (an environment that updates only on request re-checks the newest commit of the working branch); a repository whose commit did not change keeps its result. Guildwise also re-checks a waiting update when a CI run finishes, when CI checks are approved and at least once a minute. Once every repository passes, the waiting update goes ahead by itself with exactly the version that passed, the card clears and the Desk item closes with "CI passes again". If the waiting update is cancelled instead, the item closes with "No deploy waits for CI any more".
- **Could not run.** A CI run that started but could not run (a missing tool or package, no Docker for the Postgres) counts as failing and is asked again only on the next merge or update request, not on every re-check. When no computer of the project can run CI (CI runs on Linux) or the project has no vault, the update is blocked with "CI could not run" and the reason; it is asked again on every re-check, so the run starts by itself once such a computer is online, and an unchanged answer records nothing new.
- **Always closed when unsure.** An environment that waits for CI does not update while no repository has approved CI checks (the recipe lint warns about this), nor while the submodule commits of the version cannot be read. The Releases page and release readiness read the same CI results, for the exact commit on the test site.
- An environment without the CI rule updates exactly as before and starts no CI runs.

### Run CI now and the fix card {#ci-manual}

Let the cards finish, run CI once by hand, and turn what fails into one card.

- **Run CI now** is on the card of an environment that waits for CI, through its own rules or an organization rule (in the **...** menu, or in the **Blocked: CI failing** banner) and on the open "is blocked" Desk item. Only the project owner and its managers (and the organization's Owner and Admins) see it.
- **Which commits.** It checks the commits the next deploy of that environment would use: the waiting update's commit when one is blocked (the commit that deploys once CI passes), otherwise the commit the next update would build (normally the newest commit of the working branch), plus every submodule repository on the commit it pins. It is the same check as the automatic one, with fresh runs: a result that already exists for that commit is run again, and a run still going is joined, not started twice. A second press while it runs does nothing new. A run waiting for a free CI slot on the computer is not counted against its time limit.
- **What it updates.** The result updates the card, the gate and the Desk item exactly like an automatic run: when every repository passes, the blocked update deploys by itself. With no blocked update, the result counts for the next update, and the card says "Last manual check: passed" or "failed".
- **Cards keep going.** A CI block only holds the update of that environment. Cards keep finishing and merging into the working branch as normal.
- **Create a card to fix CI** shows while an update is blocked by CI. It drafts **one** card in the project with the failing repositories and commits, each failing job and its failing step, the end of the logs (secrets masked), links to the full results and the acceptance criterion "CI passes for <repositories> on the working branch". With several failing repositories you choose one card for all (recommended) or one card per repository. The card is a normal draft: nothing starts until you specify it.
- **Only one card per failing streak.** Afterwards the card and the Desk item show **Open fix card** instead; pressing again never makes a second card. Acknowledging the Desk item does not lose the link. Each later **Run CI now** that still fails adds the latest failures to the fix card as a comment (automatic checks do not, to keep the card quiet).
- **CI passes again.** When CI passes, the Desk item closes with "CI passes again" and names the fix card, and the fix card gets a comment. It is not closed for you: close it when its own work is done.

### Importing from GitHub Actions {#ci-import}

Each repository section has **Import from GitHub Actions**. It proposes CI checks from the repository's own workflows, so you start from what GitHub already runs.

- **What is read:** the `.github/workflows/*.yml` and `*.yaml` files at the head of the repository's working branch, read on a computer of the project that has a copy of the repository, with that computer's own access. It only reads: nothing is written to the repository and no workflow content is run. No token or password reaches Guildwise's server or your browser.
- **How it maps:** each workflow job becomes a job, and each `run:` step becomes a step, in the same order, with its name and its `working-directory` (or `defaults.run.working-directory`) as the folder. Plain `env:` values of a workflow, a job or a step are kept as variables. A `postgres` service becomes the test Postgres; when a job variable holds a local Postgres URL, that variable gets the test Postgres URL. A job that `needs:` another is placed after it. A matrix proposes its first combination.
- **Nothing is dropped silently.** Everything that cannot be mapped is listed, with its workflow file, job and step. The steps imported plus the steps listed always add up to the steps in the workflows (a file that is not valid YAML is shown as an error and its steps are not counted).
  - **Skipped** means Guildwise already does it or does not need it: checkout and tool setup actions (`actions/checkout`, `actions/setup-*`, `pnpm/action-setup`, caches; the private space uses the computer's toolchains, so check the versions match), and the user, password and port settings of the Postgres service.
  - **Needs your decision** means only you can say what to do: other actions (`uses:`), references to `secrets.*` or `vars.*`, other GitHub expressions (`${{ … }}`), steps that write `$GITHUB_OUTPUT` or similar GitHub files, steps that use `sudo` (the private space has no root), variables Guildwise manages itself (such as `PATH`, `LD_*`, `BASH_ENV`, `NODE_OPTIONS`, `GIT_*` and `AOM_*`; they cannot be set in CI checks), a shell other than bash, the other matrix combinations, services other than one Postgres, `if:` conditions (Guildwise always runs the step), `needs:` ordering, `continue-on-error`, containers, jobs that run on Windows or macOS, and workflows that only run on a schedule or by hand.
  - Each listed line says **not imported** (the step is not in the proposal) or **imported, check it** (it is in the proposal, but behaves differently in Guildwise). Secret values are never shown or imported: a value that looks like a secret is left out.
- **Not used and not listed:** settings that only configure GitHub, not the commands: `permissions`, `concurrency`, `outputs`, `environment`, step ids, the inputs of a skipped action and `runs-on: ubuntu-*`.
- **Review, then save:** the proposal opens in the editor. Edit, add or remove steps, then **Save**. Nothing is stored before you save, and Cancel discards the proposal. A saved import waits for the Owner's approval like any change.
- **Over existing CI checks:** the review lists what changes and asks you to tick **Replace the current CI checks** before you can save. If the CI checks changed since you imported, the save is refused: import again.
- **No workflows:** a repository without `.github/workflows` gets the message "No GitHub Actions workflows found"; that is not an error.

## Releases {#releases}

**Releases** (sidebar, Organization) is where a ready version waits for you: **Waiting for you**, **What is live** (the version on every site, readable by everyone), **History** (with the rules that held and who released; you can filter it) and **Rules**. The Owner or an Admin presses **Release** (or **Release to N of M** when only some of the sites are ready) or **Not now** to leave it waiting; **Go back to an earlier version** (on the live card) puts an earlier release back at once, your data is not rolled back. **The standard rule** applies to every project; **Advanced: rule sets** lets you give a project its own. **Freeze all releases** stops every release until you press **Lift the freeze**. A project whose Releases switch is Paused shows a Releases paused badge.

The setup lives in the project vault. A git vault is backed up with its repository; a local vault is a folder on the Owner's computer that you back up yourself (put it in OneDrive, iCloud or another backed-up folder).

## Signing the Guildwise app per environment {#runner-signing}

A deploy target can require a **signed Guildwise app**. Each environment has its own key: for example a test key for the test site and your offline key for the live site. The secret key never reaches the server or an agent. The project Owner turns the requirement on under Places on the Environments page: press **Guildwise app signing** on the server, paste the `.pub` file (never the secret key), and choose **Only deploy a signed Guildwise app**. Saving asks **Confirm it's you**. When a release is packaged and waits for your signature, a Desk item "Sign release <version> for <place> on your Mac" opens the release sheet; it closes by itself once a valid signature is stored.

For such a place the release sheet shows **Guildwise app: waiting for signature**, or **Guildwise app: signed by** the key id once done, and **Release** stays off with "Waiting for a signed Guildwise app for" that place. A place with no requirement shows **Guildwise app: not required**. Choose a route:

1. Click **Package the Guildwise app for** the place.
2. Route A, a computer that holds the key: run `guildwise-runner signing add-key --key-id <id> --key-file <path>` once (it stores only the path). Click **Sign on the computer**, then `guildwise-runner approve <id>` on that machine. It signs at the keyboard (passphrase keys work) and uploads only the signature.
3. Route B, an offline key: click **Download manifest.json**, sign it where the key lives (`minisign -S -s <key> -m manifest.json`), and click **Upload signature** with `manifest.json.minisig`.

Until a signature by the target's key exists, a deploy there is refused (409 `runner_signature_required`). Only shipped releases deploy to such a target; dry runs are exempt. A wrong key gives `signature_wrong_key`, another file `signature_invalid`, and packaging again after you downloaded gives `artefact_changed`: download again. Changing the target's key drops artefacts packaged with the old key.

## Release prep {#release-prep}

Release prep is optional and off by default. The project Owner, or an organization Owner or Admin, switches it on under **Project settings > Release prep (docs and videos)** and ticks the steps: **Analyse changes**, **Update user guide**, **Update Help articles**, **Regenerate assistant knowledge**, **Write changelog**, **Generate videos** and **Commit results**. When it is on, the **Releases** page has a **Release prep** tab with **Run release prep**, the state of each step per repository and what each step produced. While prep has not passed, **Approve release** stays greyed out with the reason; if it fails, choose **Retry prep** or **Skip prep for this release**.

**Update Help articles** brings the in-app Help sections for the changed features up to date after the user guide. It never renames or removes a section's link anchor or changes an article's header, it adds a new section only for a new feature, and the result lists the articles and sections it updated (or says none needed changes). If an update would break an anchor or a header, the step fails and nothing is committed. A repository without Help articles shows the step as skipped.

**Regenerate assistant knowledge** runs right after it, on the computer: it rebuilds what the assistant knows from the Help articles, so the release carries knowledge that matches its Help. It starts ticked when **Update Help articles** is ticked. Once the settings are saved it keeps its own tick: if you untick **Update Help articles** in the settings, the step shows **Needs Update Help articles** and runs are refused until you untick it too. A repository without the assistant's knowledge pack, or a computer whose Guildwise app is too old for the step, shows it as skipped.
