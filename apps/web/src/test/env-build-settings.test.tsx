import { DeliverySetupSchema } from '@aom/shared';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import {
  type Answers,
  answersFromEnv,
  buildEnv,
  emptyAnswers,
  imageVarOfService,
} from '../components/environments/answers.ts';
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
  it("keeps the other parts and the app's settings line: the switch edits .env", () => {
    for (const method of ['ship', 'build_on_server'] as const) {
      const env = buildEnv(server({ method, imageVar: 'APP_IMAGE', alsoRebuild: worker }));
      expect(env.app.alsoRebuild?.map((x) => x.service)).toEqual(['video-worker']);
      expect(env.app.imageVar).toBe('APP_IMAGE');
      expect(env.steps.map((s) => s.kind)).toContain('set_image_var');
      expect(env.steps.map((s) => s.kind)).toContain('env_backup');
    }
    const none = buildEnv(server({ alsoRebuild: worker }));
    expect(none.steps.map((s) => s.kind)).toContain('write_override');
    expect(none.steps.map((s) => s.kind)).not.toContain('env_backup');
  });

  it('a settings line per part is stored on a server, read back, and dropped on this computer', () => {
    const lines = [
      { service: 'video-worker', imageName: '', build: { target: '', args: [] }, imageVar: 'WORKER_IMAGE' },
    ];
    for (const method of ['ship', 'build_on_server', 'registry'] as const) {
      const a = server({
        method,
        ...(method === 'registry' ? { registry: 'r.example:5000' } : {}),
        imageVar: 'APP_IMAGE',
        alsoRebuild: lines,
      });
      const env = buildEnv(a);
      expect(env.app.imageVar).toBe('APP_IMAGE');
      expect(env.app.alsoRebuild?.[0]?.imageVar).toBe('WORKER_IMAGE');
      expect(env.steps.map((s) => s.kind)).toContain('set_image_var');
      expect(DeliverySetupSchema.safeParse({ environments: [env] }).success).toBe(true);
      const again = answersFromEnv(env, { production: false });
      expect(again.alsoRebuild?.[0]?.imageVar).toBe('WORKER_IMAGE');
      expect(buildEnv(again).app).toEqual(env.app);
    }
    // only a part has a line: the switch still edits .env
    const part = buildEnv(server({ alsoRebuild: lines }));
    expect(part.app.imageVar).toBeUndefined();
    expect(part.steps.map((s) => s.kind)).toContain('set_image_var');
    expect(DeliverySetupSchema.safeParse({ environments: [part] }).success).toBe(true);
    // cleared: back to the override file
    const cleared = buildEnv(
      server({
        alsoRebuild: [
          { service: 'video-worker', imageName: '', build: { target: '', args: [] }, imageVar: '' },
        ],
      }),
    );
    expect(cleared.app.alsoRebuild?.[0]).not.toHaveProperty('imageVar');
    expect(cleared.steps.map((s) => s.kind)).toContain('write_override');
    const local = buildEnv({ ...base(), alsoRebuild: lines });
    expect(local.app.alsoRebuild?.[0]).not.toHaveProperty('imageVar');
  });

  it("imageVarOfService picks the variable a service's image names, only when .env has it", () => {
    const stack = {
      services: [
        { name: 'worker', image: '${WORKER_IMAGE:-acme/worker:1}' },
        { name: 'cron', image: '$CRON' },
      ],
    } as never;
    expect(imageVarOfService(stack, 'worker', ['APP_IMAGE', 'WORKER_IMAGE'])).toBe('WORKER_IMAGE');
    expect(imageVarOfService(stack, 'cron', ['APP_IMAGE'])).toBe('');
    expect(imageVarOfService(stack, 'nope', ['WORKER_IMAGE'])).toBe('');
  });

  it('without other parts the settings line is still used; a registry keeps the other parts and the settings line', () => {
    expect(buildEnv(server({ imageVar: 'APP_IMAGE' })).app.imageVar).toBe('APP_IMAGE');
    const reg = buildEnv(
      server({ method: 'registry', registry: 'r.example:5000', imageVar: 'APP_IMAGE', alsoRebuild: worker }),
    );
    expect(reg.app.alsoRebuild?.map((x) => x.service)).toEqual(['video-worker']);
    expect(reg.app.imageVar).toBe('APP_IMAGE');
    expect(reg.app.registry).toBe('r.example:5000');
    const kinds = reg.steps.map((s) => s.kind);
    expect(kinds).toContain('set_image_var');
    expect(kinds).toContain('push_image_registry');
    expect(kinds).toContain('pull_image_ssh');
    expect(kinds).toContain('env_backup');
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

  it('a settings line per part: guessed on ticking, set, cleared, shown again, and a shared line is flagged', () => {
    const stack = {
      services: [{ name: 'app' }, { name: 'postgres' }, { name: 'video-worker', image: '${WORKER_IMAGE}' }],
    } as never;
    let last: Answers = server();
    function H({ start }: { start: Answers }) {
      const [a, setA] = useState<Answers>(start);
      return (
        <BuildSettings
          answers={a}
          set={(p) => {
            const next = { ...a, ...p };
            setA(next);
            last = next;
          }}
          stack={stack}
          imageVars={['APP_IMAGE', 'WORKER_IMAGE']}
        />
      );
    }
    const { unmount } = render(<H start={server({ imageVar: 'APP_IMAGE' })} />);
    fireEvent.click(screen.getByTestId('also-rebuild-video-worker'));
    expect(last.alsoRebuild?.[0]?.imageVar).toBe('WORKER_IMAGE');
    const select = screen.getByTestId('also-rebuild-video-worker-imagevar') as HTMLSelectElement;
    expect(select.value).toBe('WORKER_IMAGE');
    fireEvent.change(select, { target: { value: '' } });
    expect(last.alsoRebuild?.[0]?.imageVar).toBe('');
    expect(buildEnv(last).app.alsoRebuild?.[0]).not.toHaveProperty('imageVar');
    fireEvent.change(select, { target: { value: 'APP_IMAGE' } });
    expect(
      screen.getByText('"video-worker" uses the settings line APP_IMAGE, which "app" already uses'),
    ).toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'WORKER_IMAGE' } });
    // saved and reopened: the value comes back
    const reopened = answersFromEnv(buildEnv(last), { production: false });
    unmount();
    render(<H start={{ ...reopened, hosting: 'ssh' }} />);
    expect((screen.getByTestId('also-rebuild-video-worker-imagevar') as HTMLSelectElement).value).toBe(
      'WORKER_IMAGE',
    );
  });

  it('no per-part settings line on this computer', () => {
    const stack = { services: [{ name: 'app' }, { name: 'postgres' }, { name: 'video-worker' }] } as never;
    render(<BuildSettings answers={{ ...base(), alsoRebuild: worker }} set={() => {}} stack={stack} />);
    expect(screen.getByTestId('also-rebuild-video-worker')).toBeInTheDocument();
    expect(screen.queryByTestId('also-rebuild-video-worker-imagevar')).toBeNull();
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
