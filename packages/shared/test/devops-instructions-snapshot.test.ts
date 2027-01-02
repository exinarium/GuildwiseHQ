import { describe, expect, it } from 'vitest';
import {
  type DevopsShift,
  devopsBriefOutcomes,
  getBuiltinRole,
  RUNNER_COMMAND_HELP,
  renderDevopsInstructions,
} from '../src/index.ts';
import { buildBrief, TS, U } from './fixtures.ts';

// The instructions of every DevOps request that is not a read-only scan: the file snapshots pin the text, so a change
// meant for scans only cannot leak into the other requests.

const base: DevopsShift = {
  requestId: U.c,
  threadId: U.c,
  summary: 'start the app',
  requestedBy: { kind: 'agent', id: U.d, name: 'Ada' },
  card: { ref: 'WEB-12', title: 'Add login page' },
  workstationName: 'Desk',
  access: { allowInstall: true, allowDocker: false, allowedPaths: ['/srv/apps'], sudo: false },
  history: [],
};

const brief = {
  ...buildBrief(),
  agent: { id: U.b, name: 'Atlas', seniority: 'senior' as const },
  shift: { ...buildBrief().shift, kind: 'devops' as const, outcomes: devopsBriefOutcomes() },
};

const cases: Array<[string, DevopsShift]> = [
  ['plain', base],
  ['no-card', { ...base, card: undefined }],
  [
    'card-worktree-repair',
    {
      ...base,
      card: {
        ref: 'WEB-12',
        title: 'Add login page',
        cardType: 'feature',
        stage: 'build',
        status: 'queued',
        fields: { context: 'Login needs the dev stack on :3000' },
        project: { key: 'WEB', name: 'Website' },
        repo: 'acme/web',
        branch: 'feature/web-12',
        worktreePath: '/home/u/worktrees/WEB-12',
        comments: [{ authorName: 'Ada', kind: 'comment', body: 'Start the stack first', at: TS }],
      },
      repair: { action: 'remove-stale-lock', params: { lock: 'index' } },
    },
  ],
  [
    'platform-guard-context-ceo',
    {
      ...base,
      platformGuard: true,
      origin: 'ceo',
      contextOrders: [{ title: 'Small steps', body: 'Commit in small steps.' }],
    },
  ],
  ['run', { ...base, card: undefined, run: { envId: 'env-1' } as unknown as DevopsShift['run'] }],
  ['hygiene', { ...base, card: undefined, hygiene: { trigger: 'manual', repos: [] } }],
  [
    'bootstrap',
    {
      ...base,
      card: undefined,
      bootstrap: {
        projectName: 'Website',
        projectKey: 'WEB',
        jobId: U.e,
        step: 'repository',
        stepTitle: 'Create the repository',
        attempt: 2,
        errorCode: 'clone_failed',
        errorTitle: 'acme/web could not be copied to Desk.',
      },
    },
  ],
];

/** A fixed runner command, so the snapshots only change where the instructions name the runner command. */
const short = (s: string): string => `guildwise-runner ${s}`;

describe('DevOps instructions of a request that is not a scan', () => {
  for (const [name, devops] of cases) {
    it(`${name}: unchanged`, async () => {
      await expect(renderDevopsInstructions(brief, devops, { runnerCommand: short })).toMatchFileSnapshot(
        `./__snapshots__/devops-instructions/${name}.md`,
      );
    });
  }
  it('with the built-in DevOps role: unchanged', async () => {
    const role = getBuiltinRole('devops');
    if (!role) throw new Error('no built-in DevOps role');
    await expect(
      renderDevopsInstructions(
        {
          ...brief,
          role: { ...brief.role, instructions: role.instructions, coreRules: role.coreRules ?? [] },
        },
        base,
        { runnerCommand: short },
      ),
    ).toMatchFileSnapshot('./__snapshots__/devops-instructions/builtin-role.md');
  });

  it("names this workstation's runner command for a git login, or the placeholder and the help line", () => {
    const full = (s: string): string =>
      `sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner ${s}`;
    expect(renderDevopsInstructions(brief, base, { runnerCommand: full })).toContain(
      `never ask for or type a token, tell the user to run \`${full('git-connect <provider>')}\` or use the app's Connect helper.`,
    );
    expect(renderDevopsInstructions(brief, base)).toContain(
      `tell the user to run \`<runner command> git-connect <provider> (${RUNNER_COMMAND_HELP})\` or use the app's Connect helper.`,
    );
  });
});
