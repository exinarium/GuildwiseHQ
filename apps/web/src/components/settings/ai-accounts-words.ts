import type { AiService, AiServiceState } from '../../lib/ai-accounts.ts';

/** Every new visible word of Settings > AI accounts, in one place. */
export const AI_WORDS = {
  serviceLabel: {
    claude: 'Claude',
    chatgpt: 'ChatGPT',
    gemini: 'Gemini',
    keys: 'Model keys',
  } satisfies Record<AiService, string>,
  runtimeLabel: {
    claude: 'Claude Code',
    chatgpt: 'Codex',
    gemini: 'Gemini CLI',
    keys: 'API keys and cloud accounts',
  } satisfies Record<AiService, string>,
  stateLabel: {
    connected: 'Connected',
    not_connected: 'Not connected',
    attention: 'Needs attention',
    unknown: 'Not reported yet',
  } satisfies Record<AiServiceState, string>,
  connect: 'Connect',
  manage: 'Manage',
  hide: 'Hide',
  online: 'Online',
  offline: 'Offline',
  live: 'Live',
  othersSection: 'Other people’s computers',
  noComputerTitle: 'No computer yet',
  noComputerBody: 'AI accounts are signed in on a computer. Add one first.',
  noComputerAction: 'Add a computer',
  notReported: 'Not reported yet.',
  checking: 'Checking',
  needsAttention: 'Needs attention',
  orgKey: '(organization key)',
  runtimesFailed: 'The AI accounts of this computer could not be read.',
  modelProviders: 'Organization keys and monthly caps: Settings, Model providers',
} as const;

export const offlineNote = (name: string) =>
  `${name} is offline. This is the last known state; changes wait until it is back.`;
export const oldRunnerNote = (min: string) =>
  `Update to runner >= ${min} to connect from here; until then run the command shown under “From a terminal” on each tile. The states below are read-only.`;
export const webOffNote = 'Turned off on this computer (guildwise-runner integrations allow-web on)';
export const setUpBy = (owner: string) =>
  `AI accounts on this computer are set up by ${owner} on their own Settings > AI accounts.`;
export const lastKnown = (when: string) => `Last known ${when}`;
export const namedLine = (keys: string[]) => `+ ${keys.join(', ')}`;
export const install = (runtime: string) => `Install ${runtime}`;
/** The provider's name of a login runtime on the page (`codex` is ChatGPT). */
export const providerOf = (kind: string): string =>
  kind === 'codex' ? 'ChatGPT' : kind === 'gemini' ? 'Gemini' : kind;
export const SIGN_OUT_WORDS = {
  disconnect: 'Disconnect',
  title: (provider: string, computer: string) => `Disconnect the main ${provider} account on ${computer}?`,
  body: (computer: string) =>
    `Guildwise signs this account out on ${computer}. Shifts already running finish first.`,
  agentsIntro: (provider: string) =>
    `These agents use it and stop using ${provider} there until you sign in again:`,
  noAgents: 'No agent uses it right now.',
  done: (provider: string) => `Main ${provider} account disconnected`,
} as const;

export const terminalSignOut = (service: 'chatgpt' | 'gemini', computer: string) =>
  service === 'chatgpt'
    ? `To sign the main ChatGPT account out, sign out of Codex in a terminal on ${computer}.`
    : `To sign the main Gemini account out, sign out of the Gemini CLI in a terminal on ${computer}.`;
