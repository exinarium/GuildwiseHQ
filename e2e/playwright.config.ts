import { defineConfig, devices } from '@playwright/test';
import { BASE_URL, DB_NAME, LOCAL_APPROVAL_REASON, RESULTS_DIR } from './support/env.ts';
import { DOCKER_PROJECTS, LOCAL_APPROVAL_PROJECTS } from './support/outside-session.ts';

/**
 * Projects that cannot run in a tester shift: Docker projects (a shift has no Docker daemon) and projects that need a local
 * approval on their own test runner (the runner refuses that from an agent session). With AOM_E2E_NO_DOCKER=1 (script
 * `full:shift`) they are left out and named in the JSON report's metadata, and DevOps runs them (script `docker`, or
 * `outside-shift` for all of them, support/outside-session.ts).
 */
export { DOCKER_PROJECTS, LOCAL_APPROVAL_PROJECTS, LOCAL_APPROVAL_REASON };

const NO_DOCKER = process.env.AOM_E2E_NO_DOCKER === '1';
const NO_DOCKER_REASON = 'Docker is not available in tester shifts: run by DevOps';
const OUTSIDE_SHIFT: { name: string; reason: string }[] = [
  ...DOCKER_PROJECTS.map((name) => ({ name, reason: NO_DOCKER_REASON })),
  ...LOCAL_APPROVAL_PROJECTS.map((name) => ({ name, reason: LOCAL_APPROVAL_REASON })),
];

// The specs share one stack (a server on the run's own port + the run's own database, see support/env.ts, + a mock-adapter runner), so they run
// in order in a single worker: auth -> pairing -> core-loop -> desk -> chat. Build first: `pnpm e2e` does it.
const config = defineConfig({
  metadata: {
    stack: { database: DB_NAME, baseUrl: BASE_URL },
    dockerProjects: DOCKER_PROJECTS,
    ...(NO_DOCKER ? { excludedProjects: OUTSIDE_SHIFT } : {}),
  },
  outputDir: `${RESULTS_DIR}/test-results`,
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  globalSetup: process.env.AOM_E2E_GUIDE === '1' ? './guide-global-setup.ts' : './global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  reporter: [
    ['list'],
    ['json', { outputFile: `${RESULTS_DIR}/results.json` }],
    ['html', { outputFolder: `${RESULTS_DIR}/report`, open: 'never' }],
  ],
  use: { baseURL: BASE_URL, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'auth', testMatch: 'auth.spec.ts' },
    { name: 'pairing', testMatch: 'pairing.spec.ts', dependencies: ['auth'] },
    // GWP-258: Phones and watches, adding a phone by scanning a code (virtual passkey), wrist policy, quiet hours, Send a test.
    { name: 'phone-pairing', testMatch: 'phone-pairing.spec.ts', dependencies: ['auth'] },
    // GWP-731: Apple Watch answers sheet in Settings > Phones and watches (add, renew with a passkey, remove).
    { name: 'watch-answers', testMatch: 'watch-answers.spec.ts', dependencies: ['auth'] },
    // The Guildwise app's phone key (gwm_): pair in Settings with a passkey, the read-only phone API, removal ends it.
    { name: 'phone-app-key', testMatch: 'phone-app-key.spec.ts', dependencies: ['auth'] },
    { name: 'core-loop', testMatch: 'core-loop.spec.ts', dependencies: ['pairing'] },
    { name: 'desk', testMatch: 'desk.spec.ts', dependencies: ['core-loop'] },
    { name: 'desk-mark-read', testMatch: 'desk-mark-read.spec.ts', dependencies: ['desk'] },
    { name: 'desk-level', testMatch: 'desk-level.spec.ts', dependencies: ['pairing'] },
    {
      name: 'desk-notification-answers',
      testMatch: 'desk-notification-answers.spec.ts',
      dependencies: ['pairing'],
    },
    {
      name: 'desk-video-manual-post',
      testMatch: 'desk-video-manual-post.spec.ts',
      dependencies: ['desk-mark-read'],
    },
    { name: 'chat', testMatch: 'chat.spec.ts', dependencies: ['desk-mark-read'] },
    // The instruction block is the same for two builders on two cards; per-shift text is not in it, the rules are.
    {
      name: 'shift-instruction-block',
      testMatch: 'shift-instruction-block.spec.ts',
      dependencies: ['desk-mark-read'],
    },
    // No "post as" app on TOY: the builder commits keep today's identity and no credential lands in git config or logs.
    { name: 'post-as-fallback', testMatch: 'post-as-fallback.spec.ts', dependencies: ['core-loop'] },
    { name: 'ceo-chat', testMatch: 'ceo-chat.spec.ts', dependencies: ['chat'] },
    { name: 'ceo-document-policy', testMatch: 'ceo-document-policy.spec.ts', dependencies: ['ceo-chat'] },
    // Involvement levels stored with the CEO policy: a new organization from a platform invitation, an existing one, an Admin.
    { name: 'involvement', testMatch: 'involvement.spec.ts', dependencies: ['auth'] },
    // Involvement levels on the Desk: a Check-ins organization with a reachable CEO on a paired mock runner.
    { name: 'involvement-routing', testMatch: 'involvement-routing.spec.ts', dependencies: ['auth'] },
    // Ada as the operator: the watch loop acts within the involvement level and lists it in the daily report
    { name: 'operator-loop', testMatch: 'operator-loop.spec.ts', dependencies: ['auth'] },
    // Every queue keeps moving: a blocking question at night gets a first action in 15 minutes, a still board moves again
    { name: 'operator-floor', testMatch: 'operator-floor.spec.ts', dependencies: ['auth'] },
    // "How involved do you want to be?" in setup: the hub step and page, Settings > Ada closing it, a scripted computer's answer.
    { name: 'involvement-setup', testMatch: 'involvement-setup.spec.ts', dependencies: ['auth'] },
    // Ada sends DevOps and follows it: her request is closed with the outcome on the card; offline DevOps wakes her once
    { name: 'ada-devops-follow', testMatch: 'ada-devops-follow.spec.ts', dependencies: ['auth'] },
    // The owner's word: Ada decides on the Desk only on the owner's typed message; its own owner and a scripted computer
    // that speaks the runner protocol for Ada (no runner process).
    { name: 'owner-word', testMatch: 'owner-word.spec.ts', dependencies: ['auth'] },
    // The owner's Desk in Ada's chat (GWP-609): list, multi-item answers, ask once, passkey, forged words.
    { name: 'desk-chat', testMatch: 'desk-chat.spec.ts', dependencies: ['auth'] },
    { name: 'devops', testMatch: 'devops.spec.ts', dependencies: ['chat'] },
    // Cancel and Retry of a DevOps request: its own Owner, a paired mock workstation (runner process) and a Member.
    { name: 'devops-cancel', testMatch: 'devops-cancel.spec.ts', dependencies: ['auth'] },
    // DevOps on every runtime and backend: its own Owner and a paired mock workstation (no runner process) whose runtimes the
    // spec writes; opencode and a gateway are accepted, the rest refused naming the guarantees.
    { name: 'devops-runtimes', testMatch: 'devops-runtimes.spec.ts', dependencies: ['auth'] },
    // DevOps on Codex stays refused (the exec tool form): its own Owner and a paired mock workstation with a runner process.
    { name: 'devops-codex-refused', testMatch: 'devops-codex-refused.spec.ts', dependencies: ['auth'] },
    // The DevOps guard and arithmetic that changes the session's git variables: the built hook and guard shell, and real
    // bash; no server or browser.
    { name: 'devops-guard-arithmetic', testMatch: 'devops-guard-arithmetic.spec.ts' },
    // The DevOps guard and a value with a command in an array subscript: the built hook and guard shell, and real bash;
    // no server or browser.
    { name: 'devops-guard-subscript-value', testMatch: 'devops-guard-subscript-value.spec.ts' },
    // The DevOps guard and arithmetic text with a command in an array subscript (let, [[ -eq ]], substring offsets,
    // names given to builtins): the built hook and real bash; no server or browser.
    { name: 'devops-guard-arith-code', testMatch: 'devops-guard-arith-code.spec.ts' },
    // The DevOps guard and bash 5.3 current-shell substitution (`${ cmd; }`, `${| cmd; }`) and a protected git variable
    // name glued to an expansion in export/declare arguments: the built hook and real bash; no server or browser.
    { name: 'devops-guard-current-shell', testMatch: 'devops-guard-current-shell.spec.ts' },
    // The DevOps guard and the builtins that write a protected variable without a plain assignment (read, mapfile,
    // getopts, printf -v, for, select, a name reference, ${NAME:=word}): the built hook and guard shell, and real bash;
    // no server or browser.
    { name: 'devops-guard-writers', testMatch: 'devops-guard-writers.spec.ts' },
    { name: 'sharing', testMatch: 'sharing.spec.ts', dependencies: ['devops'] },
    { name: 'test-loop', testMatch: 'test-loop.spec.ts', dependencies: ['sharing'] },
    { name: 'research', testMatch: 'research.spec.ts', dependencies: ['sharing'] },
    { name: 'intake', testMatch: 'intake.spec.ts', dependencies: ['research'] },
    // Discovery Studio (phase B): its own user, runner and project; needs only the shared stack.
    { name: 'pr-only', testMatch: 'pr-only.spec.ts', dependencies: ['auth'] },
    // The read-only builder benchmark under Costs: page, report, CSV, refusal without a session.
    { name: 'builder-benchmark', testMatch: 'builder-benchmark.spec.ts', dependencies: ['auth'] },
    // The seeded-defect review benchmark CLI from a source checkout: targets and refusals (dry runs, no model calls).
    { name: 'review-benchmark', testMatch: 'review-benchmark.spec.ts' },
    // GWP-408: a shift records the model it was started with; the shift view and the benchmark use it.
    { name: 'shift-start-model', testMatch: 'shift-start-model.spec.ts', dependencies: ['core-loop'] },
    // Local model endpoints: owner-only settings route and its table.
    { name: 'local-endpoints', testMatch: 'local-endpoints.spec.ts', dependencies: ['auth'] },
    { name: 'second-reviewer', testMatch: 'second-reviewer.spec.ts', dependencies: ['auth'] },
    { name: 'pr-review-daily-cap', testMatch: 'pr-review-daily-cap.spec.ts', dependencies: ['auth'] },
    // 'Review on GitHub' journey step and the PR review schedule: its own project; branch heads seeded (no git host).
    { name: 'pr-review-step', testMatch: 'pr-review-step.spec.ts', dependencies: ['auth'] },
    { name: 'review-settings', testMatch: 'review-settings.spec.ts', dependencies: ['auth'] },
    { name: 'regression-scope', testMatch: 'regression-scope.spec.ts', dependencies: ['auth'] },
    // The requirement checklist gate at finalize: its own user, mock runner and project RQG on the toy repo.
    { name: 'requirement-gap', testMatch: 'requirement-gap.spec.ts', dependencies: ['auth'] },
    // The merge check before finalize: its own user, a mock runner with a scripted merge-check service on its socket,
    // project MCQ on the toy repo. Queue, pause and resume from the Desk page, landing of the tested tree, a red card.
    { name: 'merge-check-queue', testMatch: 'merge-check-queue.spec.ts', dependencies: ['auth'] },
    { name: 'correct-compensation', testMatch: 'correct-compensation.spec.ts', dependencies: ['auth'] },
    { name: 'discovery', testMatch: 'discovery.spec.ts', dependencies: ['auth'] },
    { name: 'discovery-long-name', testMatch: 'discovery-long-name.spec.ts', dependencies: ['auth'] },
    // Boardroom (phase C): its own user and runner; needs only the shared stack.
    { name: 'boardroom', testMatch: 'boardroom.spec.ts', dependencies: ['auth'] },
    // Consultations (a read-only question to a colleague without a card): its own owner with Ada, a mock runner, two projects.
    { name: 'consultations', testMatch: 'consultations.spec.ts', dependencies: ['auth'] },
    // Agents ask each other: routing to who knows most, colleague → Ada → owner, a file order, a group, owner-only asks.
    { name: 'consultation-chain', testMatch: 'consultation-chain.spec.ts', dependencies: ['auth'] },
    { name: 'consultations-paging', testMatch: 'consultations-paging.spec.ts', dependencies: ['auth'] },
    // Consultations in the audit log: search, read, visibility, redaction, the ledger link, the owner's report.
    { name: 'consultations-audit', testMatch: 'consultations-audit.spec.ts', dependencies: ['auth'] },
    { name: 'hr', testMatch: 'hr.spec.ts', dependencies: ['auth'] },
    { name: 'office-only', testMatch: 'office-only.spec.ts', dependencies: ['auth'] },
    { name: 'workability', testMatch: 'workability.spec.ts', dependencies: ['auth'] },
    // needs the lean team workflow (AOM_E2E_LEAN=1); skips itself otherwise
    { name: 'test-env-limit-wait', testMatch: 'test-env-limit-wait.spec.ts', dependencies: ['auth'] },
    { name: 'dependency-kind', testMatch: 'dependency-kind.spec.ts', dependencies: ['auth'] },
    { name: 'dependency-decision', testMatch: 'dependency-decision.spec.ts', dependencies: ['auth'] },
    { name: 'build-ahead-rebuild', testMatch: 'build-ahead-rebuild.spec.ts', dependencies: ['auth'] },
    { name: 'sandbox', testMatch: 'sandbox.spec.ts', dependencies: ['auth'] },
    // Sandbox leftovers in a main clone, swept at runner start-up: its own user, runner (mock) and clone of the toy repo.
    { name: 'sandbox-leftovers', testMatch: 'sandbox-leftovers.spec.ts', dependencies: ['auth'] },
    // Routine repository housekeeping without an agent (finished cards' worktrees, the audit, kept unsaved work): its own
    // user (no DevOps engineer), mock runner and clone of the toy repo.
    { name: 'housekeeping', testMatch: 'housekeeping.spec.ts', dependencies: ['auth'] },
    { name: 'outbox', testMatch: 'outbox.spec.ts', dependencies: ['auth'] },
    { name: 'public-analytics', testMatch: 'public-analytics.spec.ts' },
    { name: 'crews', testMatch: 'crews.spec.ts', dependencies: ['auth'] },
    // A project from one sentence (2.0 B4): its own user, organization with its CEO, and a paired mock runner.
    { name: 'project-plan', testMatch: 'project-plan.spec.ts', dependencies: ['ceo-chat'] },
    // Bring in existing code (2.0 B6): its own user and paired mock runner with three sample clones under its own repo root.
    { name: 'bring-in-existing-code', testMatch: 'bring-in-existing-code.spec.ts', dependencies: ['auth'] },
    // "I already have it as a web page" (APP-4 S2/S3): its own owner and a same-organization Admin; no runner needed.
    { name: 'game-upload', testMatch: 'game-upload.spec.ts', dependencies: ['auth'] },
    // Start a project from an uploaded web game (APP-4 card 2, S3/S4): its own owner with a paired mock runner.
    { name: 'game-upload-start', testMatch: 'game-upload-start.spec.ts', dependencies: ['ceo-chat'] },
    // Adding files to a web-game project later (APP-4 card 4, S5): the Game files part, Add files, the list, Cancel, nothing new.
    { name: 'game-files', testMatch: 'game-files.spec.ts', dependencies: ['ceo-chat'] },
    { name: 'team', testMatch: 'team.spec.ts', dependencies: ['auth'] },
    // The CEO's configured name in server refusals, only for members; the setup checklist says "Add a computer".
    { name: 'ceo-name-refusals', testMatch: 'ceo-name-refusals.spec.ts', dependencies: ['auth'] },
    { name: 'ceo-rename', testMatch: 'ceo-rename.spec.ts', dependencies: ['auth'] },
    // architect and phases stay on intake: global checks in research/test-loop/devops count cards, and phases heads the reporter->tour chain.
    { name: 'architect', testMatch: 'architect.spec.ts', dependencies: ['intake'] },
    { name: 'doc-filing', testMatch: 'doc-filing.spec.ts', dependencies: ['auth'] },
    { name: 'org-designer', testMatch: 'org-designer.spec.ts', dependencies: ['auth'] },
    { name: 'phases', testMatch: 'phases.spec.ts', dependencies: ['intake'] },
    // Release prep (docs and videos): its own owner, guest, runner (mock) and two local origins; needs only the shared stack.
    { name: 'release-docs-prep', testMatch: 'release-docs-prep.spec.ts', dependencies: ['auth'] },
    // Guided run steps and Scan with DevOps (v1a): its own user, runner and project; needs only the shared stack.
    { name: 'run-steps', testMatch: 'run-steps.spec.ts', dependencies: ['auth'] },
    // Import CI checks from GitHub Actions: its own user, mock runner and two local origins (one without workflows). The API
    // part needs no browser; the review screen part does.
    { name: 'ci-import', testMatch: 'ci-import.spec.ts' },
    // A freshly paired computer shows its first-time-questions notice on the Desk once it serves the organization.
    { name: 'desk-first-time-notice', testMatch: 'desk-first-time-notice.spec.ts', dependencies: ['auth'] },
    // The automatic CI gate with a two-repository project (a hosting repository with a core submodule): its own user, a scripted
    // CI workstation (the product's runner host with scripted ci.run answers) and local origins. No Docker, no network.
    { name: 'ci-gate-two-repos', testMatch: 'ci-gate-two-repos.spec.ts' },
    // View a CI run's full log in the browser: its own user, a scripted CI workstation that keeps job log files, one local origin.
    { name: 'ci-full-log', testMatch: 'ci-full-log.spec.ts' },
    // Business mode: its own user and paired mock workstation (no runner process); needs only the shared stack.
    { name: 'business-mode', testMatch: 'business-mode.spec.ts', dependencies: ['auth'] },
    { name: 'industry-bundles', testMatch: 'industry-bundles.spec.ts', dependencies: ['auth'] },
    // Business card types (enquiry, quote, ...): its own user and mock runner, an organization with no repository.
    { name: 'business-card-types', testMatch: 'business-card-types.spec.ts', dependencies: ['auth'] },
    // Business mode wording (Knowledge, Rules & decisions): its own user and organization; needs only the shared stack.
    { name: 'business-terms', testMatch: 'business-terms.spec.ts', dependencies: ['auth'] },
    // Storage connections (Organization settings > Storage): its own user and mock runner; a local folder under the e2e dir.
    { name: 'storage', testMatch: 'storage.spec.ts', dependencies: ['auth'] },
    // Tool manager (trusted list, tool policy, Desk 'tool' items, Settings > Tools): its own owner and a scripted computer
    // that speaks the runner protocol (no runner process, nothing installed).
    { name: 'toolbox', testMatch: 'toolbox.spec.ts', dependencies: ['auth'] },
    // "Sign in to your AI" (/start/ai): the runner's answers are played at the API edge.
    { name: 'ai-signin', testMatch: 'ai-signin.spec.ts', dependencies: ['auth'] },
    // Connect GitHub with no keys: its own owner and mock runner whose own gh is a stand-in for GitHub's device approval.
    { name: 'github-signin', testMatch: 'github-signin.spec.ts', dependencies: ['auth'] },
    // The vault folder of Storage connections: needs the owner's local approval for a new vault on its own test runner, which the
    // runner refuses from an agent session, so it is left out of tester shifts (LOCAL_APPROVAL_PROJECTS). Own user and runner.
    { name: 'storage-vault', testMatch: 'storage-vault.spec.ts', dependencies: ['auth'] },
    {
      name: 'maintenance-vault-file',
      testMatch: 'maintenance-vault-file.spec.ts',
      dependencies: ['auth'],
    },
    // Public form files straight from the browser to an https S3 stand-in (presigned PUT), and the local relay: its own
    // user and mock runner.
    { name: 'storage-direct', testMatch: 'storage-direct.spec.ts', dependencies: ['auth'] },
    // Guided deploy setup (v1b): adopts a real throwaway Docker Compose stack (own project name and port, removed at the end).
    { name: 'deploy-setup', testMatch: 'deploy-setup.spec.ts', dependencies: ['auth'] },
    // Guided connect (v2): a REAL sshd in a throwaway container acting as the VPS (removed at the end); own runner and project.
    { name: 'deploy-connect', testMatch: 'deploy-connect.spec.ts', dependencies: ['auth'] },
    // Moving to a new server (v3): TWO real sshd containers (old and new server, each with a fake docker); own runner and project.
    { name: 'deploy-move', testMatch: 'deploy-move.spec.ts', dependencies: ['auth'] },
    // Retiring a workstation with agent handover: its own Owner (paired mock workstations, no runner process), an Admin and a Member.
    { name: 'workstation-retire', testMatch: 'workstation-retire.spec.ts', dependencies: ['auth'] },
    // The CEO leaves a removed computer: unlink, write to Ada, pair again; the waiting message is answered on the new computer.
    { name: 'ceo-home-removed', testMatch: 'ceo-home-removed.spec.ts', dependencies: ['auth'] },
    { name: 'workstation-leave', testMatch: 'workstation-leave.spec.ts', dependencies: ['auth'] },
    { name: 'workstation-disk-guard', testMatch: 'workstation-disk-guard.spec.ts', dependencies: ['auth'] },
    {
      name: 'workstation-model-switch',
      testMatch: 'workstation-model-switch.spec.ts',
      dependencies: ['auth'],
    },
    // Settings "Is everything working?": overview lines, Computers, an offline computer and moving its work (paired mock computers).
    { name: 'settings-health', testMatch: 'settings-health.spec.ts', dependencies: ['auth'] },
    // Settings > Organization and Capabilities: the page column never gets wider than the window (768, 1024, 1280 px).
    { name: 'settings-page-width', testMatch: 'settings-page-width.spec.ts', dependencies: ['auth'] },
    // Settings > AI accounts: each own computer's Claude, ChatGPT, Gemini and model keys; offline and error states.
    { name: 'settings-ai-accounts', testMatch: 'settings-ai-accounts.spec.ts', dependencies: ['auth'] },
    // Deep links into AI accounts and Code hosting on a slow network: Connect or Manage only once the row's state is in.
    { name: 'settings-deep-link', testMatch: 'settings-deep-link.spec.ts', dependencies: ['auth'] },
    // Disconnect of the main ChatGPT / Gemini sign-in: the confirmation, the refusal note, the row after.
    { name: 'settings-ai-disconnect', testMatch: 'settings-ai-disconnect.spec.ts', dependencies: ['auth'] },
    // The Environments redesign (docs/design/environments-ux.md section 12): the page against the real server; the full journeys run
    // with the mocked web app (playwright.environments-msw.config.ts).
    { name: 'environments', testMatch: 'environments.spec.ts', dependencies: ['pairing'] },
    // A deploy recipe written by hand (no setup.json): cards, script review, dry run, approve, deploy, 375 px. Own runner and project.
    { name: 'recipe-script', testMatch: 'environments-recipe-script.spec.ts', dependencies: ['auth'] },
    // Owner-only addresses of test copies (2.0 B7): who may ask for them and that refusals look the same.
    { name: 'copy-address', testMatch: 'copy-address.spec.ts', dependencies: ['pairing'] },
    // The 2.0 project page: four tabs with their own addresses, Where it runs before going live, More menu.
    { name: 'project-page', testMatch: 'project-page.spec.ts', dependencies: ['pairing'] },
    { name: 'web-csp-console', testMatch: 'web-csp-console.spec.ts', dependencies: ['pairing'] },
    // The deploy-setup journey: a stack outside /opt with a literal tag on a throwaway sshd + fake docker, a real registry container,
    // every update method, a second environment, merge of a DevOps proposal, removal. Own runner and project.
    {
      name: 'journey-containers',
      testMatch: 'journey-containers.setup.ts',
      teardown: 'journey-containers-teardown',
    },
    { name: 'journey-containers-teardown', testMatch: 'journey-containers.teardown.ts' },
    {
      name: 'deploy-setup-journey',
      testMatch: 'deploy-setup-journey.spec.ts',
      dependencies: ['auth', 'journey-containers'],
    },
    { name: 'reporter', testMatch: 'reporter.spec.ts', dependencies: ['phases'] },
    { name: 'hygiene', testMatch: 'hygiene.spec.ts', dependencies: ['reporter'] },
    { name: 'interests', testMatch: 'interests.spec.ts', dependencies: ['hygiene'] },
    { name: 'interests-migration', testMatch: 'interests-migration.spec.ts', dependencies: ['interests'] },
    { name: 'ranking', testMatch: 'ranking.spec.ts', dependencies: ['interests-migration'] },
    { name: 'polish', testMatch: 'polish.spec.ts', dependencies: ['ranking'] },
    { name: 'platform', testMatch: 'platform.spec.ts', dependencies: ['polish'] },
    // Platform settings for Google Analytics (switch + Measurement ID): its own platform administrator.
    {
      name: 'platform-analytics-settings',
      testMatch: 'platform-analytics-settings.spec.ts',
      dependencies: ['auth'],
    },
    { name: 'blog-cover-assets', testMatch: 'blog-cover-assets.spec.ts', dependencies: ['auth'] },
    // The optional art-direction brief (writer API, platform editor, video drafts): its own platform administrator.
    { name: 'blog-art-direction', testMatch: 'blog-art-direction.spec.ts', dependencies: ['auth'] },
    { name: 'blog-composed-cover', testMatch: 'blog-composed-cover.spec.ts', dependencies: ['auth'] },
    { name: 'blog-composition-jobs', testMatch: 'blog-composition-jobs.spec.ts', dependencies: ['auth'] },
    // The branded picture's states on the platform post page: its own platform administrator.
    { name: 'blog-composition-states', testMatch: 'blog-composition-states.spec.ts', dependencies: ['auth'] },
    // The platform post editor keeps unsaved edits on a refetch: its own platform administrator.
    { name: 'blog-post-refetch', testMatch: 'blog-post-refetch.spec.ts', dependencies: ['auth'] },
    // The cover picker of the platform blog editor: its own platform administrator.
    { name: 'blog-cover-picker', testMatch: 'blog-cover-picker.spec.ts', dependencies: ['auth'] },
    // 'Suggest a picture' brief of a hand-written article: its own platform administrator.
    { name: 'blog-suggest-picture', testMatch: 'blog-suggest-picture.spec.ts', dependencies: ['auth'] },
    { name: 'org-api-keys', testMatch: 'org-api-keys.spec.ts', dependencies: ['auth'] },
    // Outgoing webhooks (Org settings tab, signed deliveries to a receiver in the spec, retries on the test clock): own key and project.
    { name: 'org-webhooks', testMatch: 'org-webhooks.spec.ts', dependencies: ['auth'] },
    { name: 'ada-api-messages', testMatch: 'ada-api-messages.spec.ts', dependencies: ['auth'] },
    { name: 'public-api-read', testMatch: 'public-api-read.spec.ts', dependencies: ['auth'] },
    { name: 'public-api-writes', testMatch: 'public-api-writes.spec.ts', dependencies: ['auth'] },
    { name: 'public-api-runs', testMatch: 'public-api-runs.spec.ts', dependencies: ['auth'] },
    { name: 'public-api-cards', testMatch: 'public-api-cards.spec.ts', dependencies: ['auth'] },
    { name: 'public-api-journey', testMatch: 'public-api-journey.spec.ts', dependencies: ['auth'] },
    { name: 'org-members', testMatch: 'org-members.spec.ts', dependencies: ['platform'] },
    { name: 'agent-projects', testMatch: 'agent-projects.spec.ts', dependencies: ['platform'] },
    { name: 'schedules', testMatch: 'schedules.spec.ts', dependencies: ['agent-projects'] },
    { name: 'convert', testMatch: 'project-convert.spec.ts', dependencies: ['schedules'] },
    { name: 'budgets', testMatch: 'budgets.spec.ts', dependencies: ['agent-projects'] },
    { name: 'org-chart', testMatch: 'org-chart.spec.ts', dependencies: ['budgets'] },
    { name: 'installer', testMatch: 'installer.spec.ts', dependencies: ['org-chart'] },
    // The setup scripts the desktop app runs speak plain words; their step titles keep the desktop keys.
    { name: 'plain-words-installer', testMatch: 'plain-words-installer.spec.ts' },
    // the CEO notice and e-mail name the CEO as the customer named it (Ada by default), in plain words
    { name: 'plain-words-ceo-name', testMatch: 'plain-words-ceo-name.spec.ts', dependencies: ['auth'] },
    { name: 'tour', testMatch: 'tour.spec.ts', dependencies: ['installer'] },
    // the desktop app's window against the app API and the app-mode installer (makes its own account)
    { name: 'desktop-app', testMatch: 'desktop-app.spec.ts' },
    // the look of the desktop window (alignment, overflow, marks, contrast, focus), light and dark at 460 x 640
    { name: 'desktop-look', testMatch: 'desktop-look.spec.ts' },
    // the approval passkey made from the desktop app's setup list, then used on the runner's approvals page (own policy
    // folder; writes local approval settings, so it runs outside tester shifts)
    { name: 'approval-passkey', testMatch: 'approval-passkey.spec.ts' },
    // the one safety choice on Settings > Computers: a scripted computer reports its preset and twelve settings and answers
    // the relayed change (own owner, a same-organization admin)
    { name: 'safety-choice', testMatch: 'safety-choice.spec.ts', dependencies: ['auth'] },
    // the runner command each computer reports (short, full, none): every page shows that computer's own working command
    { name: 'runner-command', testMatch: 'runner-command.spec.ts', dependencies: ['auth'] },
    // fr-06 in the desktop app's window: the one safety choice against the runner's app API (the runner's answers played)
    { name: 'desktop-safety', testMatch: 'desktop-safety.spec.ts' },
    { name: 'maintenance-permission', testMatch: 'maintenance-permission.spec.ts', dependencies: ['auth'] },
    // pairing by the desktop app's download link (one-time token, 30 minutes, the code as the fallback)
    { name: 'desktop-link', testMatch: 'desktop-link.spec.ts', dependencies: ['auth'] },
    { name: 'computers-uninstall', testMatch: 'computers-uninstall.spec.ts', dependencies: ['auth'] },
    // the old /workstations addresses land on the one Computers page, keeping the query, hash and computer id
    { name: 'computers-redirect', testMatch: 'computers-redirect.spec.ts', dependencies: ['auth'] },
    // signed desktop releases and the app's own update: a second server with a release signed by the test-only key
    { name: 'desktop-release', testMatch: 'desktop-release.spec.ts' },
    // Journeys (designer, instances, handoffs, the shared record): its own user, organization and project.
    { name: 'journeys', testMatch: 'journeys.spec.ts', dependencies: ['auth'] },
    // Describe an app: a draft form and journey from one description, drafted on the owner's mock runner; its own owner,
    // organization, project, runner and storage connection.
    { name: 'describe-app', testMatch: 'describe-app.spec.ts', dependencies: ['auth'] },
    // GWP-893: a filled-in public form starts a journey run or a workflow card (once, within the limit, with the setter's rights).
    { name: 'form-starts', testMatch: 'form-starts.spec.ts', dependencies: ['auth'] },
    { name: 'form-submission-view', testMatch: 'form-submission-view.spec.ts', dependencies: ['auth'] },
    // APP-6: the Send a message journey step (review and automatic mode, limits, injection guards, the reply address).
    { name: 'journey-send-message', testMatch: 'journey-send-message.spec.ts', dependencies: ['auth'] },
    { name: 'hook-secret-log', testMatch: 'hook-secret-log.spec.ts', dependencies: ['auth'] },
    // Journey waits, gates and webhooks: its own user, project and mock runner; moves the server's test clock by minutes and hours.
    { name: 'journey-waits', testMatch: 'journey-waits.spec.ts', dependencies: ['auth'] },
    // The setup hub (/start): its own owner and organization; the last test needs project TOY from the pairing spec.
    { name: 'setup-hub', testMatch: 'setup-hub.spec.ts', dependencies: ['pairing'] },
    // Keep the code on this computer: its own owner, organization, runner and local repository (no git host).
    { name: 'local-code', testMatch: 'local-code.spec.ts', dependencies: ['auth'] },
    // Gateway base URL: the /v1 note and the stored URL on an org gateway key.
    { name: 'gateway-base-url', testMatch: 'gateway-base-url.spec.ts', dependencies: ['pairing'] },
    // Mobile (PWA) flows at iPhone size: WebKit when the browser is installed (AOM_E2E_WEBKIT=1), else Chromium with the
    // iPhone 15 viewport, touch and user agent. Needs only the paired workstation and project TOY (pairing); the spec hires its own builders and reviewer.
    {
      name: 'mobile',
      testMatch: 'mobile.spec.ts',
      dependencies: ['pairing'],
      use: mobileUse(),
    },
    { name: 'mobile-board', testMatch: 'mobile-board.spec.ts', dependencies: ['pairing'], use: mobileUse() },
    // The phone shell (bottom tab bar, full menu, PWA files): needs no other spec.
    {
      name: 'mobile-shell',
      testMatch: 'mobile-nav.spec.ts',
      use: mobileUse(),
    },
    // The 2.0 navigation shell on desktop, tablet and phone: needs only the seeded accounts.
    { name: 'navigation-shell', testMatch: 'navigation-shell.spec.ts' },
    // The menu follows the mode (light menu in light mode, dark in dark): runtime switch, phone drawer, always-dark panels.
    { name: 'menu-colours', testMatch: 'menu-colours.spec.ts' },
    // The 2.0 Home (empty, day one, phone, scoping): its own user and organization; needs only the seeded accounts.
    { name: 'home', testMatch: 'home.spec.ts', dependencies: ['auth'] },
    // "Start the project" as one tracked job (2.0 B5): its own user, runner and local-folder project.
    { name: 'bootstrap', testMatch: 'bootstrap.spec.ts', dependencies: ['auth'] },
    // The screenshot run for docs/guide (never part of `pnpm e2e`): AOM_E2E_GUIDE=1 playwright test --project=guide
    ...(process.env.AOM_E2E_GUIDE === '1'
      ? [
          {
            name: 'guide',
            testMatch: 'guide-screenshots.spec.ts',
            timeout: 600_000,
            use: { actionTimeout: 30_000 },
          },
        ]
      : []),
  ],
});

export default NO_DOCKER
  ? {
      ...config,
      projects: (config.projects ?? []).filter((p) => !OUTSIDE_SHIFT.some((o) => o.name === p.name)),
    }
  : config;

/** The `iPhone 15` descriptor on WebKit, or on Chromium when WebKit is not installed (its Linux host libraries are optional). */
function mobileUse() {
  const { defaultBrowserType: _ignored, ...phone } = devices['iPhone 15'];
  return {
    ...phone,
    browserName: process.env.AOM_E2E_WEBKIT === '1' ? ('webkit' as const) : ('chromium' as const),
  };
}
