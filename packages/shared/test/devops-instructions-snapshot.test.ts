import { describe, expect, it } from 'vitest';
import {
  type DevopsShift,
  devopsBriefOutcomes,
  getBuiltinRole,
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
];

describe('DevOps instructions of a request that is not a scan', () => {
  for (const [name, devops] of cases) {
    it(`${name}: unchanged`, async () => {
      await expect(renderDevopsInstructions(brief, devops)).toMatchFileSnapshot(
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
      ),
    ).toMatchFileSnapshot('./__snapshots__/devops-instructions/builtin-role.md');
  });
});
