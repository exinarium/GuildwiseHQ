import { DeliverySetupSchema } from '@aom/shared';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import {
  type Answers,
  answersFromEnv,
  buildAnswersOf,
  buildEnv,
  buildOf,
  emptyAnswers,
} from '../components/environments/answers.ts';
import { BuildSettings } from '../components/environments/BuildSettings.tsx';
import { SecretMountsBlock } from '../components/environments/EnvReview.tsx';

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

describe('answers: secret mounts', () => {
  it('a mount row becomes build.mounts, never an argument, and reads back with the same kind and name', () => {
    const env = buildEnv({
      ...base(),
      appBuild: {
        target: '',
        args: [
          { name: 'A', kind: 'secret', value: 'S1' },
          { name: 'NPM_TOKEN', kind: 'mount', value: 'UAT_NPM_TOKEN' },
        ],
      },
    });
    expect(env.app.build).toEqual({
      args: [{ name: 'A', secret: 'S1' }],
      mounts: [{ id: 'NPM_TOKEN', secret: 'UAT_NPM_TOKEN' }],
    });
    expect(DeliverySetupSchema.safeParse({ environments: [env] }).success).toBe(true);
    const again = answersFromEnv(env, { production: false });
    expect(again.appBuild?.args).toEqual([
      { name: 'A', kind: 'secret', value: 'S1' },
      { name: 'NPM_TOKEN', kind: 'mount', value: 'UAT_NPM_TOKEN' },
    ]);
    expect(buildEnv(again).app).toEqual(env.app);
  });

  it('a mount alone is a build; without mounts there is no mounts key', () => {
    expect(buildOf({ target: '', args: [{ name: 'X', kind: 'mount', value: 'S' }] })).toEqual({
      mounts: [{ id: 'X', secret: 'S' }],
    });
    expect('mounts' in (buildOf({ target: 'run', args: [] }) ?? {})).toBe(false);
    expect(buildAnswersOf({ mounts: [{ id: 'X', secret: 'S' }] }).args).toEqual([
      { name: 'X', kind: 'mount', value: 'S' },
    ]);
  });
});

function Harness({ onChange }: { onChange: (a: Answers) => void }) {
  const [a, setA] = useState<Answers>(base());
  return (
    <BuildSettings
      answers={a}
      set={(p) => {
        const next = { ...a, ...p };
        setA(next);
        onChange(next);
      }}
      stack={{ services: [{ name: 'app' }, { name: 'postgres' }] } as never}
    />
  );
}

const addRow = (name: string, kind: string, value: string, at = 0) => {
  fireEvent.click(screen.getByTestId('build-app-arg-add'));
  fireEvent.change(screen.getAllByTestId('build-app-arg-name')[at] as HTMLElement, {
    target: { value: name },
  });
  fireEvent.change(screen.getAllByTestId('build-app-arg-kind')[at] as HTMLElement, {
    target: { value: kind },
  });
  fireEvent.change(screen.getAllByTestId('build-app-arg-value')[at] as HTMLElement, { target: { value } });
};

describe('BuildSettings: secret mounts', () => {
  it('offers both secret kinds with their labels', () => {
    render(<Harness onChange={() => {}} />);
    fireEvent.click(screen.getByTestId('build-app-arg-add'));
    const kind = screen.getByTestId('build-app-arg-kind');
    expect(kind.querySelector('option[value="secret"]')).toHaveTextContent(
      'Secret, build argument (visible in image history)',
    );
    expect(kind.querySelector('option[value="mount"]')).toHaveTextContent(
      'Secret mount (not stored in the image)',
    );
  });

  it('adds a secret mount and saves it as a mount; shows the Dockerfile hint, not the build-argument warning', () => {
    let last: Answers = base();
    render(<Harness onChange={(a) => (last = a)} />);
    addRow('NPM_TOKEN', 'mount', 'UAT_NPM_TOKEN');
    expect(buildEnv(last).app.build).toEqual({ mounts: [{ id: 'NPM_TOKEN', secret: 'UAT_NPM_TOKEN' }] });
    expect(screen.getByTestId('build-app-mount-hint')).toHaveTextContent('RUN --mount=type=secret,id=');
    expect(screen.queryByTestId('build-app-arg-secret-warning')).toBeNull();
  });

  it('a secret build argument shows the image history warning and points to Secret mount', () => {
    render(<Harness onChange={() => {}} />);
    addRow('A', 'secret', 'S1');
    expect(screen.getByTestId('build-app-arg-secret-warning')).toHaveTextContent(
      'Docker keeps build argument values in the image history and the BuildKit build history',
    );
    expect(screen.getByTestId('build-app-arg-secret-warning')).toHaveTextContent('choose Secret mount');
  });

  it('flags a bad, reserved, duplicate or cross-kind mount name inline', () => {
    render(<Harness onChange={() => {}} />);
    addRow('a,b', 'mount', 'S1');
    expect(
      screen.getByText('letters, digits and . _ - only, starting with a letter or digit'),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('build-app-arg-name'), { target: { value: 'DOCKER_HOST' } });
    expect(screen.getByText(/DOCKER_HOST cannot be used/)).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('build-app-arg-name'), { target: { value: 'npm.token' } });
    expect(screen.queryByText(/cannot be used|starting with a letter or digit/)).toBeNull();
    addRow('npm.token', 'mount', 'S2', 1);
    expect(screen.getAllByText('used twice')).toHaveLength(2);
    fireEvent.change(screen.getAllByTestId('build-app-arg-name')[1] as HTMLElement, {
      target: { value: 'TOK' },
    });
    fireEvent.change(screen.getAllByTestId('build-app-arg-name')[0] as HTMLElement, {
      target: { value: 'TOK' },
    });
    fireEvent.change(screen.getAllByTestId('build-app-arg-kind')[1] as HTMLElement, {
      target: { value: 'secret' },
    });
    expect(screen.getAllByText(/both a build argument and a secret mount/)).toHaveLength(2);
  });
});

describe('EnvReview: secret mounts', () => {
  const line = {
    service: 'app',
    command: 'docker compose -f x -f <override> -f <build secrets> build app',
    target: null,
    args: [],
    text: 'build app: ...',
  };

  it('shows the Dockerfile line of each mount and the BuildKit requirement', () => {
    render(
      <SecretMountsBlock
        lines={[
          {
            ...line,
            mounts: [
              {
                id: 'NPM_TOKEN',
                secret: 'UAT_NPM_TOKEN',
                dockerfileLine: 'RUN --mount=type=secret,id=NPM_TOKEN <your command>',
              },
            ],
          },
        ]}
      />,
    );
    expect(screen.getByTestId('build-secret-mounts')).toHaveTextContent(
      'RUN --mount=type=secret,id=NPM_TOKEN <your command>',
    );
    expect(screen.getByTestId('build-secret-mounts-buildkit')).toHaveTextContent('BuildKit');
    expect(screen.getByTestId('build-secret-mounts-buildkit')).toHaveTextContent('DOCKER_BUILDKIT=1');
  });

  it('shows nothing without mounts', () => {
    render(<SecretMountsBlock lines={[line]} />);
    expect(screen.queryByTestId('build-secret-mounts')).toBeNull();
  });
});
