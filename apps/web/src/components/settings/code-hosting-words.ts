import type { PreflightState } from '@aom/shared';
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
  /** A forge whose saved sign-in the host refused, next to the Manage button. */
  refused: 'The saved sign-in was refused. Click Connect to sign in again.',
  /** The first sentence of `notSignedIn`, where the reader cannot sign in themselves. */
  notSignedInShort: 'Not signed in.',
  /** The overview and another member's computer: a code host with a problem (never the check's own text). */
  hostAttention: 'A code host needs attention. Open Code hosting to see which one.',
  /** The overview and another member's computer: a code host that could not be reached. */
  hostUnreachable: 'A code host could not be reached. It is checked again later.',
} as const;

/** Who can sign in on someone else's computer: by name when known. */
export const ownerCanSignIn = (owner?: string | null): string => {
  const name = owner?.trim();
  return name ? `${name} can sign in on this computer.` : 'The owner of this computer can sign in.';
};

/** The Code hosting line of the Settings overview for a sign-in check that is not ok. Never the check's own text. */
export function codeOverviewLine(state: PreflightState): string {
  if (state === 'needs_you') return CODE_WORDS.stateLabel.not_connected;
  if (state === 'waiting' || state === 'running') return CODE_WORDS.hostUnreachable;
  return CODE_WORDS.hostAttention;
}

/** The sentence on another member's computer for a sign-in check that is not ok: who can sign in, never a sign-in step. */
export function otherComputerLine(state: PreflightState, owner?: string | null): string {
  if (state === 'needs_you') return `${CODE_WORDS.notSignedInShort} ${ownerCanSignIn(owner)}`;
  if (state === 'waiting' || state === 'running') return CODE_WORDS.hostUnreachable;
  return `${CODE_WORDS.needsAttention}. ${ownerCanSignIn(owner)}`;
}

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
