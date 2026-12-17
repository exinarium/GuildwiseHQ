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
  addDevice: 'Add a device',
  add: 'Add',
  // d-01..d-03
  setupTitle: 'Decide from your phone and your wrist',
  setupSub: 'The team stops only when a decision is yours. Answer it wherever you are and they carry on.',
  scanTitle: '1. Scan with your phone',
  scanHint:
    'Opens Guildwise, signs you in with your passkey and offers “Add to Home Screen”. Then allow notifications.',
  connected: (name: string) => `${name} is connected.`,
  watchTitle: '2. Approve from your watch',
  watchHint:
    'Routine decisions get Approve and Not now buttons on your wrist. Anything that changes your main code, your live site or what the team can reach shows “Open on phone” and asks for your passkey.',
  wearOs: 'Wear OS and Galaxy Watch',
  wearOsHint: 'Buttons on your wrist, straight from your Android phone. Nothing to install.',
  turnOn: 'Turn on',
  on: 'On',
  appleWatch: 'Apple Watch',
  appleWatchHint:
    'Shows each decision. A tap opens it on your iPhone. Buttons on the watch itself come later.',
  appleWatchChip: 'Shows, tap to open',
  skip: 'Skip for now',
  testWrist: 'Send a test to my wrist',
  done: 'Done',

  // Not drawn: pending owner confirmation.
  mayDecideNothing: 'No passkey · Nothing: just tell me',
  // A phone added by scanning a code: its passkey signs in, but approving a passkey-level item still needs a computer's
  // passkey, so it decides what any other phone decides.
  signInPasskeyRoutine: 'Passkey for sign-in · routine decisions only',
  signInPasskeyNothing: 'Passkey for sign-in · Nothing: just tell me',
  // A sign-in passkey no device in the list carries (notifications never allowed on that phone).
  signInOnlyTitle: 'Signed in, no notifications',
  signInOnlyLine: 'Passkey for sign-in · notifications not allowed on this phone',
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
  usePasskey: 'Use passkey',
  allowHint: 'Then allow notifications.',
  allowNotifications: 'Allow notifications',
  installApp: 'Add to Home Screen',
  iosInstall:
    'To get notifications on iPhone, tap Share, then “Add to Home Screen”, and open Guildwise from there.',
  codeFailed: 'This code has expired or was already used. Show a new code on your computer.',
  newCode: 'Show a new code',
  passkeyCancelled: 'The passkey prompt was cancelled or timed out.',
  signInPasskey: 'Sign in with a passkey',
  codeLabel: 'Code to scan with your phone',
} as const;
