/**
 * The words of Settings "Is everything working?" and Computers (boards s-01 to s-04, GW2-02-SCREENS; prototype `health()`).
 * Words marked "not drawn" have no board yet and wait for the owner's confirmation.
 */
export const HEALTH_WORDS = {
  // s-01
  title: 'Is everything working?',
  sub: 'One list of what your team depends on. Each line that is not green has a button that fixes it.',
  checkAgain: 'Check again',
  footnote: 'This page replaces the Workstations box in the sidebar and the doctor command.',
  checked: (n: number) => `Checked ${n} things just now`,
  // not drawn
  checking: 'Checking…',
  couldNotCheck: 'Could not check',
  noneOnline: 'No computer is online to check.',
  // s-03
  computersTitle: 'Computers',
  computersSub: 'Where your agents work. Each one has a private space the agents cannot leave.',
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
  moveTo: (name: string) => `Move its work to ${name}`,
  // not drawn
  checksHere: 'Checks on this computer',
  moveChoose: 'Move its work…',
  noTarget: 'Connect another computer to move its work.',
  chooseAnother: 'Choose another computer',
  waitingFor: (name: string) => `Waiting for ${name}…`,
  isBack: (name: string) => `${name} is back`,
  noAnswer: (name: string) => `${name} did not answer. Move its work or try again later.`,
} as const;
