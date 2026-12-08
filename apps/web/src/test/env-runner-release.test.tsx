import { DeliverySetupSchema } from '@aom/shared';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { type Answers, answersFromEnv, buildEnv, emptyAnswers } from '../components/environments/answers.ts';
import { BuildSettings } from '../components/environments/BuildSettings.tsx';

const base = (): Answers => ({
  ...emptyAnswers('test', 'Test site'),
  name: 'test-site',
  targetName: 'cloud-uat',
  hosting: 'this_computer',
  stackPath: '/home/u/cloud/docker-compose.yml',
  appService: 'app',
  imageName: 'cloud-app',
  dbService: 'postgres',
  healthUrl: 'http://localhost:4700/ready',
  appUrl: 'http://localhost:4700',
});

describe('answers: copy the signed runner release', () => {
  it('puts the step first and reads the folder back', () => {
    const env = buildEnv({ ...base(), runnerRelease: { on: true, dest: 'release-in/' } });
    expect(env.steps[0]).toEqual({ kind: 'copy_runner_release', dest: 'release-in/' });
    expect(DeliverySetupSchema.safeParse({ environments: [env] }).success).toBe(true);
    const again = answersFromEnv(env, { production: false });
    expect(again.runnerRelease).toEqual({ on: true, dest: 'release-in/' });
    expect(buildEnv(again).steps).toEqual(env.steps);
  });

  it('an empty folder becomes runner-release/; off adds nothing', () => {
    expect(buildEnv({ ...base(), runnerRelease: { on: true, dest: ' ' } }).steps[0]).toEqual({
      kind: 'copy_runner_release',
      dest: 'runner-release/',
    });
    const off = buildEnv({ ...base(), runnerRelease: { on: false, dest: 'runner-release/' } });
    expect(off.steps.some((s) => s.kind === 'copy_runner_release')).toBe(false);
  });

  it('a server that builds the app itself and the own script drop the step', () => {
    const server = buildEnv({
      ...base(),
      hosting: 'ssh',
      host: 'srv',
      stackPath: '/srv/app/docker-compose.yml',
      method: 'build_on_server',
      runnerRelease: { on: true, dest: 'runner-release/' },
    });
    expect(server.steps.some((s) => s.kind === 'copy_runner_release')).toBe(false);
    const own = buildEnv({
      ...base(),
      updateBy: 'own',
      ownScript: { path: 'deploy/uat.sh', sha256: 'a'.repeat(64), args: '', services: [] },
      runnerRelease: { on: true, dest: 'runner-release/' },
    });
    expect(own.steps.some((s) => s.kind === 'copy_runner_release')).toBe(false);
  });

  it('a server that builds here keeps the step before the build', () => {
    const env = buildEnv({
      ...base(),
      hosting: 'ssh',
      host: 'srv',
      stackPath: '/srv/app/docker-compose.yml',
      method: 'ship',
      runnerRelease: { on: true, dest: 'runner-release/' },
    });
    const kinds = env.steps.map((s) => s.kind);
    expect(kinds[0]).toBe('copy_runner_release');
    expect(kinds).toContain('build_image_local');
  });
});

function Harness({ signedRunner, start }: { signedRunner: boolean; start?: Partial<Answers> }) {
  const [a, setA] = useState<Answers>({ ...base(), ...start });
  return (
    <BuildSettings
      answers={a}
      set={(p) => setA({ ...a, ...p })}
      stack={{ services: [{ name: 'app' }, { name: 'postgres' }] } as never}
      signedRunner={signedRunner}
    />
  );
}

describe('BuildSettings: the copy of the signed runner release', () => {
  it('is disabled with a reason when the place does not take only signed runners', () => {
    render(<Harness signedRunner={false} />);
    expect((screen.getByTestId('runner-release-copy') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByTestId('runner-release-unavailable').textContent).toContain(
      'turn on Runner signing for cloud-uat under Places',
    );
  });

  it('for a server that builds the app itself, says to build here', () => {
    render(<Harness signedRunner start={{ hosting: 'ssh', method: 'build_on_server' }} />);
    expect((screen.getByTestId('runner-release-copy') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByTestId('runner-release-unavailable').textContent).toContain(
      'choose Build here and copy it',
    );
  });

  it('for a signed place: ticking shows the folder with runner-release/, and a folder outside is refused', () => {
    render(<Harness signedRunner />);
    fireEvent.click(screen.getByTestId('runner-release-copy'));
    const dest = screen.getByTestId('runner-release-dest') as HTMLInputElement;
    expect(dest.value).toBe('runner-release/');
    fireEvent.change(dest, { target: { value: '../outside' } });
    expect(screen.getByText(/a folder inside the approved version/)).toBeTruthy();
  });

  it('a reserved build argument name shows why it cannot be used', () => {
    render(
      <Harness
        signedRunner={false}
        start={{ appBuild: { target: '', args: [{ name: 'TAG', kind: 'text', value: 'x' }] } }}
      />,
    );
    expect(screen.getByText('TAG cannot be used: the deploy script uses TAG for its own value')).toBeTruthy();
  });

  it('a reserved secret name read by an argument shows why it cannot be used', () => {
    render(
      <Harness
        signedRunner={false}
        start={{ appBuild: { target: '', args: [{ name: 'KEY', kind: 'secret', value: 'DOCKER_HOST' }] } }}
      />,
    );
    expect(screen.getByText(/DOCKER_HOST cannot be used: DOCKER_HOST tells Docker/)).toBeTruthy();
  });
});
