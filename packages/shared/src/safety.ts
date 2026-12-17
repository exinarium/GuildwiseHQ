import { z } from 'zod';

/** The two presets of the one safety choice. Balanced is the terminal's Standard, Strict is its Strict. */
export const SAFETY_PRESETS = ['balanced', 'strict'] as const;
export type SafetyPreset = (typeof SAFETY_PRESETS)[number];

/** Screen words of the safety choice (GW2-02 fr-06), shared by the app, the web and the terminal question. */
export const SAFETY_CHOICE_WORDS = {
  title: 'Choose how careful to be',
  line: 'One choice now. You can change the details later.',
  balanced: {
    name: 'Balanced',
    chip: 'Most people choose this',
    text: 'Agents may install tools from a trusted list and run tests in containers. Anything that reaches outside the private space asks you first.',
  },
  strict: {
    name: 'Strict',
    text: 'Every tool install and every network destination asks you first. Slower, with more approvals.',
  },
  seeSettings: 'See the 12 settings behind this choice',
  continue: 'Continue',
  modalTitle: 'What “Balanced” and “Strict” set',
  modalNote: 'Columns: setting, Balanced, Strict. All twelve are in Settings, Computers.',
  close: 'Close',
  settingsRow: 'Careful by default',
  settingsButton: 'Safety settings',
} as const;

/** A requested change of the safety settings of one computer: a preset, or some of the simple settings. Never free text. */
export const SafetyChangeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('preset'), preset: z.enum(SAFETY_PRESETS) }).strict(),
  z
    .object({
      kind: z.literal('settings'),
      set: z
        .object({
          devopsRequests: z.enum(['ask', 'auto']).optional(),
          deploy: z.enum(['ask', 'off']).optional(),
          devopsInstall: z.boolean().optional(),
          toolInstall: z.boolean().optional(),
          hygiene: z.enum(['run', 'ask']).optional(),
        })
        .strict()
        .refine((s) => Object.keys(s).length > 0),
    })
    .strict(),
]);
export type SafetyChange = z.infer<typeof SafetyChangeSchema>;

/** The command the server sends: it only proposes; the runner holds it for the approval passkey of that computer. */
export const SafetyRequestPayloadSchema = z
  .object({
    change: SafetyChangeSchema,
    requestedBy: z.string().max(200),
    /** Set by the runner itself when it holds the change (the settings it saw); never by the server. */
    base: z.string().max(64).optional(),
  })
  .strict();
export type SafetyRequestPayload = z.infer<typeof SafetyRequestPayloadSchema>;

/** Words of the states drawn for the safety choice on a computer (GW2-02 fr-06). */
export const SAFETY_STATE_WORDS = {
  empty: 'Nothing chosen yet. Pick Balanced or Strict.',
  waiting: 'Waiting for you to touch the approval passkey on this computer. Nothing has changed yet.',
  failed:
    'The change was not made. The approval passkey was refused, cancelled or not available. Nothing changed.',
  offline: 'This computer is offline. Nothing changed.',
  sent: 'Sent to this computer. It asks for the approval passkey there.',
} as const;

/** The twelve settings behind the choice, with what Balanced and Strict set (null: this choice does not change it). */
export const SAFETY_SETTING_ROWS: ReadonlyArray<{
  n: string;
  label: string;
  balanced: string | null;
  strict: string | null;
}> = [
  { n: '0', label: 'How much DevOps may do without asking', balanced: 'Balanced', strict: 'Strict' },
  {
    n: '1',
    label: 'DevOps helpers that may work outside the safety box',
    balanced: 'Yes for every helper',
    strict: 'As you set it',
  },
  { n: '2', label: 'When the website asks a DevOps helper for something', balanced: null, strict: null },
  { n: '3', label: 'Docker, for apps your agents build and test', balanced: null, strict: null },
  { n: '4', label: 'Publishing your apps', balanced: null, strict: null },
  {
    n: '5',
    label: 'Install scripts that come with your code projects',
    balanced: 'Yes for the projects listed',
    strict: 'No',
  },
  { n: '6', label: 'Video transcripts (yt-dlp)', balanced: null, strict: null },
  {
    n: '7',
    label: 'DevOps helpers may install the tools projects need',
    balanced: 'Yes',
    strict: 'As you set it',
  },
  {
    n: '8',
    label: 'DevOps may download the tools projects need (checksum-checked)',
    balanced: null,
    strict: null,
  },
  { n: '9', label: 'Tidy the code folders every day', balanced: null, strict: null },
  {
    n: '10',
    label: 'The most DevOps may get from a click (Docker, internet for test containers)',
    balanced: null,
    strict: null,
  },
  { n: '11', label: 'Browser for end-to-end tests', balanced: null, strict: null },
];
