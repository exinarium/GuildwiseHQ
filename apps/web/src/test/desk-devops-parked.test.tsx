import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { DevopsParkedBlock } from '../components/desk/DevopsParkedBlock.tsx';

// A12.3: DevOps work parked because the grant or the box setup is missing: what is missing, the fix, and no approve action.
const GRANT =
  '/home/guildwise-runner/.local/bin/guildwise-runner devops grant 0192f3a0-0000-7000-8000-000000000001 --agent 0192f3a0-0000-7000-8000-000000000002';
const SETUP = '/home/guildwise-runner/.local/bin/guildwise-runner setup';

function show(data: Record<string, unknown>) {
  render(
    <MemoryRouter>
      <DevopsParkedBlock data={data} />
    </MemoryRouter>,
  );
}

describe('Desk: parked DevOps work', () => {
  it('a missing grant shows the copy command, the parked count and that it resumes by itself', () => {
    show({
      cause: 'grant',
      missing: 'DevOps is not granted on this workstation',
      command: GRANT,
      parkedCount: 3,
    });
    expect(screen.getByTestId('desk-devops-parked-missing').textContent).toContain('not granted');
    expect(screen.getByTestId('desk-devops-parked-command-text').textContent).toBe(GRANT);
    const note = screen.getByTestId('desk-devops-parked-note').textContent;
    expect(note).toContain('3 DevOps requests wait');
    expect(note).toContain('by themselves');
    expect(note).toContain('Nothing is cancelled');
    // nothing here approves or grants
    expect(screen.queryByRole('button', { name: /approve|allow|grant/i })).toBeNull();
  });

  it('a box that cannot start shows the setup command', () => {
    show({ cause: 'box', missing: 'bubblewrap is too old', command: SETUP, parkedCount: 1 });
    expect(screen.getByTestId('desk-devops-parked-command-text').textContent).toBe(SETUP);
    expect(screen.getByTestId('desk-devops-parked-note').textContent).toContain('1 DevOps request waits');
  });

  it('a command outside the grammar is not rendered', () => {
    show({ cause: 'grant', missing: 'x', command: `${GRANT}; rm -rf ~`, parkedCount: 2 });
    expect(screen.queryByTestId('desk-devops-parked-command')).toBeNull();
  });

  it('the other fix places show a link or the approvals sentence', () => {
    show({ cause: 'grant', missing: 'x', fixPlace: 'workstations_page', workstationId: 'w1' });
    expect(screen.getByTestId('desk-devops-parked-link').getAttribute('href')).toBe(
      '/settings/computers?open=w1',
    );
  });
});
