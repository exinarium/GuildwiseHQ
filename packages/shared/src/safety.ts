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
    text: 'Your team may install tools from a trusted list and run tests in containers. Anything that reaches outside its private space asks you first.',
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

/** Words of the maintenance permission for the web and the desktop app (the runner keeps its own in one place too). */
export const MAINTENANCE_WORDS = {
  title: 'Maintenance permission',
  off: 'Off',
  on: 'On',
  notReported: 'Not reported yet',
  setupDefault:
    'Maintenance permission: Off. You can turn it on later in Settings on this computer, with your approval passkey.',
  turnOnInSettings: 'Turn it on in Settings',
  line: 'Lets DevOps do routine upkeep for your organization on this computer without asking you each time: save documents to the vault and delivery files, clean up leftover test containers, re-run CI, run the review benchmark with your main sign-in, and put back a tool folder it changed. It also lets Ada run a named repair of a card branch or worktree (restore the branch, reattach the worktree, remove a stale lock, or undo a repair of hers), with a backup, only when DevOps is stuck, offline or itself the problem.',
  bounds:
    'Only for this organization, only on this computer. It never removes your data, reads your secrets or changes your live sites. Every action is written to the DevOps log.',
  switchOff: 'You can switch it off at any time. It stops at once.',
  webSection: 'Maintenance permission on computers',
  webNote: 'Switched on or off only on the computer itself.',
  webLog: 'DevOps log',
  webNotOwner: "Only its owner can see this computer's log",
  webNone: 'No computer serves this organization yet.',
  logKind: 'Maintenance permission',
} as const;

/** The name of a preset as drawn. */
export const presetName = (p: SafetyPreset): string =>
  p === 'balanced' ? SAFETY_CHOICE_WORDS.balanced.name : SAFETY_CHOICE_WORDS.strict.name;

/** Drawn s-03 value: "Balanced · 12 settings". */
export const safetySettingsValue = (p: SafetyPreset): string => `${presetName(p)} · 12 settings`;

/**
 * The twelve settings (terminal screen items 0 to 11). `editable`: may change after setup with the approval passkey of
 * that computer. Docker (3) needs root steps; yt-dlp (6) and the test browser (11) are installs: terminal only.
 */
export const SAFETY_SETTINGS = [
  { id: 'profile', n: '0', label: 'How much DevOps may do without asking', editable: true },
  { id: 'helpers', n: '1', label: 'DevOps helpers that may work outside the safety box', editable: true },
  {
    id: 'devopsRequests',
    n: '2',
    label: 'When the website asks a DevOps helper for something',
    editable: true,
  },
  { id: 'docker', n: '3', label: 'Docker, for apps your agents build and test', editable: false },
  { id: 'deploy', n: '4', label: 'Publishing your apps', editable: true },
  {
    id: 'installScripts',
    n: '5',
    label: 'Install scripts that come with your code projects',
    editable: true,
  },
  { id: 'ytdlp', n: '6', label: 'Video transcripts (yt-dlp)', editable: false },
  {
    id: 'devopsInstall',
    n: '7',
    label: 'DevOps helpers may install the tools projects need',
    editable: true,
  },
  {
    id: 'toolInstall',
    n: '8',
    label: 'DevOps may download the tools projects need (checksum-checked)',
    editable: true,
  },
  { id: 'hygiene', n: '9', label: 'Tidy the code folders every day', editable: true },
  {
    id: 'ceiling',
    n: '10',
    label: 'The most DevOps may get from a click (Docker, internet for test containers)',
    editable: true,
  },
  { id: 'e2eBrowser', n: '11', label: 'Browser for end-to-end tests', editable: false },
] as const;
export type SafetySettingId = (typeof SAFETY_SETTINGS)[number]['id'];
const SETTING_IDS = SAFETY_SETTINGS.map((s) => s.id) as [SafetySettingId, ...SafetySettingId[]];

/** One of the twelve settings as the runner reports it: the value word, and for rows 1 and 5 the items. */
export const SafetySettingRowSchema = z
  .object({
    id: z.enum(SETTING_IDS),
    value: z.string().max(80),
    items: z
      .array(z.object({ key: z.string().max(500), name: z.string().max(200), on: z.boolean() }).strict())
      .max(200)
      .optional(),
  })
  .strict();
export type SafetySettingRow = z.infer<typeof SafetySettingRowSchema>;

/** The safety settings of one computer as its runner last reported them. Display only: nothing decides on it. */
export const SafetyStateSchema = z
  .object({
    preset: z.enum(SAFETY_PRESETS),
    /** The first choice is still open on that computer (setup is waiting for a click there). */
    choiceOpen: z.boolean(),
    settings: z.array(SafetySettingRowSchema).max(12),
    /** A local approval passkey exists, or only the terminal can change the settings. */
    canChange: z.enum(['passkey', 'terminal']),
    /** Raw values of the editable switches, so the web can show the current ones in its controls. */
    switches: z
      .object({
        devopsRequests: z.enum(['ask', 'auto']),
        deploy: z.enum(['ask', 'off']),
        devopsInstall: z.boolean(),
        toolInstall: z.boolean(),
        hygiene: z.enum(['run', 'ask']),
        ceilingDocker: z.boolean(),
        containerEgress: z.boolean(),
      })
      .strict(),
    /**
     * The maintenance permission per organization this runner serves for the server (display only). Sent only to a
     * server that announces `MAINTENANCE_FEATURE`; it can never be changed from the server or the web.
     */
    maintenance: z.record(z.uuid(), z.boolean()).optional(),
  })
  .strict();
export type SafetyState = z.infer<typeof SafetyStateSchema>;

/** A requested change of the safety settings of one computer: a preset, or some of the settings. Never free text. */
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
          ceilingDocker: z.boolean().optional(),
          containerEgress: z.boolean().optional(),
          /** organisation id -> may work outside the safety box (only organisations whose helper this computer offers) */
          helpers: z.record(z.uuid(), z.boolean()).optional(),
          /** repository key (github.com/owner/repo) -> its install scripts may run (only repositories offered) */
          installScripts: z.record(z.string().min(1).max(500), z.boolean()).optional(),
        })
        .strict()
        .refine((s) => Object.keys(s).length > 0, 'nothing to change'),
    })
    .strict(),
]);
export type SafetyChange = z.infer<typeof SafetyChangeSchema>;
export type SafetySettingsSet = Extract<SafetyChange, { kind: 'settings' }>['set'];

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

/** What `GET /api/workstations/:id/safety` answers: the last state the runner sent, and the last request. */
export const SAFETY_REQUEST_STATUSES = ['sent', 'applied', 'refused', 'expired', 'stale', 'failed'] as const;
export const WorkstationSafetyResponseSchema = z.object({
  state: SafetyStateSchema.nullable(),
  request: z
    .object({
      id: z.uuid(),
      change: SafetyChangeSchema,
      status: z.enum(SAFETY_REQUEST_STATUSES),
      reason: z.string().max(300).nullable(),
      createdAt: z.string(),
    })
    .nullable(),
});
export type WorkstationSafetyResponse = z.infer<typeof WorkstationSafetyResponseSchema>;

/**
 * Words of the states of the safety settings on a computer. The design draws the choice, not these states: they are
 * undrawn and follow the fr-09/fr-10 callout pattern, for the owner's wording pass.
 */
export const SAFETY_STATE_WORDS = {
  // undrawn
  empty: (computer: string) => `No safety settings from ${computer} yet.`,
  // undrawn
  waiting: (computer: string) => `Waiting for your approval passkey on ${computer}.`,
  // undrawn
  applied: (computer: string) => `Changed on ${computer}.`,
  // undrawn
  failedTitle: 'Nothing changed.',
  // undrawn
  offline: (computer: string) => `${computer} is offline. Nothing changed.`,
  // undrawn
  // the command is that computer's own setup command (runnerCommandText(localAuthority, 'setup').text)
  terminalOnly: (computer: string, command: string) => `Change it in the terminal on ${computer}: ${command}`,
  // undrawn
  readOnly: (command: string) => `Change it in the terminal: ${command}`,
  // undrawn
  ask: (computer: string) => `Ask for the passkey on ${computer}`,
  // undrawn
  current: 'Now',
  // undrawn: the reason of a refused, expired, stale or failed request when the runner gave none
  reasons: {
    refused: 'The approval passkey was refused or the request was turned down.',
    expired: 'Nobody touched the approval passkey in time.',
    stale: 'The settings changed after this was asked.',
    failed: 'The computer could not write its settings.',
  },
} as const;
