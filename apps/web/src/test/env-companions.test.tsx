import { DeliverySetupSchema } from '@aom/shared';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { type Answers, answersFromEnv, buildEnv, emptyAnswers } from '../components/environments/answers.ts';
import { CompanionServices } from '../components/environments/CompanionServices.tsx';

const base = (): Answers => ({
  ...emptyAnswers('test', 'Test site'),
  name: 'test-site',
  targetName: 'devbox',
  hosting: 'this_computer',
  stackPath: '/home/u/app/docker-compose.yml',
  appService: 'app',
  imageName: 'app',
  dbService: '',
  healthUrl: '',
  appUrl: '',
});
const upStep = (a: Answers) => buildEnv(a).steps.find((s) => s.kind === 'compose_up_local');

describe('companion services in the answers', () => {
  it('absent: the step stays as before (the default applies)', () => {
    expect(upStep(base())).toEqual({ kind: 'compose_up_local' });
  });

  it('a chosen list goes on the step, validates and is read back', () => {
    const env = buildEnv({ ...base(), companions: ['caddy'] });
    expect(upStep({ ...base(), companions: ['caddy'] })).toEqual({
      kind: 'compose_up_local',
      companions: ['caddy'],
    });
    expect(DeliverySetupSchema.safeParse({ environments: [env] }).success).toBe(true);
    expect(answersFromEnv(env, { production: false }).companions).toEqual(['caddy']);
  });
});

function Harness() {
  const [a, setA] = useState<Answers>(base());
  return (
    <>
      <CompanionServices
        answers={a}
        set={(p) => setA({ ...a, ...p })}
        stack={
          { services: [{ name: 'app' }, { name: 'caddy' }, { name: 'mailpit', profiles: ['mail'] }] } as never
        }
      />
      <output data-testid="out">{JSON.stringify(a.companions ?? null)}</output>
    </>
  );
}

describe('CompanionServices', () => {
  it('shows the default (no profiled service) and lets the user change it', () => {
    render(<Harness />);
    expect((screen.getByTestId('companion-caddy') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('companion-mailpit') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByTestId('companion-mailpit'));
    expect(screen.getByTestId('out').textContent).toBe('["caddy","mailpit"]');
    fireEvent.click(screen.getByTestId('companion-caddy'));
    expect(screen.getByTestId('out').textContent).toBe('["mailpit"]');
  });
});

function OneShotHarness({ services }: { services: Array<Record<string, unknown>> }) {
  const [a, setA] = useState<Answers>(base());
  return (
    <>
      <CompanionServices answers={a} set={(p) => setA({ ...a, ...p })} stack={{ services } as never} />
      <output data-testid="out">{JSON.stringify(a.companions ?? null)}</output>
    </>
  );
}

describe('CompanionServices: one-time services', () => {
  const checked = (name: string) => (screen.getByTestId(`companion-${name}`) as HTMLInputElement).checked;

  it('a restart "no" service is unticked and marked, the proxy is ticked, and ticking it writes the list', () => {
    render(
      <OneShotHarness services={[{ name: 'app' }, { name: 'caddy' }, { name: 'migrate', restart: 'no' }]} />,
    );
    expect(checked('caddy')).toBe(true);
    expect(checked('migrate')).toBe(false);
    expect(screen.getByTestId('companion-services').textContent).toContain('migrate (runs once)');
    expect(screen.getByTestId('companion-services').textContent).not.toContain('caddy (runs once)');
    fireEvent.click(screen.getByTestId('companion-caddy'));
    expect(screen.getByTestId('out').textContent).toBe('[]');
    fireEvent.click(screen.getByTestId('companion-migrate'));
    expect(screen.getByTestId('out').textContent).toBe('["migrate"]');
  });

  it('ticking a one-time service keeps the default of the others', () => {
    render(
      <OneShotHarness services={[{ name: 'app' }, { name: 'caddy' }, { name: 'migrate', restart: 'no' }]} />,
    );
    fireEvent.click(screen.getByTestId('companion-migrate'));
    expect(screen.getByTestId('out').textContent).toBe('["caddy","migrate"]');
  });

  it('a service the app waits for until it completes is unticked; one without a restart key stays ticked', () => {
    render(
      <OneShotHarness
        services={[
          {
            name: 'app',
            dependsOn: [
              { service: 'init', condition: 'service_completed_successfully' },
              { service: 'worker', condition: 'service_started' },
            ],
          },
          { name: 'init' },
          { name: 'worker' },
        ]}
      />,
    );
    expect(checked('init')).toBe(false);
    expect(checked('worker')).toBe(true);
  });

  it('a saved list that names a one-time service keeps it ticked', () => {
    function Saved() {
      const [a, setA] = useState<Answers>({ ...base(), companions: ['migrate'] });
      return (
        <CompanionServices
          answers={a}
          set={(p) => setA({ ...a, ...p })}
          stack={
            { services: [{ name: 'app' }, { name: 'caddy' }, { name: 'migrate', restart: 'no' }] } as never
          }
        />
      );
    }
    render(<Saved />);
    expect(checked('migrate')).toBe(true);
    expect(checked('caddy')).toBe(false);
  });

  it('next to a one-time tick box: it runs once on each new version, before the app, and a failure keeps the current one', () => {
    render(
      <OneShotHarness services={[{ name: 'app' }, { name: 'caddy' }, { name: 'migrate', restart: 'no' }]} />,
    );
    const hint = screen.getByTestId('companion-hint-migrate');
    expect(hint.textContent).toContain('Runs once on each new version, before the app starts.');
    expect(hint.textContent).toContain(
      'If it fails, the update stops and the current version keeps running.',
    );
    expect(screen.getByTestId('companion-migrate').getAttribute('aria-describedby')).toBe(
      'companion-hint-migrate',
    );
    // a service that keeps running has no such hint
    expect(screen.queryByTestId('companion-hint-caddy')).toBeNull();
    expect(screen.getByTestId('companion-caddy').getAttribute('aria-describedby')).toBeNull();
    expect(screen.getByTestId('companion-services').textContent).toContain(
      'a ticked one runs before the app, once for each new version',
    );
  });
});
