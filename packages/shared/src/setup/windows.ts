import { z } from 'zod';

/**
 * Windows setup from the desktop app (2.0 A5: one prompt, one restart, resume). The words of fr-04 and fr-05 and the
 * guide modal, verbatim from GW2-02-SCREENS and GW2-prototype; fr-09 and fr-10 come from OFFICE_TEXT. Strings that are not
 * drawn are marked undrawn.
 */
export const WIN_SETUP_TEXT = {
  /** fr-04: under the system prompt */
  askedOnce: 'Asked once. Used to turn on one Windows feature and nothing else.',
  /** fr-04: line 1 once the PC is checked */
  computerOk: (build: string, memoryGb: number, freeGb: number): string =>
    `${build}, ${memoryGb} GB memory, ${freeGb} GB free`,
  restart: {
    title: 'Windows needs one restart to finish this.',
    body: 'Save your work first. Setup carries on by itself when you sign back in.',
    now: 'Restart now',
    later: 'Later',
    laterToast: 'Setup waits. The tray icon reminds you.',
  },
  virtualization: {
    /** fr-09: the body sentence when the model is known */
    foundModel: (model: string): string => `We found your model: ${model}.`,
    showMeHowDetail:
      '4 steps with pictures, about 3 minutes. Sent to your phone too, because this PC will be restarting.',
    /** undrawn: the same line when nothing could be sent to the phone */
    showMeHowDetailNotSent: '4 steps with pictures, about 3 minutes.',
  },
  guide: {
    title: (model: string): string => `Switch on virtualization: ${model}`,
    /** undrawn: no model recognised */
    titleGeneric: 'Switch on virtualization',
    sentToPhone: 'We sent these steps to your phone, so you can read them while the PC restarts.',
    done: 'Done',
  },
  /** undrawn: a resume after the restart where WSL2 still cannot run */
  featureNotFinished: 'Windows did not finish turning on the Linux feature.',
  /** undrawn: a runner put in the user's own Ubuntu by the terminal installer before 2.0 */
  olderRunner: (distro: string): string =>
    `An older Guildwise app is already set up in ${distro}. Use the terminal setup to move it.`,
  /** undrawn: the note "Ask my IT person" copies */
  itNote:
    'Please run the Guildwise setup on this PC once as an administrator. It turns on one Windows feature, the Windows Subsystem for Linux (WSL2) with the Virtual Machine Platform, so your team can work in its own private space in Linux, cut off from Windows. After that, nothing runs as administrator.',
  tryAgain: 'Try again',
} as const;

/** What the hidden `windows.ps1 --app-phase=preflight` reads about this PC (one GWAPP facts line). */
export const WinFactsSchema = z.object({
  type: z.literal('facts'),
  build: z.number().int(),
  caption: z.string(),
  memoryGb: z.number(),
  freeGb: z.number(),
  maker: z.string(),
  model: z.string(),
  modelName: z.string(),
  cpuVendor: z.string(),
  arch: z.string(),
  canElevate: z.boolean(),
  elevated: z.boolean(),
  virtualization: z.enum(['pass', 'off', 'maybe-off', 'unknown']),
  virtualizationDetail: z.string(),
  features: z.record(z.string(), z.string()),
  wslPackage: z.string(),
  rebootPending: z.boolean(),
  distros: z.array(z.string()),
  dedicated: z.boolean(),
  olderRunner: z.string(),
  officeAvailable: z.boolean(),
  bootTime: z.string(),
});
export type WinFacts = z.infer<typeof WinFactsSchema>;

/** One `GWAPP {json}` line of a windows.ps1 app phase. */
export const WinAppEventSchema = z.discriminatedUnion('type', [
  WinFactsSchema,
  z.object({
    type: z.literal('step'),
    step: z.string(),
    status: z.enum(['start', 'ok', 'warn']),
    detail: z.string().optional(),
  }),
  z.object({ type: z.literal('failed'), step: z.string(), detail: z.string(), help: z.string().optional() }),
  z.object({ type: z.literal('done'), detail: z.string().optional() }),
]);
export type WinAppEvent = z.infer<typeof WinAppEventSchema>;

const PREFIX = 'GWAPP ';

/** The app event on one line of a phase's stdout, or null for any other line (console text, a broken line). */
export function parseWinAppLine(line: string): WinAppEvent | null {
  const t = line.replace(/^﻿/, '').trimEnd();
  if (!t.startsWith(PREFIX)) return null;
  try {
    const r = WinAppEventSchema.safeParse(JSON.parse(t.slice(PREFIX.length)));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}
