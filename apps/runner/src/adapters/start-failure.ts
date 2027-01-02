// What a person can do about an AI tool that could not start. The adapters keep their own message (shifts, logs and agents
// read it) and add one of these codes; a chat turn turns the code into plain words (chat/start-error.ts).

export const START_FAILURE = {
  /** The private space that keeps the AI tool apart from the rest of the computer cannot start. */
  privateSpace: 'private_space_unavailable',
  /** The AI tool has no sign-in on this computer. */
  signIn: 'ai_not_signed_in',
  /** The AI tool needs an API key on this computer and none was found. */
  apiKey: 'api_key_missing',
  /** The AI account the conversation should use is not set up on this computer. */
  accountMissing: 'account_missing',
} as const;

export type StartFailureCode = (typeof START_FAILURE)[keyof typeof START_FAILURE];

const CODES: ReadonlySet<string> = new Set(Object.values(START_FAILURE));

/** An Error whose message stays as it is and whose `code` says what a person can do about it. */
export const startFailure = (code: StartFailureCode, message: string): Error =>
  Object.assign(new Error(message), { code });

/** The start failure code of a thrown value, if it has one. */
export function startFailureOf(err: unknown): StartFailureCode | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && CODES.has(code) ? (code as StartFailureCode) : undefined;
}
