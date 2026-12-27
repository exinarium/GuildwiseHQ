import {
  INVOLVEMENT_LABEL,
  INVOLVEMENT_WORDS,
  type InstallerOs,
  type SetupHubStep,
  type SetupHubStepId,
} from '@aom/shared';

/** The words of the setup hub (boards fr-02, fr-19, p-13). */
export const HUB_COPY = {
  heading: 'Four steps to a working team',
  lead: 'About seven minutes. You can stop anywhere and carry on later.',
  noTerminal: 'Nothing here needs a terminal.',
  doneHeading: 'You are set up.',
  doneLead: 'Your team is working. Add your phone and watch so decisions reach you anywhere.',
  goHome: 'Go to Home',
  start: 'Start',
  done: 'Done',
  waiting: 'Waiting',
  failed: 'Failed',
  continue: 'Continue',
  fix: 'Fix',
  notActionable: 'An Owner or Admin does this step.',
  optional: 'Optional',
  installedTitle: 'What gets installed, and what stays with you',
  installed: [
    {
      term: 'On your computer',
      text: 'The Guildwise app, a private space the agents work in, and only the tools your projects need.',
    },
    {
      term: 'Stays on your computer',
      text: 'Your code, your AI sign-in, your GitHub access, your passwords and keys.',
    },
    {
      term: 'With Guildwise',
      text: 'These screens, your board and cards, and messages to your phone. No AI runs on our side.',
    },
  ],
} as const;

export const HUB_STEPS: Record<SetupHubStepId, { title: string; subtitle: string; eta: string }> = {
  computer: {
    title: 'Connect this computer',
    subtitle: 'Install one app. It checks and fixes everything it needs.',
    eta: '2 min',
  },
  ai: {
    title: 'Sign in to your AI',
    subtitle: 'Use the Claude, ChatGPT or Gemini plan you already pay for.',
    eta: '1 min',
  },
  code: {
    title: 'Connect your code',
    subtitle: 'Sign in to GitHub once. No keys to make, no settings to find.',
    eta: '1 min',
  },
  project: {
    title: 'Start your first project',
    subtitle: 'Say what you want. Ada picks the stack, the team and the tools.',
    eta: '3 min',
  },
  involvement: {
    title: INVOLVEMENT_WORDS.question,
    subtitle: INVOLVEMENT_WORDS.subline,
    eta: '1 min',
  },
  devices: {
    title: 'Add your phone and watch',
    subtitle: 'Optional. Approve from your wrist while the team keeps going.',
    eta: '1 min',
  },
};

/**
 * The lead under the heading. "Nothing here needs a terminal" holds only when the desktop app is offered for the
 * visitor's system; without it the computer step gives a Terminal command.
 */
export function hubLead(desktopSystems: readonly InstallerOs[] | undefined, os: InstallerOs): string {
  return desktopSystems?.includes(os) ? `${HUB_COPY.lead} ${HUB_COPY.noTerminal}` : HUB_COPY.lead;
}

/** The line of a finished step, from its real values; parts without a value are left out. */
export function doneLine(step: SetupHubStep): string {
  const v = step.values;
  switch (step.id) {
    case 'computer': {
      const name = v.computerName || 'Your computer';
      if (v.computerOnline === false) return `${name} is offline.`;
      return v.checksPassed !== undefined && v.checksPassed > 0
        ? `${name} is connected and passed ${v.checksPassed} ${v.checksPassed === 1 ? 'check' : 'checks'}.`
        : `${name} is connected.`;
    }
    case 'ai': {
      const provider = v.provider || 'Your AI';
      if (v.account) return `${provider}, signed in as ${v.account}.`;
      if (v.computerName) return `${provider}, signed in on ${v.computerName}.`;
      return `${provider}, signed in.`;
    }
    case 'code': {
      const provider = v.provider || 'Your code';
      const who = v.account ?? v.repository ?? (v.computerName ? `on ${v.computerName}` : null);
      return who ? `${provider}, ${who}.` : `${provider}, connected.`;
    }
    case 'project': {
      const name = v.projectName || 'Your project';
      const n = v.agentsHired ?? 0;
      return n > 0
        ? `${name} is running. ${n} ${n === 1 ? 'agent' : 'agents'} hired.`
        : `${name} is running.`;
    }
    case 'involvement':
      return v.involvementLevel ? INVOLVEMENT_LABEL[v.involvementLevel] : 'Check-ins';
    case 'devices': {
      const list = v.devices ?? [];
      if (list.length === 0) return 'Your phone gets approvals.';
      if (list.length === 1) return `${list[0]} gets approvals.`;
      return `${list[0]} and ${list.length - 1} more get approvals.`;
    }
  }
}

/** The line of a step that waits on something under way. */
export function waitingLine(step: SetupHubStep): string {
  if (step.reason === 'installer_running')
    return `Setting up ${step.values.computerName || 'this computer'}. This page follows along; you can close it.`;
  return 'Under way. This page follows along; you can close it.';
}

/** The line of a step that failed: what went wrong and what to do next. */
export function failedLine(step: SetupHubStep): string {
  const v = step.values;
  switch (step.reason) {
    case 'installer_failed':
      return `Setup of ${v.computerName || 'this computer'} stopped${v.detail ? `: ${v.detail}` : '.'} Open it to try again.`;
    case 'signin_expired':
      return `${v.provider || 'Your AI'}’s sign-in on ${v.computerName || 'your computer'} has expired. Sign in again.`;
    case 'git_refused':
    case 'git_unreachable':
      return `${v.provider || 'Your code host'}: ${v.detail || (step.reason === 'git_refused' ? 'the sign-in was refused.' : 'the host could not be reached.')}`;
    default:
      return 'This step stopped. Open it to try again.';
  }
}
