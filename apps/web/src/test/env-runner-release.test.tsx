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

const SIGNED = { signedRunner: true };
const hasCopy = (env: { steps: Array<{ kind: string }> }) =>
  env.steps.some((s) => s.kind === 'copy_runner_release');

describe('answers: copy the signed runner release', () => {
  it('a place that does not take only signed runners drops the ticked copy (the choice stays in the answers)', () => {
    const ticked: Answers = { ...base(), runnerRelease: { on: true, dest: 'runner-release/' } };
    expect(hasCopy(buildEnv(ticked, undefined, { signedRunner: false }))).toBe(false);
    expect(hasCopy(buildEnv(ticked))).toBe(false);
    expect(ticked.runnerRelease).toEqual({ on: true, dest: 'runner-release/' });
    expect(hasCopy(buildEnv(ticked, undefined, SIGNED))).toBe(true);
  });

  it('puts the step first and reads the folder back', () => {
    const env = buildEnv({ ...base(), runnerRelease: { on: true, dest: 'release-in/' } }, undefined, SIGNED);
    expect(env.steps[0]).toEqual({ kind: 'copy_runner_release', dest: 'release-in/' });
    expect(DeliverySetupSchema.safeParse({ environments: [env] }).success).toBe(true);
    const again = answersFromEnv(env, { production: false });
    expect(again.runnerRelease).toEqual({ on: true, dest: 'release-in/' });
    expect(buildEnv(again, undefined, SIGNED).steps).toEqual(env.steps);
  });

  it('an empty folder becomes runner-release/; off adds nothing', () => {
    expect(
      buildEnv({ ...base(), runnerRelease: { on: true, dest: ' ' } }, undefined, SIGNED).steps[0],
    ).toEqual({
      kind: 'copy_runner_release',
      dest: 'runner-release/',
    });
    const off = buildEnv(
      { ...base(), runnerRelease: { on: false, dest: 'runner-release/' } },
      undefined,
      SIGNED,
    );
    expect(off.steps.some((s) => s.kind === 'copy_runner_release')).toBe(false);
  });

  it('a server that builds the app itself and the own script drop the step', () => {
    const server = buildEnv(
      {
        ...base(),
        hosting: 'ssh',
        host: 'srv',
        stackPath: '/srv/app/docker-compose.yml',
        method: 'build_on_server',
        runnerRelease: { on: true, dest: 'runner-release/' },
      },
      undefined,
      SIGNED,
    );
    expect(server.steps.some((s) => s.kind === 'copy_runner_release')).toBe(false);
    const own = buildEnv(
      {
        ...base(),
        updateBy: 'own',
        ownScript: { path: 'deploy/uat.sh', sha256: 'a'.repeat(64), args: '', services: [] },
        runnerRelease: { on: true, dest: 'runner-release/' },
      },
      undefined,
      SIGNED,
    );
    expect(own.steps.some((s) => s.kind === 'copy_runner_release')).toBe(false);
  });

  it('a server that builds here keeps the step before the build', () => {
    const env = buildEnv(
      {
        ...base(),
        hosting: 'ssh',
        host: 'srv',
        stackPath: '/srv/app/docker-compose.yml',
        method: 'ship',
        runnerRelease: { on: true, dest: 'runner-release/' },
      },
      undefined,
      SIGNED,
    );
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
      'turn on Guildwise app signing for cloud-uat under Places',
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

/** The dialog's wiring: one signedRunner value, from the chosen place, for the checkbox and the environment that is saved. */
function Flow() {
  const [a, setA] = useState<Answers>(base());
  const [signedPlaces, setSignedPlaces] = useState<string[]>(['cloud-uat']);
  const signedRunner = signedPlaces.includes(a.targetName);
  const saved = buildEnv(a, undefined, { signedRunner });
  return (
    <>
      <BuildSettings
        answers={a}
        set={(p) => setA((c) => ({ ...c, ...p }))}
        stack={{ services: [{ name: 'app' }, { name: 'postgres' }] } as never}
        signedRunner={signedRunner}
      />
      <button
        type="button"
        data-testid="pick-other"
        onClick={() => setA((c) => ({ ...c, targetName: 'other' }))}
      />
      <button
        type="button"
        data-testid="pick-cloud"
        onClick={() => setA((c) => ({ ...c, targetName: 'cloud-uat' }))}
      />
      <button type="button" data-testid="unsign" onClick={() => setSignedPlaces([])} />
      <button type="button" data-testid="sign" onClick={() => setSignedPlaces(['cloud-uat'])} />
      <output data-testid="saved">{saved.steps.map((s) => s.kind).join(',')}</output>
    </>
  );
}

describe('the release copy: what the checkbox shows is what is saved', () => {
  const box = () => screen.getByTestId('runner-release-copy') as HTMLInputElement;
  const saved = () => screen.getByTestId('saved').textContent ?? '';

  it('the place stops requiring signed runners: unticked, disabled, no step; signing again brings it back', () => {
    render(<Flow />);
    fireEvent.click(box());
    expect(box().checked).toBe(true);
    expect(saved()).toContain('copy_runner_release');
    fireEvent.click(screen.getByTestId('unsign'));
    expect(box().disabled).toBe(true);
    expect(box().checked).toBe(false);
    expect(saved()).not.toContain('copy_runner_release');
    fireEvent.click(screen.getByTestId('sign'));
    expect(box().checked).toBe(true);
    expect(saved().split(',')[0]).toBe('copy_runner_release');
  });

  it('another place is picked: no step; the signed place again: the step is back', () => {
    render(<Flow />);
    fireEvent.click(box());
    fireEvent.click(screen.getByTestId('pick-other'));
    expect(box().disabled).toBe(true);
    expect(box().checked).toBe(false);
    expect(saved()).not.toContain('copy_runner_release');
    fireEvent.click(screen.getByTestId('pick-cloud'));
    expect(box().checked).toBe(true);
    expect(saved()).toContain('copy_runner_release');
  });
});
