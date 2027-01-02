import type { InstallerStatus, InstallerStep } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { OfficeProgress, officeView } from '../components/workstations/OfficeSetup.tsx';

const fake = vi.hoisted(() => ({
  providers: { online: true, providers: [] as unknown[] },
  hireMutate: vi.fn(),
}));
vi.mock('../api/queries/providers.ts', () => ({
  useWorkstationProviders: () => ({ data: fake.providers }),
}));
vi.mock('../api/queries/agents.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useHire: () => ({ mutate: fake.hireMutate, isPending: false }),
}));

const at = '2026-12-16T10:00:00.000Z';
const step = (s: Partial<InstallerStep> & Pick<InstallerStep, 'step' | 'status'>): InstallerStep => ({
  detail: '',
  at,
  ...s,
});
const status = (steps: InstallerStep[], over: Partial<InstallerStatus> = {}): InstallerStatus => ({
  id: '00000000-0000-4000-8000-000000000001',
  os: 'windows',
  state: 'running',
  result: null,
  expiresAt: at,
  workstationId: null,
  workstationName: null,
  steps,
  doctor: [],
  ...over,
});

function show(s: InstallerStatus) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <OfficeProgress status={s} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('office work only in the install progress', () => {
  it('shows nothing on the normal way', () => {
    const { container } = show(status([step({ step: 'installer', status: 'start' })]));
    expect(container).toBeEmptyDOMElement();
    expect(officeView(undefined)).toEqual({ kind: 'none' });
  });

  it('shows the fr-10 choices for no administrator rights, office work only last and not selected', () => {
    show(status([step({ step: 'linux-feature', status: 'needs_you', reason: 'no_admin' })]));
    expect(screen.getByText('This PC is managed by someone else.')).toBeInTheDocument();
    const items = screen.getAllByTestId('office-choice');
    expect(items.map((i) => i.querySelector('.font-medium')?.textContent)).toEqual([
      'Ask my IT person',
      'Use another computer or a server',
      'Start with office work only',
      'Try again as administrator',
    ]);
    for (const i of items) expect(i).toHaveAttribute('data-selected', 'false');
    expect(screen.getByRole('link', { name: 'Set up the Linux feature' })).toHaveAttribute(
      'href',
      '/help/install-troubleshooting#administrator-rights',
    );
  });

  it('shows the fr-09 choices for virtualization off, with office work only added last', () => {
    show(status([step({ step: 'linux-feature', status: 'needs_you', reason: 'virtualization_off' })]));
    expect(screen.getByText('A setting inside this PC is switched off.')).toBeInTheDocument();
    const labels = screen
      .getAllByTestId('office-choice')
      .map((i) => i.querySelector('.font-medium')?.textContent);
    expect(labels.at(-2)).toBe('Start with office work only');
    expect(labels.at(-1)).toBe('I switched it on, check again');
  });

  it('drops the choices once the PC went on the normal way', () => {
    const s = status([
      step({ step: 'linux-feature', status: 'needs_you', reason: 'virtualization_off' }),
      step({ step: 'Turning on WSL2 (Linux on Windows)', status: 'start' }),
    ]);
    expect(officeView(s)).toEqual({ kind: 'none' });
  });

  it('waits for the key on the PC, never asking for it here', () => {
    show(
      status([
        step({ step: 'linux-feature', status: 'needs_you', reason: 'no_admin' }),
        step({ step: 'office', status: 'start' }),
        step({ step: 'office-key', status: 'needs_you', detail: 'Paste key' }),
      ]),
    );
    expect(screen.getByTestId('office-key')).toHaveTextContent('never sent here');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('shows the not-connected failure with a retry', () => {
    show(
      status([step({ step: 'office', status: 'fail', detail: 'This PC did not connect.' })], {
        result: 'failed',
      }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent('This PC did not connect.');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('says the PC is connected for office work only and offers the office agent once a model is available', () => {
    show(
      status([step({ step: 'office', status: 'start' }), step({ step: 'office-key', status: 'needs_you' })], {
        state: 'done',
        result: 'success',
        workstationId: '00000000-0000-4000-8000-000000000002',
        workstationName: 'Desk PC',
      }),
    );
    expect(screen.getByTestId('office-connected')).toHaveTextContent(
      'Desk PC is connected for office work only',
    );
    // no key reported yet (no provider with a model): the hire waits, so a rejected key leaves no agent behind
    expect(screen.getByTestId('office-meet-agent')).toBeDisabled();
    expect(screen.getByText('Meet your office agent')).toBeInTheDocument();
  });

  it('hires the office agent on a provider:model id of the PC key', () => {
    fake.providers.providers = [
      { id: 'openai', label: 'OpenAI', models: [{ id: 'gpt-5-mini', label: 'mini' }], problem: 'rejected' },
      { id: 'anthropic', label: 'Anthropic', models: [{ id: 'claude-haiku-5-5', label: 'Haiku' }] },
    ];
    try {
      show(
        status([step({ step: 'office', status: 'start' })], {
          state: 'done',
          result: 'success',
          workstationId: '00000000-0000-4000-8000-000000000002',
          workstationName: 'Desk PC',
        }),
      );
      const button = screen.getByTestId('office-meet-agent');
      expect(button).toBeEnabled();
      fireEvent.click(button);
      expect(fake.hireMutate).toHaveBeenCalledTimes(1);
      expect(fake.hireMutate.mock.calls[0]?.[0]).toMatchObject({
        runtime: 'direct-model',
        model: 'anthropic:claude-haiku-5-5',
        roleKey: 'personal_assistant',
      });
    } finally {
      fake.providers.providers = [];
    }
  });
});
