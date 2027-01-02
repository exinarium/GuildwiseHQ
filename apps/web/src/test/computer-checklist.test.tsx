import type { InstallerCheck } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CHECK_STATE_WORDS, ComputerChecklist } from '../components/setup/ComputerChecklist.tsx';

const at = '2026-12-17T10:00:00.000Z';
const check = (id: string, state: InstallerCheck['state'], detail = ''): InstallerCheck => ({
  id,
  title: `Title ${id}`,
  detail,
  state,
  at,
});

describe('ComputerChecklist', () => {
  it('shows the empty, waiting state before the installer reports a check', () => {
    render(<ComputerChecklist checks={[]} />);
    expect(screen.getByTestId('computer-checks-empty')).toHaveTextContent(
      'Waiting for the Guildwise app to check this computer.',
    );
  });

  it('shows every state in words, in the reported order, with the sentence when it is not done', () => {
    const states = ['waiting', 'running', 'ok', 'fixed', 'needs_you', 'failed'] as const;
    render(<ComputerChecklist checks={states.map((s) => check(s.replace('_', '-'), s, `Why ${s}.`))} />);
    const rows = screen.getAllByRole('listitem');
    expect(rows.map((r) => r.getAttribute('data-state'))).toEqual([...states]);
    for (const s of states) {
      const row = screen.getByTestId(`check-${s.replace('_', '-')}`);
      expect(row).toHaveTextContent(CHECK_STATE_WORDS[s]);
      if (s === 'ok') expect(row).not.toHaveTextContent('Why ok.');
      else expect(row).toHaveTextContent(`Why ${s}.`);
    }
  });

  it('shows an optional check as Off with its sentence and no danger colour, a warning as Warning', () => {
    render(
      <ComputerChecklist
        checks={[
          check('docker-daemon', 'optional', 'Off: this runner does not use Docker.'),
          check('repos', 'optional', 'No projects yet.'),
          check('sealing-key', 'warning', 'No key file.'),
        ]}
      />,
    );
    const docker = screen.getByTestId('check-docker-daemon');
    expect(docker).toHaveTextContent('Off');
    expect(docker).not.toHaveTextContent('Needs you');
    expect(docker.querySelector('.text-danger')).toBeNull();
    expect(screen.getByTestId('check-repos')).toHaveTextContent('No projects yet.');
    expect(screen.getByTestId('check-sealing-key')).toHaveTextContent('Warning');
    expect(screen.getByTestId('check-sealing-key').querySelector('.text-danger')).toBeNull();
  });

  it('updates in place when a failed check is fixed', () => {
    const { rerender } = render(<ComputerChecklist checks={[check('sandbox', 'failed', 'Cannot start.')]} />);
    expect(screen.getByTestId('check-sandbox')).toHaveTextContent('Failed');
    rerender(<ComputerChecklist checks={[check('sandbox', 'fixed', 'Ready.')]} />);
    expect(screen.getByTestId('check-sandbox')).toHaveTextContent('Fixed');
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });
});
