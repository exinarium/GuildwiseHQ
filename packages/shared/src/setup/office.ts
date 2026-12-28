import { z } from 'zod';

/**
 * Office work only: a Windows PC that cannot run the Linux feature (WSL2) still runs business agents on an AI API key,
 * with no files and no shell. These are the shared words and rules, so the runner, the server and the web never drift.
 */

/** Announced in `hello.capabilities` by a runner that runs in office-work-only mode. */
export const OFFICE_ONLY_CAPABILITY = 'office-only';

/** The error code of every refusal of code work on an office-only workstation (HTTP 409). */
export const OFFICE_ONLY_ERROR = 'office_only_workstation';

/** Why the Linux feature cannot run on this PC (the screen shows it). */
export const OfficeReasonSchema = z.enum(['no_admin', 'virtualization_off', 'linux_feature_failed']);
export type OfficeReason = z.infer<typeof OfficeReasonSchema>;

export const WorkstationModeSchema = z.enum(['full', 'office']);
export type WorkstationMode = z.infer<typeof WorkstationModeSchema>;

/** The screen words, copied from docs/design/v2/GW2-02-SCREENS.md fr-10, fr-09 and fr-12. */
export const OFFICE_TEXT = {
  noAdmin: {
    title: 'This PC is managed by someone else.',
    body: 'Setup needs an administrator once, to turn on one Windows feature. After that, nothing runs as administrator.',
    askIt: 'Ask my IT person',
    askItDetail: 'A ready-made note saying exactly what gets switched on, and why.',
    otherComputer: 'Use another computer or a server',
    otherComputerDetail: 'Your team works there. You still run everything from this PC.',
    retry: 'Try again as administrator',
  },
  virtualization: {
    title: 'A setting inside this PC is switched off.',
    body: 'It is called virtualization and only you can switch it on, in the screen that appears before Windows starts.',
    showMeHow: 'Show me how',
    showMeHowOn: (model: string): string => `Show me how on a ${model}`,
    server: 'Use an always-on server instead',
    serverDetail: 'Skip this PC. Your team works on a server you rent.',
    retry: 'I switched it on, check again',
  },
  office: {
    title: 'Start with office work only',
    detail:
      'Agents that write, research and answer, with no access to files or tools on this PC. Needs an AI key instead of a plan.',
  },
  key: {
    title: 'An API key',
    detail: 'Pay per use, from any provider',
    action: 'Paste key',
  },
  /** Not drawn (the prototype only shows a toast after the office choice): the drawn waiting/failed patterns, plain words. */
  states: {
    checking: 'Checking your key…',
    rejected: (provider: string): string => `${provider} refused this key.`,
    notConnected: 'This PC did not connect.',
    retry: 'Try again',
    connected: (pc: string): string => `${pc} is connected for office work only`,
    meetAgent: 'Meet your office agent',
  },
  badge: 'Office work only',
  setUpLinux: 'Set up the Linux feature',
} as const;

/** The plain reason line under the badge and in the refusal dialog. */
export const OFFICE_REASON_TEXT: Record<OfficeReason, string> = {
  no_admin: 'This PC has no administrator rights to turn on the Linux feature.',
  virtualization_off: 'Virtualization is switched off on this PC, so the Linux feature cannot run.',
  linux_feature_failed: 'The Linux feature did not start on this PC.',
};

/** Where the help explains how to get the Linux feature for each reason. */
export const OFFICE_HELP_HREF: Record<OfficeReason | 'office', string> = {
  no_admin: '/help/install-troubleshooting#administrator-rights',
  virtualization_off: '/help/install-troubleshooting#windows-virtualization',
  linux_feature_failed: '/help/install-troubleshooting#windows-virtualization',
  office: '/help/install-troubleshooting#office-work-only',
};

export type OfficeRefusalKind = 'code_project' | 'repository' | 'code_role';

export interface OfficeRefusal {
  code: typeof OFFICE_ONLY_ERROR;
  title: string;
  body: string;
  fix: string;
  helpHref: string;
}

const REFUSAL_TITLE: Record<OfficeRefusalKind, string> = {
  code_project: 'Code projects need the Linux feature',
  repository: 'Repositories need the Linux feature',
  code_role: 'This role needs the Linux feature',
};

/** The explanation shown instead of failing when code work targets an office-only workstation. */
export function officeRefusal(kind: OfficeRefusalKind, reason?: OfficeReason | null): OfficeRefusal {
  const why = reason ? `${OFFICE_REASON_TEXT[reason]} ` : '';
  return {
    code: OFFICE_ONLY_ERROR,
    title: REFUSAL_TITLE[kind],
    body: `This workstation does office work only: agents there write, research and answer, with no files and no shell. Code work needs the Linux feature. ${why}`.trim(),
    fix:
      reason === 'no_admin'
        ? 'Ask an administrator to run setup once, then rerun setup on this PC. Or use another workstation.'
        : reason
          ? 'Turn virtualization on in the BIOS/UEFI, then rerun setup on this PC. Or use another workstation.'
          : 'Get administrator rights or turn virtualization on, then rerun setup on this PC. Or use another workstation.',
    helpHref: reason ? OFFICE_HELP_HREF[reason] : OFFICE_HELP_HREF.office,
  };
}

/** Can a stage be worked on an office-only workstation (no worktree, no environment, no capabilities)? */
export function isOfficeStage(stage: {
  worktree?: string;
  environment?: string;
  requiredCapabilities?: readonly string[];
}): boolean {
  return (
    stage.worktree === 'none' &&
    (stage.environment ?? 'none') === 'none' &&
    (stage.requiredCapabilities?.length ?? 0) === 0
  );
}
