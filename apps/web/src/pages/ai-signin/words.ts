/**
 * The words of "Sign in to your AI" (`/start/ai`). DRAWN: exactly as in docs/design/v2/GW2-02-SCREENS.md fr-12, fr-13
 * and fr-14, and the prototype's "Key ending {last4}". UNDRAWN (install, failed, expired, cancelled, the code paste, the
 * key dialog, offline, the computer chooser): proposed words, pending owner confirmation; they all live in `UNDRAWN`.
 */

export type ProviderId = 'claude' | 'chatgpt' | 'gemini';

export const PROVIDER_NAMES: Record<ProviderId, string> = {
  claude: 'Claude',
  chatgpt: 'ChatGPT',
  gemini: 'Gemini',
};
export const RUNTIME_NAMES: Record<ProviderId, string> = {
  claude: 'Claude Code',
  chatgpt: 'Codex',
  gemini: 'Gemini CLI',
};

export const DRAWN = {
  saveAndClose: 'Save and close',
  // fr-12
  title: 'Sign in to your AI',
  lead: 'Agents think with the AI plan you already have. Guildwise adds no AI charge of its own.',
  found: (runtime: string) => `Found on this computer: ${runtime}, signed in`,
  foundAccount: (label?: string, plan?: string) =>
    [label, plan ? `${plan.charAt(0).toUpperCase()}${plan.slice(1)} plan` : undefined]
      .filter(Boolean)
      .join(' · '),
  useThis: 'Use this',
  foundNote: (runtime: string) =>
    `The agents get their own copy of this sign-in inside their private space. Your own ${runtime} keeps working as before.`,
  orElse: 'Or sign in to something else',
  rows: [
    { id: 'claude', name: 'Claude', plan: 'Pro or Max plan', action: 'Sign in' },
    { id: 'chatgpt', name: 'ChatGPT', plan: 'Plus or Pro plan, runs Codex', action: 'Sign in' },
    { id: 'gemini', name: 'Gemini', plan: 'Google AI plan', action: 'Sign in' },
    { id: 'key', name: 'An API key', plan: 'Pay per use, from any provider', action: 'Paste key' },
  ] as const,
  rules: 'Each AI company has its own rules about using a personal plan for automated work.',
  seePlans: 'See what each plan allows.',
  // fr-13
  finishIn: (p: string) => `Finish in the ${p} window`,
  finishLead: (p: string) =>
    `We opened ${p}’s own sign-in page. Approve there and come back; this page moves on by itself.`,
  waitingFor: (p: string) => `Waiting for ${p}…`,
  // fr-14
  signedInTitle: (p: string) => `${p} is signed in`,
  storedOn: (computer: string) =>
    `Your sign-in is stored on ${computer} and nowhere else. Guildwise never sees it.`,
  accountOn: (account: string, computer: string) => `${account} · on ${computer}`,
  keyEnding: (last4: string) => `Key ending ${last4}`,
  signedIn: 'Signed in',
  next: 'Next: connect your code',
  addAnother: 'Add another AI',
} as const;

/** Proposed words for the states the design does not draw. Pending owner confirmation. */
export const UNDRAWN = {
  installing: (runtime: string, computer: string) => `Installing ${runtime} on ${computer}…`,
  installFailed: (runtime: string, computer: string) => `${runtime} could not be installed on ${computer}.`,
  tryAgain: 'Try again',
  signInFailed: (p: string) => `The ${p} sign-in did not finish.`,
  expired: (p: string) => `The ${p} sign-in page expired.`,
  cancelled: (p: string) => `The ${p} sign-in was cancelled.`,
  somethingElse: 'Sign in to something else',
  pasteCode: (p: string) => `Paste the code ${p} shows after you approve.`,
  continue: 'Continue',
  deviceCode: (p: string, code: string) => `Enter this code on the ${p} page: ${code}`,
  openPage: (host: string) => `Open ${host}`,
  keyTitle: 'Paste your API key',
  keyFor: { claude: 'Anthropic (Claude)', chatgpt: 'OpenAI (ChatGPT, Codex)', other: 'Other providers' },
  keyNote: (computer: string) => `The key is sealed in this browser and stored on ${computer} only.`,
  saveKey: 'Save key',
  offline: (computer: string) => `${computer} is offline. Open the Guildwise app on it and try again.`,
  signInOn: 'Sign in on',
  noComputer: 'No computer is connected yet. Connect this computer first.',
} as const;
