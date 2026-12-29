import type { CodeHost, CodeHostState } from '../../lib/code-hosting.ts';

/** Every visible word of Settings > Code hosting, in one place. */
export const CODE_WORDS = {
  hostLabel: {
    github: 'GitHub',
    gitlab: 'GitLab',
    'bitbucket-cloud': 'Bitbucket',
    'azure-devops': 'Azure DevOps',
    ssh: 'SSH',
  } satisfies Record<CodeHost, string>,
  stateLabel: {
    connected: 'Connected',
    not_connected: 'Not connected',
    attention: 'Needs attention',
    unknown: 'Not reported yet',
  } satisfies Record<CodeHostState, string>,
  connect: 'Connect',
  /** A code host that is not connected, next to the Connect button (the terminal keeps the sign-in command). */
  notSignedIn: 'Not signed in. Click Connect to sign in here.',
  manage: 'Manage',
  hide: 'Hide',
  online: 'Online',
  offline: 'Offline',
  ownSection: 'Your computers',
  othersSection: 'Other people’s computers',
  noComputerTitle: 'No computer yet',
  noComputerBody: 'Code hosting is set up on a computer. Add one first.',
  noComputerAction: 'Add a computer',
  loadFailed: 'Code hosting could not be loaded.',
  ownFailed: 'Your computers could not be loaded.',
  othersFailed: 'The other computers could not be loaded.',
  cardFailed: 'The code hosts of this computer could not be loaded.',
  otherWays: 'Other ways to connect (token, another GitHub host)',
  stopSsh: 'Stop using SSH',
  sshProvider: 'SSH for',
  notReported: 'Not reported yet.',
  checking: 'Checking',
  needsAttention: 'Needs attention',
} as const;

export const offlineNote = (name: string) =>
  `${name} is offline. This is the last known state; changes wait until it is back.`;
export const oldRunnerNote = (min: string) =>
  `Update the Guildwise app to ${min} or later to connect from here; until then run the command shown under “From a terminal” on each tile. The states below are read-only.`;
export const webOffNote = 'Turned off on this computer';
export const setUpBy = (owner: string) =>
  `Code hosting on this computer is set up by ${owner} on their own Settings > Code hosting.`;
export const stopSshTitle = (host: string) => `Stop using SSH for ${host}?`;
export const stopSshBody = (name: string, host: string) =>
  `New clones on ${name} use the ${host} token or sign-in again. The key stays on ${name}; remove it on ${host} to revoke it.`;
export const sshTerminalSub = (provider: string) => `git-connect ${provider} --ssh`;
