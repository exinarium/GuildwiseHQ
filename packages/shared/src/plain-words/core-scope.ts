// Where this repository keeps texts people read, and the reviewed exceptions. Only the plain-words check reads it.

export interface ScopeEntry {
  /** Folder or file, relative to the repository root. */
  path: string;
  /** Mixed file: only texts inside these functions, methods (`Class.method`) or `const` initialisers count. */
  only?: readonly string[];
}

export interface Scope {
  include: ReadonlyArray<string | ScopeEntry>;
  /** Paths (relative, with `/`) never scanned while walking a folder. */
  exclude: readonly RegExp[];
  /** Browser code: `console.*` there is a developer log, elsewhere it prints to a person's terminal. */
  browser: readonly RegExp[];
  extensions: readonly string[];
}

export const SCOPE: Scope = {
  include: [
    // web app, with help, glossary and What's new
    'apps/web/src',
    // server: mails, notices and installer output
    'apps/server/src/mail',
    'apps/server/src/push',
    'apps/server/src/installer',
    'apps/server/src/commands/installer.ts',
    'apps/server/src/commands/workstation-notices.ts',
    'apps/server/src/cloud/mail.ts',
    'apps/server/src/auth/security-mail.ts',
    'apps/server/src/public-forms',
    // server: release prep step failures a person reads (these files also hold texts for agents)
    {
      path: 'apps/server/src/release/docs-prep.ts',
      only: ['dispatchAction', 'writerStepGate', 'applyReleaseDocsPrepResult', 'releaseDocsPrepSweep'],
    },
    {
      path: 'apps/server/src/release/docs-prep-tasks.ts',
      only: ['releasePrepTaskPass', 'applyReleasePrepReport', 'endReleasePrepShift'],
    },
    { path: 'apps/server/src/release/facts.ts', only: ['applyReleaseFactsResult'] },
    'apps/server/src/release/manual.ts',
    // server: the desk item that asks the owner to take over a standing order (the file also holds texts for agents)
    { path: 'apps/server/src/ceo/orders.ts', only: ['escalateOrder'] },
    // server: the run history of an automation and the call history of a journey webhook step
    'apps/server/src/commands/schedule-delivery.ts',
    'apps/server/src/journeys/webhook-calls.ts',
    // the Guildwise app: setup, checks, window and the other messages people read
    'apps/runner/src/setup',
    'apps/runner/src/doctor',
    'apps/runner/src/window',
    'apps/runner/src/preflight',
    'apps/runner/src/policy/trust-profile.ts',
    'apps/runner/src/policy/env-plan.ts',
    'apps/runner/src/health/readiness.ts',
    'apps/runner/src/apps',
    'apps/runner/src/outbound-delivery/send.ts',
    'apps/runner/src/outbound-delivery/journey-webhook.ts',
    'apps/runner/src/integrations/automated-app.ts',
    // the Guildwise app: the Jira connection errors shown on a card
    { path: 'apps/runner/src/external/jira.ts', only: ['JiraAdapter.readIssue', 'JiraAdapter.needCreds'] },
    'apps/runner/src/connection/leave.ts',
    'apps/runner/src/connection/rotate.ts',
    'apps/runner/src/update/floor.ts',
    'apps/runner/src/update/verify.ts',
    'apps/runner/src/update/apply.ts',
    'apps/runner/src/integrations/poll.ts',
    'apps/runner/src/integrations/google-sheets.ts',
    'apps/runner/src/integrations/whatsapp.ts',
    'apps/runner/src/repo/create.ts',
    'apps/runner/src/forge/ssh.ts',
    'apps/runner/src/runs/text.ts',
    // the Guildwise app: error and status texts that reach a card, the Desk, a web page or a person's terminal
    'apps/runner/src/git/release-facts.ts',
    'apps/runner/src/git/sync-service.ts',
    'apps/runner/src/git/release-format.ts',
    'apps/runner/src/git/release-docs-prep-exec.ts',
    'apps/runner/src/vaults/manager.ts',
    'apps/runner/src/checks/agent-test-run.ts',
    'apps/runner/src/runner.ts',
    'apps/runner/src/runs/manager.ts',
    'apps/runner/src/shifts/supervisor.ts',
    'apps/runner/src/sandbox/path-limited.ts',
    'apps/runner/src/health/role-smoke.ts',
    // the turn files a chat start writes too; floorDenies/floorSpellings are permission patterns no person reads
    {
      path: 'apps/runner/src/ceo/turn-files.ts',
      only: ['composeOwnerMessage', 'composeTurnMessage', 'turnDirOf', 'writeTurnFiles', 'removeTurnDir'],
    },
    'apps/runner/src/adapters/codex.ts',
    'apps/runner/src/adapters/gemini.ts',
    'apps/runner/src/adapters/opencode.ts',
    'apps/runner/src/adapters/claude-code.ts',
    'apps/runner/src/adapters/claude-policy.ts',
    'apps/runner/src/adapters/claude-account-provision.ts',
    'apps/runner/src/adapters/harness-box.ts',
    'apps/runner/src/adapters/harness-session.ts',
    'apps/runner/src/integrations/claude-code.ts',
    'apps/runner/src/integrations/login-runtimes.ts',
    'apps/runner/src/integrations/mcp.ts',
    'apps/runner/src/integrations/jira.ts',
    'apps/runner/src/browser/status.ts',
    'apps/runner/src/capabilities/packs.ts',
    'apps/runner/src/external/github.ts',
    'apps/runner/src/repo/access.ts',
    'apps/runner/src/forge/github.ts',
    'apps/runner/src/review/pr-review-commands.ts',
    'apps/runner/src/sessions/registry.ts',
    // the Guildwise app: more texts that reach a card, the Desk or a web page
    'apps/runner/src/storage/local.ts',
    'apps/runner/src/storage/errors.ts',
    'apps/runner/src/storage/service.ts',
    'apps/runner/src/storage/vault.ts',
    'apps/runner/src/capabilities/registry.ts',
    'apps/runner/src/capabilities/pack-credentials.ts',
    'apps/runner/src/direct/store.ts',
    'apps/runner/src/direct/backend-cli.ts',
    'apps/runner/src/direct/office-key.ts',
    'apps/runner/src/secrets/targets.ts',
    'apps/runner/src/adapters/claude-main-swap.ts',
    'apps/runner/src/adapters/login-accounts.ts',
    'apps/runner/src/repo/clone.ts',
    'apps/runner/src/repo/local.ts',
    'apps/runner/src/git/empty-repo.ts',
    'apps/runner/src/git/ci-sources.ts',
    'apps/runner/src/forge/commit-status.ts',
    'apps/runner/src/delivery/exec.ts',
    'apps/runner/src/delivery/commit-probe.ts',
    'apps/runner/src/review/run.ts',
    'apps/runner/src/review/post.ts',
    'apps/runner/src/toolchain/extras.ts',
    'apps/runner/src/toolchain/registry.ts',
    'apps/runner/src/toolchain/playwright.ts',
    'apps/runner/src/transcript/fetch.ts',
    'apps/runner/src/box/bwrap.ts',
    'apps/runner/src/relay/config.ts',
    'apps/runner/src/external/outbound.ts',
    'apps/runner/src/integrations/index.ts',
    'apps/runner/src/integrations/github.ts',
    'apps/runner/src/checks/post-merge-images.ts',
    // the Guildwise app: chat errors and delegate results shown in a conversation
    'apps/runner/src/chat/chat.ts',
    'apps/runner/src/delegate/delegate.ts',
    // the Guildwise app: what a chat turn start can throw (adapter texts thrown then reach the conversation only through
    // chat/start-error.ts; the adapters themselves are in scope above)
    'apps/runner/src/chat/start-error.ts',
    'apps/runner/src/adapters/start-failure.ts',
    'apps/runner/src/sandbox/sandbox.ts',
    'apps/runner/src/adapters/sandbox-placeholders.ts',
    'apps/runner/src/ceo/conversation-dir.ts',
    'apps/runner/src/ceo/profile.ts',
    'apps/runner/src/toolchain/ensure-lock.ts',
    {
      path: 'apps/runner/src/read-repos.ts',
      only: ['resolveReadRepos', 'resolveOrgFolderRepos', 'openable'],
    },
    'apps/runner/src/vaults/context.ts',
    // server: status, run history and Desk texts people read
    'apps/server/src/commands/agent-test-runs.ts',
    'apps/server/src/commands/integrations.ts',
    'apps/server/src/commands/storage-connections.ts',
    'apps/server/src/commands/pack-hire.ts',
    'apps/server/src/commands/pack-holders.ts',
    'apps/server/src/commands/pack-authoring.ts',
    'apps/server/src/commands/provider-keys.ts',
    'apps/server/src/commands/org-provider-keys.ts',
    'apps/server/src/commands/pr-replays.ts',
    'apps/server/src/commands/pr-size-check.ts',
    'apps/server/src/commands/pr-size-status.ts',
    'apps/server/src/commands/pr-review-runs.ts',
    'apps/server/src/commands/schedule-triggers.ts',
    'apps/server/src/commands/forges.ts',
    'apps/server/src/commands/release-pr.ts',
    'apps/server/src/commands/suite-jobs.ts',
    'apps/server/src/commands/devops-retire.ts',
    'apps/server/src/commands/devops-refusal.ts',
    'apps/server/src/commands/devops-follow.ts',
    'apps/server/src/commands/devops-cancel.ts',
    'apps/server/src/commands/phase-followups.ts',
    'apps/server/src/commands/repo-create.ts',
    'apps/server/src/commands/update-check.ts',
    'apps/server/src/commands/stack.ts',
    'apps/server/src/commands/org-folders.ts',
    'apps/server/src/commands/agent-mentions.ts',
    'apps/server/src/commands/drafts.ts',
    'apps/server/src/commands/outbox.ts',
    'apps/server/src/commands/finalize.ts',
    'apps/server/src/commands/sharing.ts',
    'apps/server/src/commands/workstations.ts',
    'apps/server/src/commands/dependency-decisions.ts',
    'apps/server/src/commands/passkeys.ts',
    'apps/server/src/storage-relay/hub.ts',
    'apps/server/src/storage-relay/direct.ts',
    'apps/server/src/delivery/ci-runs.ts',
    'apps/server/src/delivery/ci-checks.ts',
    'apps/server/src/delivery/recipes.ts',
    'apps/server/src/delivery/commit-probe.ts',
    'apps/server/src/delivery/runs.ts',
    'apps/server/src/delivery/setup.ts',
    'apps/server/src/release/signing.ts',
    'apps/server/src/queries/misc.ts',
    'apps/server/src/queries/provider-accounts.ts',
    'apps/server/src/queries/ceo.ts',
    'apps/server/src/provider-keys/caps.ts',
    'apps/server/src/provider-keys/live-usage.ts',
    'apps/server/src/chat/ceo-turns.ts',
    'apps/server/src/chat/relay.ts',
    'apps/server/src/dispatcher/shift-wait.ts',
    'apps/server/src/dispatcher/devops.ts',
    'apps/server/src/dispatcher/bottleneck.ts',
    'apps/server/src/projections/journey-waits.ts',
    'apps/server/src/projections/platform-audit.ts',
    'apps/server/src/governance/offboarding.ts',
    // desktop app
    'apps/desktop/src',
    // shared texts people read (never the whole package: it holds texts for agents)
    'packages/shared/src/preflight',
    'packages/shared/src/integrations/registry.ts',
    'packages/shared/src/models',
    'packages/shared/src/security/local-steps.ts',
    'packages/shared/src/setup',
    'packages/shared/src/safety.ts',
    'packages/shared/src/desk/choices.ts',
    'packages/shared/src/desk/owner-word.ts',
    'packages/shared/src/api/push.ts',
    'packages/shared/src/devops/switch-places.ts',
    'packages/shared/src/forms/offline.ts',
    'packages/shared/src/ceo/involvement-words.ts',
    'packages/shared/src/orgs/plans.ts',
    'packages/shared/src/stacks/catalogue.ts',
    'packages/shared/src/cloud/cost.ts',
    'packages/shared/src/bootstrap/words.ts',
    // shared: check, deploy, review and role texts people read
    'packages/shared/src/delivery/ci-import-github.ts',
    'packages/shared/src/delivery/ci.ts',
    'packages/shared/src/delivery/recipe.ts',
    'packages/shared/src/delivery/setup.ts',
    'packages/shared/src/delivery/setup-compile.ts',
    'packages/shared/src/journeys/steps-validate.ts',
    'packages/shared/src/review/replay.ts',
    'packages/shared/src/review/pr-review.ts',
    'packages/shared/src/release/docs-prep-task.ts',
    'packages/shared/src/release/docs-prep-videos.ts',
    'packages/shared/src/roles/explain.ts',
    'packages/shared/src/roles/validate.ts',
    'packages/shared/src/capabilities/parse.ts',
    'packages/shared/src/phases/index.ts',
  ],
  exclude: [
    /\/test\//,
    /\.test\.[cm]?[jt]sx?$/,
    /\/__tests__\//,
    /\.d\.ts$/,
    /^apps\/web\/src\/mocks\//,
    /\/node_modules\//,
    /\/dist\//,
  ],
  browser: [/^apps\/web\/src\//, /^apps\/desktop\/src\/renderer\//, /^apps\/runner\/src\/window\/static\//],
  extensions: ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.md', '.sh', '.ps1', '.html'],
};

export interface AllowEntry {
  file: string;
  /** Part of the scanned text that may keep its old word. */
  text: string;
  reason: string;
}

/** Reviewed exceptions. Keep it short; every entry must still be used. */
export const ALLOW: readonly AllowEntry[] = [
  {
    file: 'apps/runner/src/policy/trust-profile.ts',
    text: 'I accept the Standard profile',
    reason: 'The older typed sentence, still accepted so old scripts keep working; never shown',
  },
  {
    file: 'apps/web/src/lib/sandbox.ts',
    text: 'Set "sandbox" back to "required"',
    reason: '"sandbox" is the key in config.json, shown as it is written there',
  },
  {
    file: 'apps/web/src/components/delegation/DelegateGrants.tsx',
    text: 'Agents',
    reason: 'Heading of a list of single agents in a picker, not the group',
  },
  {
    file: 'apps/web/src/components/interests/RunLog.tsx',
    text: 'Agents',
    reason: 'Heading of the agents who worked on a run, not the group',
  },
  {
    file: 'apps/web/src/components/workstations/uninstall-words.ts',
    text: 'Guildwise HQ runner',
    reason: 'The Windows task name as the system shows it; the page shows it in a code box',
  },
  {
    file: 'packages/shared/src/delivery/setup-compile.ts',
    text: 'signed runner release',
    reason:
      'Text of the generated deploy script: the page compares its hash with scripts/<env>.sh, so new words would mark every existing script as edited by hand',
  },
  {
    file: 'packages/shared/src/delivery/setup-compile.ts',
    text: '# the runner checked the vault file',
    reason:
      'Comment in the generated deploy script: the page compares its hash with scripts/<env>.sh, so new words would mark every existing script as edited by hand',
  },
  {
    file: 'apps/runner/src/shifts/supervisor.ts',
    text: 'runner:',
    reason: 'Rule code of a refused command in the audit row (`runner:<rule>`), a value code compares',
  },
  {
    file: 'apps/runner/src/chat/chat.ts',
    text: 'Commands that leave this workstation stay blocked in a chat',
    reason: "Answer to the DevOps engineer's `aom devops-approval` in a chat: only the agent reads it",
  },
  {
    file: 'apps/runner/src/chat/chat.ts',
    text: 'graph is not available on this workstation',
    reason:
      "Answers to the CEO's `aom ceo route` and to an agent's `aom graph` command: only the agent reads them",
  },
  {
    file: 'apps/runner/src/chat/chat.ts',
    text: "cannot read the runner's logs",
    reason: "Refusal of an agent's `aom runner status` or `aom runner logs`: only the agent reads it",
  },
  {
    file: 'apps/runner/src/chat/chat.ts',
    text: 'this runner cannot reach the server for files',
    reason: "Answer to an agent's `aom card attach` or attachments request: only the agent reads it",
  },
  {
    file: 'apps/runner/src/chat/chat.ts',
    text: 'this runner has no ticket adapters',
    reason: "Answer to an agent's `aom source read`: only the agent reads it",
  },
  {
    file: 'apps/runner/src/delegate/delegate.ts',
    text: 'is not offered on this workstation',
    reason:
      'Refusal of `aom delegate` before the delegate starts (nothing is booked or shown): only the calling agent reads it',
  },
  {
    file: 'apps/runner/src/delegate/delegate.ts',
    text: 'no runtime is available on this workstation to run a delegate',
    reason:
      'Refusal of `aom delegate` before the delegate starts (nothing is booked or shown): only the calling agent reads it',
  },
  {
    file: 'apps/runner/src/delegate/delegate.ts',
    text: 'within the limits of your sandbox',
    reason:
      "The delegate agent's own instructions (a writing and a read-only delegate): only that agent reads them",
  },
  {
    file: 'apps/runner/src/adapters/sandbox-placeholders.ts',
    text: 'runner:',
    reason:
      "Hold tag of the Guildwise app's own git work in a working folder, compared in code and never shown",
  },
  {
    file: 'apps/runner/src/sandbox/sandbox.ts',
    text: 'not added to the sandbox write list',
    reason: "A line in the Guildwise app's log on that computer: only the log reads it, never a conversation",
  },
];
