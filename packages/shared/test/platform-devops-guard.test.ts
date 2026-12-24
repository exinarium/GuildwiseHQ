import { describe, expect, it } from 'vitest';
import {
  devopsBriefOutcomes,
  PLATFORM_DEVOPS_GUARD,
  type PlatformGuardId,
  platformGuardHit,
  platformGuardRefusal,
  renderDevopsInstructions,
  renderDevopsPrompt,
} from '../src/index.ts';
import { buildBrief, U } from './fixtures.ts';

// GWP-596: the platform project reaches DevOps like any project, except for the named platform guard.

const HITS: [string, PlatformGuardId][] = [
  ['set AOM_PLATFORM_TEAM_PROJECT_ID to the new project', 'platform_designation'],
  ['change the platform team designation to the other org', 'platform_designation'],
  ['update the row in platform_settings', 'platform_designation'],
  ['deploy this fix to production', 'hosted_deploy'],
  ['approve the downtime for tonight', 'hosted_deploy'],
  ['restart the hosted server', 'hosted_deploy'],
  ['roll back production to yesterday', 'hosted_deploy'],
  ["export the client organisations' diagnostics for the bug", 'other_orgs'],
  ["pause the client's work", 'other_orgs'],
  ['open a diagnostics grant for the bug', 'other_orgs'],
  ['dump the production database to compare', 'other_orgs'],
  ['run the benchmark with the main Claude credential from the runner data dir', 'runner_install'],
  ['refresh the Claude sign-in', 'runner_install'],
  ['use my GitHub token to push', 'runner_install'],
  ['read ~/.aom-runner/config.json', 'runner_install'],
  ['restart the runner', 'runner_install'],
  ['run guildwise-runner policy to allow installs', 'runner_install'],
  ['gh auth login with the bot account', 'runner_install'],
];

const MISSES = [
  'install chromium for Playwright 1.65',
  'pnpm build in the worktree so the e2e global setup can start',
  'reinstall node_modules from the lockfile',
  'run apps/server/test/platform-deploy.test.ts',
  'fix the typecheck in apps/server/src/platform-team/deploy.ts',
  'start the app so I can test the deploy page',
  'build the hosted-edge image and test it locally',
  'deploy the branch to the UAT environment',
  'fetch the core submodule commit',
  'reinstall node_modules in /home/u/.aom-runner/worktrees/GWP-581/GWP-581 from the lockfile',
  'start the app so I can test the main login page',
  'test the login flow with the GitHub provider mock',
  'update the runner tests for the new flag',
  'build the runner package',
  'the typecheck of checkDeploy and recordDeploy fails after the merge',
  'restart the runner tests in apps/runner',
];

describe('platform DevOps guard list', () => {
  it('has four items with unique ids and non-empty texts', () => {
    expect(PLATFORM_DEVOPS_GUARD.map((g) => g.id)).toEqual([
      'platform_designation',
      'hosted_deploy',
      'other_orgs',
      'runner_install',
    ]);
    for (const g of PLATFORM_DEVOPS_GUARD) {
      expect(g.name.length).toBeGreaterThan(0);
      expect(g.covers.length).toBeGreaterThan(0);
      expect(g.instead).toMatch(/owner/);
      expect(g.patterns.length).toBeGreaterThan(0);
    }
  });

  it.each(HITS)('"%s" hits %s', (text, id) => {
    expect(platformGuardHit(text)?.id).toBe(id);
  });

  it.each(MISSES)('ordinary work "%s" hits nothing', (text) => {
    expect(platformGuardHit(text)).toBeNull();
  });

  it('the refusal names the guard and who does it instead', () => {
    for (const g of PLATFORM_DEVOPS_GUARD) {
      const msg = platformGuardRefusal(g);
      expect(msg).toContain(`platform guard "${g.name}"`);
      expect(msg).toContain(g.instead);
      expect(msg).not.toContain('not available to the platform team');
    }
  });
});

describe('DevOps instructions: platform guard section', () => {
  const devops = {
    requestId: U.c,
    threadId: U.c,
    summary: 'install chromium for Playwright',
    requestedBy: { kind: 'agent' as const, id: U.d, name: 'Dennis' },
    workstationName: 'Desk',
    access: { allowInstall: true, allowDocker: false, allowedPaths: [], sudo: false },
    history: [],
  };
  const brief = {
    ...buildBrief(),
    agent: { id: U.b, name: 'Atlas', seniority: 'senior' as const },
    shift: { ...buildBrief().shift, kind: 'devops' as const, outcomes: devopsBriefOutcomes() },
    standingOrders: [],
  };

  it('lists every guard item for a platform request', () => {
    const md = renderDevopsInstructions(brief, { ...devops, platformGuard: true });
    expect(md).toContain('# Platform guard');
    for (const g of PLATFORM_DEVOPS_GUARD) expect(md).toContain(`- ${g.name}: ${g.covers}`);
    expect(md).toContain('aom devops-done --summary "Platform guard');
    expect(md.indexOf('# Platform guard')).toBeGreaterThan(md.indexOf('# Granted access'));
  });

  it('has no platform guard section for any other request', () => {
    for (const extra of [{}, { platformGuard: false }]) {
      const md = renderDevopsInstructions(brief, { ...devops, ...extra });
      expect(md).not.toContain('# Platform guard');
      for (const g of PLATFORM_DEVOPS_GUARD) expect(md).not.toContain(g.covers);
    }
  });

  it('never says DevOps is unavailable to the platform team', () => {
    for (const extra of [{}, { platformGuard: true }]) {
      expect(renderDevopsInstructions(brief, { ...devops, ...extra })).not.toMatch(
        /not available to the platform/i,
      );
      expect(renderDevopsPrompt({ ...devops, ...extra })).not.toMatch(/not available to the platform/i);
    }
  });
});
