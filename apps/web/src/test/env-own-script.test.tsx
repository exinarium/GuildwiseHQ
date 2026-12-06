import { DeliverySetupSchema } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { type Answers, answersFromEnv, buildEnv, emptyAnswers } from '../components/environments/answers.ts';
import { OwnScriptPreviewBlock } from '../components/environments/EnvReview.tsx';
import { cardInfo, howItStarts } from '../components/environments/model.ts';
import { badArg, unpickableReason } from '../components/environments/OwnScriptPicker.tsx';

const SHA = 'a'.repeat(64);

const base = (): Answers => ({
  ...emptyAnswers('test', 'Test site'),
  name: 'test-site',
  targetName: 'uat',
  hosting: 'this_computer',
  stackPath: '/home/u/cloud/docker-compose.yml',
  appService: 'app',
  imageName: 'cloud-app',
  dbService: 'postgres',
  healthUrl: 'http://localhost:4700/ready',
  appUrl: 'http://localhost:4700',
});

const own = (): Answers => ({
  ...base(),
  updateBy: 'own',
  ownScript: {
    path: 'deploy/gwp/deploy-uat.sh',
    sha256: SHA,
    args: '--env  uat',
    services: ['video-worker'],
  },
  appBuild: { target: 'runtime', args: [] },
  migrateCmd: 'npm run migrate',
});

describe('answers: the own deploy script', () => {
  it('replaces the steps by the script (the backup stays), drops build settings and reads back the same', () => {
    const env = buildEnv(own());
    expect(env.ownScript).toEqual({
      path: 'deploy/gwp/deploy-uat.sh',
      sha256: SHA,
      args: ['--env', 'uat'],
      services: ['video-worker'],
    });
    expect(env.steps.map((s) => s.kind)).toEqual(['db_backup']);
    expect('build' in env.app).toBe(false);
    expect(DeliverySetupSchema.safeParse({ environments: [env] }).success).toBe(true);
    const again = answersFromEnv(env, { production: false });
    expect(again.updateBy).toBe('own');
    expect(buildEnv(again)).toEqual(env);
    expect(howItStarts(env, false)).toBe('Updates with your own script deploy/gwp/deploy-uat.sh.');
  });

  it('switching back to Guildwise steps drops the script and restores the generated steps', () => {
    const back = buildEnv({ ...own(), updateBy: 'generated' });
    expect(back.ownScript).toBeUndefined();
    expect(back.steps.map((s) => s.kind)).toContain('compose_up_local');
    const never = buildEnv(base());
    expect(never.ownScript).toBeUndefined();
    expect('updateBy' in answersFromEnv(never, { production: false })).toBe(false);
  });

  it('an environment on a server never gets an own script', () => {
    const env = buildEnv({ ...own(), hosting: 'ssh', host: 'srv', stackPath: '/opt/app/docker-compose.yml' });
    expect(env.ownScript).toBeUndefined();
  });
});

describe('the own script picker helpers', () => {
  it('a file without #! or with a secret cannot be picked; arguments outside the charset are named', () => {
    expect(unpickableReason({ shebang: true, secret: null })).toBeNull();
    expect(unpickableReason({ shebang: false, secret: null })).toMatch(/#!/);
    expect(unpickableReason({ shebang: true, secret: 'a private key' })).toMatch(/private key/);
    expect(badArg('--env uat')).toBeNull();
    expect(badArg('--env $(rm)')).toBe('$(rm)');
  });
});

describe('the own script preview and card', () => {
  it('shows path, hash, command and the variable names with secrets masked', () => {
    render(
      <OwnScriptPreviewBlock
        preview={{
          path: 'deploy/gwp/deploy-uat.sh',
          sha256: SHA,
          command: `"$AOM_DEPLOY_OWN_SCRIPT" '--env' 'uat'`,
          cwd: 'the checkout of the commit being deployed',
          env: ['AOM_DEPLOY_COMMIT', 'UAT_RUNNER_PUBKEY=****'],
          rollbackServices: ['app', 'video-worker'],
        }}
      />,
    );
    const block = screen.getByTestId('own-script-preview');
    expect(block.textContent).toContain('deploy/gwp/deploy-uat.sh');
    expect(block.textContent).toContain(SHA);
    expect(block.textContent).toContain(`"$AOM_DEPLOY_OWN_SCRIPT" '--env' 'uat'`);
    expect(block.textContent).toContain('UAT_RUNNER_PUBKEY=****');
  });

  it('a changed script shows "Script changed" and leads to review, not to approve', () => {
    const env = buildEnv(own());
    const info = cardInfo({
      s: {
        current: { setup: { environments: [env] }, dryRunMissing: [], handEdited: [] },
        targets: [],
      } as never,
      env,
      draft: false,
      place: undefined,
      status: {
        env: env.name,
        version: null,
        commit: null,
        since: null,
        health: 'unknown',
        appUrl: null,
        lastRun: null,
        waitingRelease: null,
        serverState: 'changed',
        stateText: 'Your deploy script deploy/gwp/deploy-uat.sh changed since it was approved.',
        ownScript: { path: 'deploy/gwp/deploy-uat.sh', sha256: SHA, problem: 'changed' },
      } as never,
    });
    expect(info.chip.label).toBe('Script changed');
    expect(info.action).toBe('review');
    expect(info.sentence).toContain('changed since it was approved');
  });
});
