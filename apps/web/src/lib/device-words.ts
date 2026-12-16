/**
 * The words of Settings > Phones and watches (board s-08) and the wrist policy card (d-03), as drawn (GW2-01-SPEC s4,
 * GW2-02-SCREENS). The words no board draws are kept together at the end so they can be changed in one edit; they are
 * pending the owner's confirmation.
 */
export const DEVICE_WORDS = {
  // s-08
  title: 'Phones and watches',
  sub: 'Where decisions reach you, and what each device may decide.',
  mayDecide: {
    everythingComputer: 'Passkey · may decide everything',
    everythingPhone: 'Passkey with fingerprint · may decide everything',
    routine: 'No passkey · routine decisions only',
  },
  active: 'Active',
  notAdded: 'Not added',
  quietTitle: 'Quiet hours',
  quietSentence: (start: string, end: string) =>
    `Hold routine decisions between ${start} and ${end}. Anything blocking a release still comes through.`,
  sendTest: 'Send a test',
  // d-03
  policyTitle: 'What your wrist may decide',
  routineTitle: 'Routine decisions',
  routineChip: 'On unless you change it',
  routineHint:
    'Answer questions, approve plans, tool installs from the trusted list, retries. All can be undone for 30 seconds.',
  nothingTitle: 'Nothing: just tell me',
  nothingHint: 'The watch shows what is waiting. You decide on the phone.',
  never:
    'Never from the wrist: code merges, releases to your live site, new access for an agent, secrets, spending, deleting. Saying no never needs a passkey.',
  kinds: { computer: 'Computer', phone: 'Phone', watch: 'Watch' },

  // Not drawn: pending owner confirmation.
  mayDecideNothing: 'No passkey · Nothing: just tell me',
  wearOsWatch: 'Wear OS watch',
  listFailed: 'Your devices could not be loaded.',
  tryAgain: 'Try again',
  remove: 'Remove',
  added: (date: string) => `Added ${date}`,
  lastUsed: (date: string) => `last used ${date}`,
  unreachable: (n: number) => `${n} failed attempt${n === 1 ? '' : 's'}`,
  allDevices: 'All devices',
  testSent: (n: number) => `Test sent to ${n} device${n === 1 ? '' : 's'}`,
  testFailed: 'The test could not be delivered. Remove the device and add it again.',
  from: 'From',
  to: 'To',
} as const;
