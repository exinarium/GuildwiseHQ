import type { BootstrapErrorCode, BootstrapFacts } from './errors.ts';
import type { BootstrapSpec } from './spec.ts';
import type { BootstrapStepKey } from './steps.ts';

/**
 * The setting-up sentences of a project started from a web-game upload (APP-4 card 2). The person does not write code:
 * every sentence speaks of "your game" and "where it is kept", never of the tools underneath.
 */
export const UPLOAD_SETUP_WORDS = {
  readyCode: 'Your game',
  keptOn: (computer: string) => `Kept on ${computer}`,
  keptInGitHub: 'In your private GitHub',
  nextGame: (title: string) => `Next: plan ${title}`,
} as const;

export function uploadStepTitle(
  step: BootstrapStepKey,
  spec: BootstrapSpec,
  computer: string,
  ba: string,
): string {
  switch (step) {
    case 'project':
      return 'Create the project';
    case 'repository':
      return spec.repository.kind === 'github'
        ? 'Make a private place for your game in your GitHub'
        : `Make a safe place for your game on ${computer}`;
    case 'tools':
      return 'Get the tools ready';
    case 'starter':
      return 'Put your game files in place';
    case 'commit':
      return 'Save the first version of your game';
    case 'testcopy':
      return 'Start a test copy';
    case 'crew':
      return 'Hire the team';
    case 'handover':
      return `Hand over to ${ba}`;
  }
}

export function uploadStepSubtitle(
  step: BootstrapStepKey,
  spec: BootstrapSpec,
  ctx: { computer: string; facts?: BootstrapFacts; crewNames?: string[]; ba?: string },
): string | null {
  switch (step) {
    case 'repository':
      return spec.repository.kind === 'github'
        ? 'Only you and the people you invite can see it'
        : `On ${ctx.computer}`;
    case 'tools':
      return 'Nothing to install';
    case 'starter': {
      const n = ctx.facts?.fileCount ?? spec.upload?.files.length ?? 0;
      return `${n} ${n === 1 ? 'file' : 'files'}`;
    }
    case 'commit':
      return `Saved as ${spec.commitAs?.name ?? 'you'}, made with Guildwise`;
    default:
      return null;
  }
}

export function uploadFailureText(
  code: BootstrapErrorCode,
  spec: BootstrapSpec,
  computer: string,
): { title: string; body: string } | null {
  const where = spec.repository.kind === 'github' ? 'in your GitHub' : `on ${computer}`;
  switch (code) {
    case 'upload_changed':
      return {
        title: 'Your game files changed on the way.',
        body: 'Nothing was saved. Try again. If it happens again, start over from New project and check your game again.',
      };
    case 'upload_gone':
      return { title: 'Your game files are no longer here.', body: 'Add your game again from New project.' };
    case 'create_refused':
      return {
        title: 'The place for your game was not made.',
        body: 'Nothing was changed. Try again, or ask Atlas to look.',
      };
    case 'repo_exists_other':
    case 'repo_not_empty':
    case 'folder_exists':
      return {
        title: `That place ${where} already holds other files.`,
        body: 'Nothing was changed. Pick another name on the plan, or ask Atlas to look.',
      };
    case 'clone_failed':
      return {
        title: `The place for your game could not be opened ${where}.`,
        body: 'Nothing was changed. Try again.',
      };
    case 'no_default_owner':
      return {
        title: 'Guildwise does not know where in GitHub to keep your game.',
        body: 'Pick it under Settings, Code hosting, then try again.',
      };
    case 'no_identity':
      return {
        title: 'There is no name to save your game under.',
        body: 'Set the name in the project settings, then try again.',
      };
    case 'push_refused':
    case 'origin_unreachable':
      return {
        title: 'The first version of your game was not saved.',
        body: `It could not be kept ${where}. Nothing was lost. Try again.`,
      };
    case 'starter_failed':
    case 'starter_timeout':
      return {
        title: 'Your game files were not put in place.',
        body: 'Nothing was saved. Try again, or ask Atlas to look.',
      };
    case 'not_signed_in':
      return {
        title: `Guildwise cannot reach your GitHub from ${computer}.`,
        body: 'Connect GitHub, then try again.',
      };
    default:
      return null;
  }
}
