import { DEVOPS_FALLBACK, sentenceStart } from '../crews/devops-name.ts';
import { STARTERS } from '../stacks/catalogue.ts';
import { commandText } from '../stacks/command.ts';
import { stepsNotApplicable } from './derive.ts';
import type { BootstrapErrorCode, BootstrapFacts } from './errors.ts';
import type { BootstrapSpec } from './spec.ts';
import type { BootstrapStepKey } from './steps.ts';

/**
 * Every sentence of the bootstrap job (GW2-01-SPEC section 4; the undrawn ones are marked for the owner to confirm).
 * Nothing else builds a bootstrap sentence: the runner sends codes and facts, never text.
 */
const COUNT_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];

export const BOOTSTRAP_WORDS = {
  pageTitle: (name: string) => `Setting up ${name}`,
  lead: 'Each line is something you used to do by hand. Leave this page if you like; Home shows the progress.',
  tryAgain: 'Try again',
  skipTools: 'Skip, install it later',
  skipTestCopy: 'Skip, start it later',
  /** The button on a failed step; `name` is the DevOps engineer's own name or "the DevOps engineer". */
  askDevops: (name: string) => `Ask ${name} to look`,
  /** The step's DevOps request is open. */
  devopsLooking: (name: string) => `${sentenceStart(name)} is looking. You will get a Desk note.`,
  /** The step's DevOps request is done. */
  devopsFinished: (name: string) => `${sentenceStart(name)} has finished looking. Try again.`,
  /** The step's DevOps request failed or was cancelled. */
  devopsStopped: (name: string) => `${sentenceStart(name)} could not finish. Try again, or ask again.`,
  saveAndClose: 'Save and close',
  /** The state of a line, read out to screen readers (B2r: "waiting, running, done or failed"). */
  stepState: {
    waiting: 'Waiting',
    running: 'Running',
    done: 'Done',
    failed: 'Failed',
    skipped: 'Skipped',
  },
  notNeeded: 'Not needed for this project.',
  skipped: (step: BootstrapStepKey) =>
    step === 'tools'
      ? 'Skipped. Agents ask for it on the Desk when they need it.'
      : 'Skipped. You can start a test copy from the project later.',
  offline: (computer: string) =>
    `Waiting for ${computer} to come back online. The step carries on by itself.`,
  waitingOnDesk: (n: number) => `Waiting for your answer on the Desk (${n})`,
  openDesk: 'Open Desk',
  waitingForYes: (tool: string, version: string, computer: string) =>
    `Waiting for your yes: install ${tool}${version ? ` ${version}` : ''} on ${computer}`,
  answerOnDesk: 'Answer on the Desk',
  waitingForCopyYes: (computer: string) =>
    `Waiting for your yes on the Desk: prepare the test copy on ${computer}`,
  checkingTools: (computer: string) =>
    `Checking the tools on ${computer} first. The test copy starts when they are ready.`,
  failedStepOutput: 'Last output',
  whatIsMissing: 'What is missing:',
  homeTitle: (name: string) => `Setting up ${name}`,
  homeProgress: (done: number) => `${done} of 8 steps done`,
  homeNeedsYou: (title: string) => `${title} needs you`,
  homeContinue: 'Continue',
  runningTitle: (name: string) => `${name} is running`,
  openProject: 'Open the project',
  emptyStarter: 'Nothing to create: the repository starts empty.',
  /** A project whose setup job is not done (the project pages, the projects list and the new-project offer). */
  settingUp: 'Setting up',
  setupNeedsYou: 'Setup needs you',
  continueSetup: 'Continue the setup',
  continueSetupTitle: (name: string) => `${name} is still being set up`,
  /** Questions answered on the setup page itself. */
  questionTool: (label: string, version: string, computer: string) =>
    `Install ${label}${version ? ` ${version}` : ''} on ${computer}?`,
  whyTool: (starter: string, label: string) =>
    `The ${starter} starter needs ${label} to make and run your app.`,
  whyToolSetup: (label: string) => `The setup needs ${label} to make and run your app.`,
  questionEnvironment: (project: string, computer: string) => `Prepare ${project} on ${computer}?`,
  whyEnvironment: 'Installs what the project needs (its dependencies) so the test copy can start.',
  laterEnvironment:
    'Asked on this page when the test copy starts (step 6), right after the first version is saved.',
  onComputer: (computer: string) => `On ${computer}`,
  onComputerOnly: (computer: string) =>
    `Only ${computer} can answer this. On ${computer}, open the Guildwise app, choose Approvals and press Approve. Or run this there:`,
  setupPendingOnComputer: (computer: string) =>
    `Finish the first questions in the Guildwise app on ${computer}. This step goes on by itself afterwards.`,
  progressInstalling: (label: string, computer: string) => `Installing ${label} on ${computer}...`,
  progressWaitingComputer: (computer: string) => `Waiting for ${computer} to answer...`,
  refusedToolOptional: (label: string) =>
    `Without ${label} the test copy will not start. Agents ask for it again on the Desk when they need it.`,
  refusedToolRequired: (label: string, starter: string) =>
    `Without ${label} the ${starter} starter cannot be made, so the setup stops here. Press Ask again to answer it here later.`,
  refusedEnvironment: (computer: string) =>
    `Without a prepared environment there is no test copy, and this project's cards wait on ${computer}. You can prepare it later under the project's Development environment.`,
  upFrontTitle: 'Before we start',
  upFrontLead: (n: number, computer: string) =>
    `This setup needs ${n === 1 ? 'one thing' : `${n} things`} on ${computer}. Approve them now and it runs to the end by itself.`,
  approveAll: (n: number) => `Approve all (${n})`,
  approve: 'Approve',
  approveWithPasskey: 'Approve with passkey',
  notNow: 'Not now',
  back: 'Back',
  askAgain: 'Ask again',
  backToSetup: 'Back to the setup',
  questionAnnounce: (title: string) => `Question: ${title}`,
  passkeyMore: (n: number) => `${n} more need your passkey.`,
  withoutTool: (label: string) => `Without ${label}`,
  missingTestCopy: 'the test copy',
  readyWithout: (list: readonly string[]) => `Ready without: ${list.join(', ')}.`,
  cannotAnswer: (computer: string) => `Only the person whose computer it is can answer this, on ${computer}.`,
  lineApproved: 'Approved',
  lineRefused: 'Not now',
  lineNotNeeded: 'Not needed',
  lineAsking: 'Asked in a moment',
} as const;

export function stepTitle(
  step: BootstrapStepKey,
  spec: BootstrapSpec,
  computer: string,
  ba = 'the analyst',
): string {
  switch (step) {
    case 'project':
      return 'Create the project';
    case 'repository':
      return spec.repository.kind === 'local'
        ? `Create the code folder on ${computer}`
        : spec.repository.kind === 'existing'
          ? `Copy the code to ${computer}`
          : 'Create the repository on GitHub';
    case 'tools':
      return 'Install the tools';
    case 'starter':
      return 'Create the starter app';
    case 'commit':
      return 'Save the first version';
    case 'testcopy':
      return 'Start a test copy';
    case 'crew':
      return 'Hire the team';
    case 'handover':
      return `Hand over to ${ba}`;
  }
}

export function stepSubtitle(
  step: BootstrapStepKey,
  spec: BootstrapSpec,
  ctx: { computer: string; facts?: BootstrapFacts; crewNames?: string[]; ba?: string; slug?: string },
): string {
  const r = spec.repository;
  switch (step) {
    case 'project':
      return `${spec.projectName}, key ${spec.projectKey}`;
    case 'repository':
      if (r.kind === 'local') return ctx.facts?.localFolder ?? `~/guildwise/${ctx.slug ?? r.name}`;
      if (r.kind === 'github')
        return `${ctx.facts?.repoFullName ?? (r.owner ? `${r.owner}/${r.name}` : r.name)}, private`;
      if (r.kind === 'existing') return r.name;
      return '';
    case 'tools':
      return spec.tools.map((t) => t.label).join(' · ');
    case 'starter': {
      const st = STARTERS.find((s) => s.id === spec.starter.id);
      if (!st || st.id === 'empty') return BOOTSTRAP_WORDS.emptyStarter;
      return commandText(st.create.steps, { name: ctx.slug ?? 'app' });
    }
    case 'commit':
      return `First commit by ${spec.commitAs?.name ?? 'you'}, built with Guildwise`;
    case 'testcopy':
      return `Runs on ${ctx.computer}, only you can open it`;
    case 'crew':
      return (ctx.crewNames ?? []).join(', ');
    case 'handover': {
      const n = COUNT_WORDS[spec.firstCards.length] ?? String(spec.firstCards.length);
      return `${ctx.ba ?? 'The analyst'} writes the first ${n} ${spec.firstCards.length === 1 ? 'card' : 'cards'}`;
    }
  }
}

const TOOL_PLAIN: Record<string, string> = { 'playwright-browser': 'browser for tests' };
const plain = (spec: BootstrapSpec, id?: string) =>
  id ? (TOOL_PLAIN[id] ?? spec.tools.find((t) => t.id === id)?.label ?? id) : 'tool';

/** The starter's name as the setup page shows it ("Next.js"). */
export const starterName = (spec: BootstrapSpec): string =>
  STARTERS.find((s) => s.id === spec.starter.id)?.name ?? spec.builtWith.name;

/**
 * The starter a Not now to one of the plan's tools stops (its tools are needed to make it), or undefined when the setup
 * goes on without the tool.
 */
export const toolsNeededBy = (spec: BootstrapSpec): string | undefined =>
  stepsNotApplicable(spec).includes('starter') ? undefined : starterName(spec);

/** What a Not now to a tool means: the setup stops when the starter needs it, else only the test copy is left out. */
export const refusedToolText = (label: string, neededBy?: string): string =>
  neededBy
    ? BOOTSTRAP_WORDS.refusedToolRequired(label, neededBy)
    : BOOTSTRAP_WORDS.refusedToolOptional(label);

/** A tool's display name as the plan shows it ("Node.js", never "node"). */
export const toolName = (spec: BootstrapSpec, id?: string): string =>
  id ? (spec.tools.find((t) => t.id === id)?.label ?? TOOL_PLAIN[id] ?? id) : 'tool';

/** The drawn failed callout (np-07 pattern): a bold title and a body. */
export function failureText(
  code: BootstrapErrorCode,
  facts: BootstrapFacts,
  spec: BootstrapSpec,
  computer: string,
  devops: string = DEVOPS_FALLBACK,
): { title: string; body: string } {
  const repo =
    facts.repoFullName ??
    (spec.repository.kind === 'github'
      ? spec.repository.owner
        ? `${spec.repository.owner}/${spec.repository.name}`
        : spec.repository.name
      : spec.repository.kind === 'none'
        ? ''
        : spec.repository.name);
  const tool = plain(spec, facts.toolId);
  switch (code) {
    case 'download_failed': {
      const left =
        facts.toolsTotal !== undefined &&
        facts.toolsDone !== undefined &&
        facts.toolsDone < facts.toolsTotal - 1
          ? `; ${facts.toolsDone} of ${facts.toolsTotal} tools are installed.`
          : '; the other tools are installed.';
      return {
        title: `The ${tool} did not download.`,
        body:
          facts.percent !== undefined
            ? `The connection dropped at ${Math.round(facts.percent)}%. Nothing is broken${left}`
            : `The download stopped. Nothing is broken${left}`,
      };
    }
    case 'checksum_failed':
      return {
        title: `The ${tool} download did not match its checksum.`,
        body: `Nothing was installed. Try again; if it happens again, ask ${devops} to look.`,
      };
    case 'tool_unsupported':
      return {
        title: `The ${tool} cannot be installed on ${computer}.`,
        body: `Skip it for now, or ask ${devops} to look.`,
      };
    case 'tool_not_allowed':
      return {
        title: `The ${tool} is not on your trusted list.`,
        body: 'Change the trusted list under Settings, then try again.',
      };
    case 'tools_declined': {
      const neededBy = toolsNeededBy(spec);
      return {
        title: `The ${tool} was declined.`,
        body: neededBy
          ? refusedToolText(facts.toolId ? tool : 'it', neededBy)
          : 'Skip it for now, or try again and say yes on the Desk.',
      };
    }
    case 'tool_install_failed':
      return {
        title: `The ${tool} was not installed.`,
        body: `Nothing is broken. Try again, or ask ${devops} to look.`,
      };
    case 'not_signed_in':
      return {
        title: `Guildwise is not signed in to GitHub on ${computer}.`,
        body: 'Connect your code, then try again.',
      };
    case 'no_default_owner':
      return {
        title: 'Guildwise does not know where to create new repositories.',
        body: 'Pick it under Settings, Code hosting, then try again.',
      };
    case 'outside_limit':
      return {
        title: `${repo} is outside where the team may work.`,
        body: 'Change it under Settings, Code hosting, then try again.',
      };
    case 'repo_exists_other':
      return {
        title: `${repo} already exists and has code in it.`,
        body: `Nothing was changed. Pick another name on the plan, or ask ${devops} to look.`,
      };
    case 'folder_exists':
      return {
        title: `The folder for ${repo || spec.projectName} already exists on ${computer}.`,
        body: `Nothing was changed. Pick another name on the plan, or ask ${devops} to look.`,
      };
    case 'create_refused':
      return {
        title: `${repo || 'The repository'} was not created.`,
        body: `Nothing was changed. Try again, or ask ${devops} to look.`,
      };
    case 'clone_failed':
      return {
        title: `${repo} could not be copied to ${computer}.`,
        body: `Nothing was changed. Try again, or ask ${devops} to look.`,
      };
    case 'created_not_copied':
      return {
        title: `${repo || 'The repository'} was created on GitHub but could not be copied to ${computer}.`,
        body: 'Try again.',
      };
    case 'created_not_added':
      return {
        title: `${repo || 'The repository'} exists, but Guildwise could not add it to the project.`,
        body: `Try again: it is safe and does not make a second repository. If it happens again, ask ${devops} to look.`,
      };
    case 'starter_failed':
    case 'starter_timeout': {
      const st = STARTERS.find((s) => s.id === spec.starter.id);
      const cmd = st ? commandText(st.create.steps, { name: 'app' }) : 'The command';
      return {
        title: 'The starter app was not created.',
        body: `${cmd} stopped with an error${facts.exitCode !== undefined ? ` (code ${facts.exitCode})` : ''}. Nothing was saved. Ask ${devops} to look, or try again.`,
      };
    }
    case 'no_identity':
      return {
        title: 'There is no name to commit as.',
        body: 'Set Commit as in the project settings, then try again.',
      };
    case 'push_refused':
      return {
        title: `The first version was not saved to ${repo}.`,
        body: `The host refused it. Nothing was changed. Ask ${devops} to look.`,
      };
    case 'origin_unreachable':
      return {
        title: `The first version was not saved to ${repo}.`,
        body: `${computer} could not reach it. Try again.`,
      };
    case 'repo_not_empty':
      return {
        title: `The first version was not saved to ${repo}.`,
        body: 'The repository already has code in it. Nothing was changed.',
      };
    case 'start_failed':
      return {
        title: 'The test copy did not start.',
        body: `${sentenceStart(devops)} can look at why; the team can work without it.`,
      };
    case 'env_tool_declined':
      return {
        title: facts.toolId
          ? `You said no to installing ${toolName(spec, facts.toolId)}${facts.toolVersion ? ` ${facts.toolVersion}` : ''} on ${computer}.`
          : `You said no to preparing the test copy on ${computer}.`,
        body: 'The test copy needs it. Try again to be asked again, or skip and start the test copy later.',
      };
    case 'env_approval_expired':
      return {
        title: `Nobody answered the approval for the test copy on ${computer} within 24 hours.`,
        body: 'Press Try again to be asked again, or skip and start the test copy later.',
      };
    case 'env_needs_access':
      return {
        title: `The test copy cannot start: ${computer} needs access it cannot ask for on the Desk.`,
        body: 'The access is set up on the computer itself. What is missing is listed below. Fix it there, then try again, or skip and start the test copy later.',
      };
    case 'env_not_ready':
      return {
        title: `The tools on ${computer} are not ready.`,
        body: 'The environment check did not pass. See Computers, Development environment, then try again.',
      };
    case 'hire_refused':
      return {
        title: 'The team was not hired.',
        body: `${facts.slot !== undefined ? `Slot ${facts.slot + 1}` : 'A member'} could not be hired${facts.httpCode ? ` (${facts.httpCode})` : ''}. Nothing was hired.`,
      };
    case 'runner_offline':
      return { title: `${computer} is offline.`, body: 'Bring it back online, then try again.' };
    case 'runner_too_old':
      return {
        title: `The Guildwise app on ${computer} is too old.`,
        body: `Update the Guildwise app on ${computer}, then try again.`,
      };
    case 'runner_lost':
      return { title: `${computer} stopped answering.`, body: 'Nothing was changed. Try again.' };
    case 'key_taken':
      return {
        title: `The key ${spec.projectKey} is already used.`,
        body: 'Go back to the plan and pick another key.',
      };
    case 'no_ba':
      return { title: 'The analyst is not on the team.', body: 'Hire one, then try again.' };
    case 'no_workstation':
      return { title: 'There is no computer for the team.', body: 'Connect a computer, then try again.' };
    default:
      return {
        title: 'Something went wrong.',
        body: `Nothing was lost. Try again, or ask ${devops} to look.`,
      };
  }
}

/** The summary of the DevOps request for a failed step (the DevOps engineer's Desk note). */
export const askDevopsSummary = (project: string, step: BootstrapStepKey, code: BootstrapErrorCode): string =>
  `Setting up ${project}: the step "${step}" failed (${code}). Please look at why and repair this computer if you can; start nothing else.`;
