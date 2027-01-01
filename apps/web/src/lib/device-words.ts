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
    'Shows each decision. A tap opens it on your iPhone. To answer on the watch itself, add Apple Watch answers under Settings, Phones and watches.',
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

  // Apple Watch answers (a Shortcut with a key per watch).
  watch: {
    title: 'Apple Watch answers',
    sub: 'Answer routine decisions on your Apple Watch with the Guildwise Shortcut. Anything that needs your passkey stays on your phone.',
    add: 'Add Apple Watch answers',
    onIphone: 'Do this on your iPhone',
    onIphoneHint: 'Adding the watch needs a passkey. Add your phone first, then open this page on it.',
    sheetTitle: 'Add Apple Watch answers',
    label: 'Name of the watch',
    defaultLabel: (firstName: string) => `${firstName}'s Apple Watch`,
    confirm: "Confirm it's you",
    secretTitle: 'Your watch key',
    secretHint: 'Shown once. Paste it into the Shortcut when it asks for the watch key.',
    copy: 'Copy watch key',
    copied: 'Copied. The key leaves the clipboard and this page in 60 seconds.',
    clipboardWarning:
      'Universal Clipboard may share it with your other Apple devices signed in to the same Apple account.',
    install: 'Install the Guildwise Shortcut',
    waiting: 'Waiting for your watch… Run the Shortcut once on your watch.',
    connected: (label: string) => `${label} is connected · routine decisions only`,
    advice:
      'Keep a passcode and wrist detection on. A watch must be personal: anyone wearing it can answer routine decisions.',
    row: (label: string) => `${label} · Shortcut · routine decisions only`,
    rowNothing: (label: string) => `${label} · Shortcut · Nothing: just tell me`,
    lastUsed: (date: string) => `last used ${date}`,
    neverUsed: 'not used yet',
    ends: (date: string) => `ends ${date}`,
    ended: 'Ended: renew it to answer from your watch again.',
    renew: 'Renew',
    renewed: (date: string) => `Renewed: it now ends ${date}.`,
    remove: 'Remove',
    removeTitle: 'Remove this watch?',
    removeBody:
      'The watch key stops at once. Answers it gave in the last 30 seconds are not sent. You can add the watch again later.',
    removed: 'Watch removed',
    done: 'Done',
  },

  // The Guildwise app on a phone (a key per person and organization, read the Desk and chat with the CEO).
  phoneApp: {
    title: 'Guildwise app on your phone',
    sub: (ceoName: string) =>
      `Read your Desk and chat with ${ceoName} from the Guildwise app. It cannot answer or approve anything.`,
    add: 'Pair a phone',
    sheetTitle: 'Pair a phone',
    advice:
      'Confirm with your passkey, then scan the code with the Guildwise app. The code works once, for 5 minutes.',
    confirm: "Confirm it's you",
    qrLabel: 'Pairing code for the Guildwise app',
    codeHint: 'Or type this code in the app:',
    address: (base: string) => `Server address: ${base}`,
    codeEnds: (time: string) => `The code ends at ${time}.`,
    waiting: 'Waiting for your phone…',
    paired: (label: string) => `${label} is paired.`,
    expired: 'This code has ended. Close this and pair again.',
    row: (label: string, org: string) => `${label} · ${org}`,
    added: (date: string) => `added ${date}`,
    lastUsed: (date: string) => `last used ${date}`,
    neverUsed: 'not used yet',
    ended: 'Ended: pair the phone again to use it.',
    remove: 'Remove',
    removeTitle: 'Remove this phone?',
    removeBody: 'The phone stops at once: its next request is refused and an open connection ends.',
    removed: 'Phone removed',
    listFailed: 'Could not load your phones.',
    retry: 'Try again',
    endedBadge: 'Ended',
    done: 'Done',
  },
} as const;
