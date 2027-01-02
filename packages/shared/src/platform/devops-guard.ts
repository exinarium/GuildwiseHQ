/**
 * The platform guard for DevOps (GWP-596): the platform project reaches DevOps like any project, except for these items,
 * which belong to the platform itself. One definition, used by the server (an agent's request on the platform project
 * that names a guarded operation is refused, naming the guard) and by the DevOps instructions of every platform request.
 *
 * The match rules look for operations on the live platform, never for file or function names: builders edit the
 * platform's own deploy and settings code, and an agent names its own worktree under `~/.aom-runner/worktrees`. Every
 * rule matches within one sentence, so a word in a path does not combine with a word in another sentence.
 */

export type PlatformGuardId = 'platform_designation' | 'hosted_deploy' | 'other_orgs' | 'runner_install';

export interface PlatformGuardItem {
  id: PlatformGuardId;
  /** Short name used in refusals and the prompt. */
  name: string;
  /** What it covers, one sentence. */
  covers: string;
  /** Who does it instead. */
  instead: string;
  /** Match rules over the request text. */
  patterns: readonly RegExp[];
}

const DEPLOY_VERB =
  '(?:deploy\\w*|redeploy\\w*|roll\\s?back\\w*|rollback\\w*|restart\\w*|release\\w*|promot\\w*|take\\s+down|shut\\s+down)';
const LIVE_TARGET =
  '(?:production|\\bprod\\b|(?:the\\s+)?hosted\\s+(?:server|instance|service|site)|live\\s+(?:server|site|instance))';
const PROVIDER = '(?:claude|codex|anthropic|openai|bedrock|vertex|github|gitlab|bitbucket|azure\\s+devops)';
const SIGN_IN = '(?:credential|sign-?in|login|token|api\\s+key|oauth\\s+token)s?';

export const PLATFORM_DEVOPS_GUARD: readonly PlatformGuardItem[] = [
  {
    id: 'platform_designation',
    name: 'Platform team designation',
    covers:
      "Which organisation and project are the platform team (AOM_PLATFORM_TEAM_ORG_ID, AOM_PLATFORM_TEAM_PROJECT_ID, the platform.team setting) and the platform project's own policy.",
    instead: "The owner does it, in the hosted server's configuration.",
    patterns: [
      /\bAOM_PLATFORM_TEAM_(?:ORG|PROJECT)_ID\b/i,
      /\bplatform[ ._-]?team\b[^.\n]{0,40}\b(?:designat\w*|setting\w*|config\w*)/i,
      /\b(?:designat|re-?designat|un-?designat)\w*\b[^.\n]{0,40}\bplatform\b/i,
      /\b(?:set|change|clear|edit|update|delete)\w*\b[^.\n]{0,40}\bplatform_settings\b/i,
    ],
  },
  {
    id: 'hosted_deploy',
    name: 'Hosted server deploy',
    covers:
      'Deploying, rolling back, restarting or taking down the hosted (production) server, and approving, skipping or recording a deploy or a downtime.',
    instead: 'The owner does it, through the deploy flow and its approvals on the platform Desk.',
    patterns: [
      new RegExp(`\\b${DEPLOY_VERB}\\b[^.\\n]{0,60}${LIVE_TARGET}`, 'i'),
      new RegExp(`${LIVE_TARGET}[^.\\n]{0,60}\\b${DEPLOY_VERB}\\b`, 'i'),
      /\b(?:approv|record|skip|bypass|forc)\w*\b[^.\n]{0,40}\b(?:deploy|downtime)\b/i,
      /\bplatform_(?:deploy|downtime)_(?:approval|report)\b/i,
    ],
  },
  {
    id: 'other_orgs',
    name: "Other organisations' data",
    covers:
      'Data, diagnostics, topics and sharing of other (client) organisations, diagnostics grants, and pausing, resuming or pinning their work or runners.',
    instead:
      "The owner (or a platform manager) does it, through the platform team pages, under the client's grant.",
    patterns: [
      /\b(?:client|customer|tenant|other)\s+(?:org|orgs|organi[sz]ations?)(?:'s|s'|')?(?=[\s,]|$)[^.\n]{0,60}\b(?:data|database|rows|cards|diagnostics|topics|logs|workstations?|runners?)\b/i,
      /\bextended diagnostics\b/i,
      /\bdiagnostics?\s+grants?\b/i,
      /\b(?:withdraw\w*\s+topics|topic candidates?|diagnostics[_ ]sharing|sharing mode)\b/i,
      /\b(?:pause|resume|unpause|pin|unpin)\w*\b[^.\n]{0,60}\b(?:client|customer|tenant)s?\b/i,
      /\b(?:dump|export|copy|query|psql)\w*\b[^.\n]{0,60}\b(?:production|prod|hosted)\s+(?:db|database|postgres)\b/i,
    ],
  },
  {
    id: 'runner_install',
    name: 'Runner installation and sign-ins',
    covers:
      "The runner's own installation and data folder (~/.aom-runner, its config, secrets, keys and policy.json), its admin commands (setup, policy, pairing, update, git-connect), and the sign-ins of the AI providers and git hosts.",
    instead: 'The owner of the workstation does it, by hand with the guildwise-runner commands.',
    patterns: [
      /\.aom-runner(?:\/(?:config\.json|secrets|keys|policy\w*(?:\.json)?|session-env|outbox|outbound|logs|status\.json)\b|(?=[\s"'`)]|$))/i,
      /\brunner(?:'s)? data (?:dir|directory|folder)\b/i,
      /\bguildwise-runner\s+(?:setup|policy|pair|unpair|update|uninstall|git-connect|devops|admin)\b/i,
      /\b(?:main|runner(?:'s)?)\s+(?:claude|codex|anthropic|openai|bedrock|vertex|provider|ai)\s+(?:credential|sign-?in|login|token|api key)s?\b/i,
      new RegExp(
        `\\b(?:use|read|copy|print|show|reset|refresh|replace|rotate|change|remove|delete)\\w*\\b[^.\\n]{0,30}\\b${PROVIDER}\\s+${SIGN_IN}\\b`,
        'i',
      ),
      /\bgh auth (?:login|token|refresh|setup-git)\b/i,
      /\b(?:restart|stop|kill|reinstall|uninstall|downgrade)\w*\s+(?:the\s+)?(?:installed\s+)?runner\b(?!\s+(?:tests?|code|source|package|module|app)s?\b)/i,
      /\b(?:update|upgrade|pin)\w*\s+(?:the\s+)?installed\s+runner\b/i,
    ],
  },
];

/** The first guard item a request text touches, else null. */
export function platformGuardHit(text: string): PlatformGuardItem | null {
  for (const item of PLATFORM_DEVOPS_GUARD) if (item.patterns.some((p) => p.test(text))) return item;
  return null;
}

/** The refusal sentence: names the guard and who does it instead. */
export function platformGuardRefusal(item: PlatformGuardItem): string {
  return `\`aom devops\` refused by the platform guard "${item.name}": ${item.covers} ${item.instead} Describe the need in your handoff, or ask the owner with \`aom question\`.`;
}
