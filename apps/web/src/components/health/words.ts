/**
 * The words of Settings "Is everything working?" and Computers (boards s-01 to s-04, GW2-02-SCREENS; prototype `health()`).
 * Words marked "not drawn" have no board yet and wait for the owner's confirmation.
 */
export const HEALTH_WORDS = {
  // s-01
  title: 'Is everything working?',
  sub: 'One list of what your team depends on. Each line that is not green has a button that fixes it.',
  checkAgain: 'Check again',
  checked: (n: number) => `Checked ${n} things just now`,
  // not drawn
  checking: 'Checking…',
  couldNotCheck: 'Could not check',
  noneOnline: 'No computer is online to check.',
  notAnswered: 'The computer has not answered yet.',
  tryAgain: 'Try again',
  // s-03
  computersTitle: 'Computers',
  computersSub: 'Where your team works. Each computer has a private space the agents cannot leave.',
  addComputer: 'Add a computer',
  noComputer: 'No computer yet',
  noComputerSub: 'Agents need one to work on.',
  connectThis: 'Connect this computer',
  privateSpace: 'Agents’ private space',
  healthy: 'Healthy',
  app: 'Guildwise app',
  disk: 'Disk used by projects and tools',
  safety: 'Safety settings',
  // s-04
  mostOften: 'Most often it was restarted and Guildwise did not start again.',
  reconnect: 'Try to reconnect',
  // not drawn: a computer that was linked but never connected yet (first install still running)
  settingUp: 'Being set up. It appears here as soon as the setup on that computer is finished.',
  settingUpLate: 'Still not here after 30 minutes? Run the setup command on that computer again.',
  settingUpBadge: 'Being set up',
  moveTo: (name: string) => `Move its work to ${name}`,
  // not drawn
  checksHere: 'Checks on this computer',
  checksNext: (time: string) => `Next checks around ${time}.`,
  checksTooOld: (name: string) =>
    `No checks have arrived: Guildwise on ${name} is too old to send them. Update it.`,
  checksAfterConnect: (name: string) =>
    `No checks have arrived yet. They come about a minute after ${name} connects.`,
  checksRunning: (name: string, time: string) =>
    `No checks have arrived yet. ${name} is running them now; expected by ${time}.`,
  checksNoAnswer: (name: string, time: string) =>
    `No checks have arrived yet. ${name} did not answer when asked at ${time}.`,
  checksExpected: (time: string) => `No checks have arrived yet. They are expected at ${time}.`,
  checksOverdue: (time: string) => `No checks have arrived yet. They were expected at ${time}.`,
  checksOverdueUnknown: 'No checks have arrived yet.',
  checksAgainFrom: 'Check again from the Settings overview.',
  moveChoose: 'Move its work…',
  noTarget: 'Connect another computer to move its work.',
  chooseAnother: 'Choose another computer',
  waitingFor: (name: string) => `Waiting for ${name}…`,
  isBack: (name: string) => `${name} is back`,
  noAnswer: (name: string) => `${name} did not answer. Move its work or try again later.`,
} as const;

/** The words of a wait for a computer or a code host on the other screens (not drawn). */
export const WAIT_WORDS = {
  notAnsweredBy: (computer: string) => `${computer} has not answered yet.`,
  checkedNow: 'Checked just now.',
  savedOn: (computer: string) => `Saved on ${computer}.`,
  notTaken: (computer: string) => `${computer} did not take the change.`,
  saving: 'Saving…',
  syncing: 'Syncing…',
  signingOut: 'Signing out…',
  signingIn: 'Signing in…',
  testing: (what: string) => `Testing with ${what}…`,
  removing: 'Removing…',
  asking: (host: string) => `Asking ${host}…`,
} as const;

/** The section pages s-05 to s-09 (GW2-02-SCREENS). Words marked "not drawn" wait for the owner's confirmation. */
export const SECTION_WORDS = {
  // s-05
  aiTitle: 'AI accounts',
  aiSub: 'The plans your agents think with. Sign-ins stay on your computers.',
  aiAdd: 'Add an AI account',
  // s-06
  codeTitle: 'Code hosting',
  codeSub: 'Where your repositories live and how your team reaches them.',
  // s-07 is the Tools page (pages/SettingsTools.tsx, its own words)
  // s-08 is the Phones and watches page (pages/settings/Devices.tsx, its own words)
  // s-09
  orgTitle: 'Organization',
  orgSub: 'Name, people and what leaves your computer.',
} as const;
