import type { InstallerStep } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DesktopSetupNotice } from '../components/workstations/DesktopSetupNotice.tsx';

const at = '2026-12-17T08:00:00.000Z';
const step = (over: Partial<InstallerStep>): InstallerStep => ({
  step: 'linux-feature',
  status: 'needs_you',
  detail: '',
  at,
  ...over,
});

describe('the download page follows Windows setup in the app', () => {
  it('fr-09: virtualization off, with the model', () => {
    render(<DesktopSetupNotice steps={[step({ reason: 'virtualization_off', model: 'Dell XPS 15' })]} />);
    const box = screen.getByTestId('desktop-virtualization-off');
    expect(box.textContent).toContain('A setting inside this PC is switched off.');
    expect(box.textContent).toContain('We found your model: Dell XPS 15.');
    expect(box.querySelector('button')).toBeNull();
  });

  it('fr-10: no administrator rights', () => {
    render(<DesktopSetupNotice steps={[step({ reason: 'no_admin' })]} />);
    expect(screen.getByTestId('desktop-no-admin').textContent).toContain(
      'This PC is managed by someone else.',
    );
  });

  it('fr-05: the restart callout without buttons, from the latest step', () => {
    render(<DesktopSetupNotice steps={[step({ reason: 'no_admin' }), step({ restart: true })]} />);
    const box = screen.getByTestId('desktop-restart');
    expect(box.textContent).toContain('Windows needs one restart to finish this.');
    expect(box.querySelector('button')).toBeNull();
  });

  it('a later info step (setup goes on again) hides the restart and virtualization notices', () => {
    for (const first of [
      step({ restart: true }),
      step({ reason: 'virtualization_off', model: 'Dell XPS 15' }),
    ]) {
      const { container, unmount } = render(<DesktopSetupNotice steps={[first, step({ status: 'info' })]} />);
      expect(container.innerHTML).toBe('');
      unmount();
    }
  });

  it('nothing for other steps', () => {
    const { container } = render(<DesktopSetupNotice steps={[step({ status: 'ok' })]} />);
    expect(container.innerHTML).toBe('');
  });
});
