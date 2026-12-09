import { DeliverySetupSchema } from '@aom/shared';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { type Answers, answersFromEnv, buildEnv, emptyAnswers } from '../components/environments/answers.ts';
import { BuildSettings } from '../components/environments/BuildSettings.tsx';
import { EnvReview } from '../components/environments/EnvReview.tsx';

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

describe('answers: build settings', () => {
  it('nothing set: the environment has neither key', () => {
    const env = buildEnv({ ...base(), appBuild: { target: ' ', args: [] }, alsoRebuild: [] });
    expect('build' in env.app).toBe(false);
    expect('alsoRebuild' in env.app).toBe(false);
  });

  it('a text and a secret argument, a target and a second service reach the setup, and read back the same', () => {
    const env = buildEnv({
      ...base(),
      appBuild: {
        target: 'runtime',
        args: [
          { name: 'RUNNER_RELEASE', kind: 'text', value: 'own-key' },
          { name: 'AOM_RUNNER_RELEASE_PUBKEY', kind: 'secret', value: 'UAT_RUNNER_PUBKEY' },
          { name: '', kind: 'text', value: 'ignored' },
        ],
      },
      alsoRebuild: [{ service: 'video-worker', imageName: '', build: { target: 'video-worker', args: [] } }],
    });
    expect(env.app.build).toEqual({
      args: [
        { name: 'RUNNER_RELEASE', value: 'own-key' },
        { name: 'AOM_RUNNER_RELEASE_PUBKEY', secret: 'UAT_RUNNER_PUBKEY' },
      ],
      target: 'runtime',
    });
    expect(env.app.alsoRebuild).toEqual([
      { service: 'video-worker', imageName: 'cloud-app-video-worker', build: { target: 'video-worker' } },
    ]);
    expect(DeliverySetupSchema.safeParse({ environments: [env] }).success).toBe(true);
    const again = answersFromEnv(env, { production: false });
    expect(buildEnv(again).app).toEqual(env.app);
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
      stack={{ services: [{ name: 'app' }, { name: 'postgres' }, { name: 'video-worker' }] } as never}
    />
  );
}

describe('BuildSettings', () => {
  it('adds an argument, sets a target and ticks another service (not the app or the database)', () => {
    let last: Answers = base();
    render(<Harness onChange={(a) => (last = a)} />);
    expect(screen.queryByTestId('also-rebuild-app')).toBeNull();
    expect(screen.queryByTestId('also-rebuild-postgres')).toBeNull();
    fireEvent.change(screen.getByTestId('build-app-target'), { target: { value: 'runtime' } });
    fireEvent.click(screen.getByTestId('build-app-arg-add'));
    fireEvent.change(screen.getByTestId('build-app-arg-name'), {
      target: { value: 'AOM_RUNNER_RELEASE_PUBKEY' },
    });
    fireEvent.change(screen.getByTestId('build-app-arg-kind'), { target: { value: 'secret' } });
    fireEvent.change(screen.getByTestId('build-app-arg-value'), { target: { value: 'UAT_RUNNER_PUBKEY' } });
    fireEvent.click(screen.getByTestId('also-rebuild-video-worker'));
    const env = buildEnv(last);
    expect(env.app.build).toEqual({
      args: [{ name: 'AOM_RUNNER_RELEASE_PUBKEY', secret: 'UAT_RUNNER_PUBKEY' }],
      target: 'runtime',
    });
    expect(env.app.alsoRebuild?.map((x) => x.service)).toEqual(['video-worker']);
  });

  it('flags a bad argument name inline', () => {
    render(<Harness onChange={() => {}} />);
    fireEvent.click(screen.getByTestId('build-app-arg-add'));
    fireEvent.change(screen.getByTestId('build-app-arg-name'), { target: { value: '1BAD' } });
    expect(screen.getByText('letters, digits and _ only')).toBeInTheDocument();
  });
});

describe('EnvReview: the build command', () => {
  it('shows the masked build command of the environment', () => {
    render(
      <EnvReview
        answers={base()}
        preview={
          {
            ok: true,
            issues: [],
            hash: 'h'.repeat(64),
            files: [],
            keep: [],
            lint: [],
            changes: [],
            differsFromCurrent: true,
            needsDryRun: [],
            buildCommands: {
              'test-site': [
                {
                  service: 'app',
                  command: 'docker compose -f x -f <override> build app',
                  target: 'runtime',
                  args: [{ name: 'AOM_RUNNER_RELEASE_PUBKEY', shown: '****', secret: 'UAT_RUNNER_PUBKEY' }],
                  text: 'build app: docker compose -f x -f <override> build app (target runtime; build arguments AOM_RUNNER_RELEASE_PUBKEY=****)',
                },
              ],
            },
          } as never
        }
        previewing={false}
        previewError={null}
        changes={[]}
        publishError={null}
        saving={false}
        written={false}
        failed={null}
        onSave={() => {}}
        onAgain={() => {}}
        onDone={() => {}}
        onAdvanced={() => {}}
        removeFiles={[]}
        onToggleRemove={() => {}}
      />,
    );
    expect(screen.getByTestId('build-commands')).toHaveTextContent('AOM_RUNNER_RELEASE_PUBKEY=****');
  });
});

const server = (over: Partial<Answers> = {}): Answers => ({
  ...base(),
  hosting: 'ssh',
  host: 'prod-box',
  method: 'ship',
  stackPath: '/srv/app/docker-compose.yml',
  ...over,
});
const worker = [{ service: 'video-worker', imageName: '', build: { target: '', args: [] } }];

describe('a server with several rebuilt parts', () => {
  it('keeps the other parts and switches them in the override file, not the settings line', () => {
    for (const method of ['ship', 'build_on_server'] as const) {
      const env = buildEnv(server({ method, imageVar: 'APP_IMAGE', alsoRebuild: worker }));
      expect(env.app.alsoRebuild?.map((x) => x.service)).toEqual(['video-worker']);
      expect(env.app.imageVar).toBeUndefined();
      expect(env.steps.map((s) => s.kind)).toContain('write_override');
      expect(env.steps.map((s) => s.kind)).not.toContain('env_backup');
    }
  });

  it('without other parts the settings line is still used; a registry keeps the other parts and drops the settings line', () => {
    expect(buildEnv(server({ imageVar: 'APP_IMAGE' })).app.imageVar).toBe('APP_IMAGE');
    const reg = buildEnv(
      server({ method: 'registry', registry: 'r.example:5000', imageVar: 'APP_IMAGE', alsoRebuild: worker }),
    );
    expect(reg.app.alsoRebuild?.map((x) => x.service)).toEqual(['video-worker']);
    expect(reg.app.imageVar).toBeUndefined();
    expect(reg.app.registry).toBe('r.example:5000');
    const kinds = reg.steps.map((s) => s.kind);
    expect(kinds).toContain('write_override');
    expect(kinds).toContain('push_image_registry');
    expect(kinds).toContain('pull_image_ssh');
    expect(kinds).not.toContain('env_backup');
    expect(DeliverySetupSchema.safeParse({ environments: [reg] }).success).toBe(true);
    const again = answersFromEnv(reg, { production: false });
    expect(again.method).toBe('registry');
    expect(again.registry).toBe('r.example:5000');
    expect(again.alsoRebuild?.map((x) => x.service)).toEqual(['video-worker']);
    expect(buildEnv(again).app).toEqual(reg.app);
  });

  it('shows the other parts and a hint for a server, also for a registry with the full image reference', () => {
    const stack = { services: [{ name: 'app' }, { name: 'postgres' }, { name: 'video-worker' }] } as never;
    const noop = () => {};
    const { rerender } = render(
      <BuildSettings answers={server({ alsoRebuild: worker })} set={noop} stack={stack} />,
    );
    expect(screen.getByTestId('also-rebuild-video-worker')).toBeInTheDocument();
    expect(screen.getByTestId('also-rebuild-server-hint')).toBeInTheDocument();
    expect(screen.queryByTestId('also-rebuild-ref-video-worker')).toBeNull();
    rerender(<BuildSettings answers={server({ method: 'registry' })} set={noop} stack={stack} />);
    expect(screen.getByTestId('also-rebuild-video-worker')).toBeInTheDocument();
    expect(screen.queryByTestId('also-rebuild-registry')).toBeNull();
    rerender(
      <BuildSettings
        answers={server({
          method: 'registry',
          registry: 'r.example:5000',
          alsoRebuild: [
            { service: 'video-worker', imageName: 'cloud-worker', build: { target: '', args: [] } },
          ],
        })}
        set={noop}
        stack={stack}
      />,
    );
    expect(screen.getByTestId('also-rebuild-server-hint')).toBeInTheDocument();
    expect(screen.queryByTestId('also-rebuild-registry')).toBeNull();
    expect(screen.getByTestId('also-rebuild-ref-video-worker')).toHaveTextContent(
      'r.example:5000/cloud-worker:<version>',
    );
  });

  it('offers a secret build argument for Build it on the server, for the app and another part', () => {
    const stack = { services: [{ name: 'app' }, { name: 'postgres' }, { name: 'video-worker' }] } as never;
    const answers = server({
      method: 'build_on_server',
      appBuild: { target: '', args: [{ name: 'A', kind: 'text', value: '' }] },
      alsoRebuild: [
        {
          service: 'video-worker',
          imageName: '',
          build: { target: '', args: [{ name: 'B', kind: 'text', value: '' }] },
        },
      ],
    });
    render(<BuildSettings answers={answers} set={() => {}} stack={stack} />);
    for (const id of ['build-app-arg-kind', 'build-video-worker-arg-kind']) {
      const kind = screen.getByTestId(id);
      expect(kind.querySelector('option[value="secret"]')).not.toBeNull();
    }
    const env = buildEnv(
      server({
        method: 'build_on_server',
        appBuild: { target: '', args: [{ name: 'A', kind: 'secret', value: 'S1' }] },
      }),
    );
    expect(env.app.build).toEqual({ args: [{ name: 'A', secret: 'S1' }] });
    expect(DeliverySetupSchema.safeParse({ environments: [env] }).success).toBe(true);
  });

  it('reads the other parts back from a stored server environment', () => {
    const env = buildEnv(server({ alsoRebuild: worker }));
    const again = answersFromEnv(env, { production: false });
    expect(again.alsoRebuild?.map((x) => x.service)).toEqual(['video-worker']);
    expect(buildEnv(again).app).toEqual(env.app);
  });
});
