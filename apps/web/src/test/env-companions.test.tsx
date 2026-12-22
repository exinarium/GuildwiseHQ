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
