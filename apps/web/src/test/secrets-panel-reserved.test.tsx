import { type DeliverySettingsResponse, reservedBuildArgReason } from '@aom/shared';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeliverySecrets } from '../components/environments/SecretsPanel.tsx';
import { ToastProvider } from '../components/ui.tsx';

const mutate = vi.hoisted(() => vi.fn());

vi.mock('../api/queries/delivery.ts', () => ({
  useSetDeploySecret: () => ({ mutate, isPending: false, error: null }),
}));
vi.mock('../api/queries/phases.ts', () => ({
  useProjectWorkstations: () => ({ data: [{ id: 'ws-1', name: 'Desk', mine: true }] }),
}));

const settings = (secrets: string[]) =>
  ({
    secrets: [],
    environments: [
      { name: 'production', targets: [], releasedBy: 'owner', triggers: [], gate: 'none', secrets },
    ],
  }) as unknown as DeliverySettingsResponse;

const renderPanel = (secrets: string[]) =>
  render(
    <ToastProvider>
      <DeliverySecrets projectId="p1" d={settings(secrets)} />
    </ToastProvider>,
  );

describe('Secrets panel: reserved names', () => {
  beforeEach(() => mutate.mockReset());

  it('shows why a reserved name cannot be used and never sends a value for it', () => {
    renderPanel(['DOCKER_HOST']);
    expect(
      screen.getByText(
        `The secret DOCKER_HOST cannot be used: ${reservedBuildArgReason('DOCKER_HOST')}. Rename it in the environment's setup.`,
      ),
    ).toBeTruthy();
    const input = screen.getByTestId('deploy-secret-DOCKER_HOST') as HTMLInputElement;
    expect(input.disabled).toBe(true);
    const save = screen.getByTestId('deploy-secret-save-DOCKER_HOST') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('an ordinary name is set as before', () => {
    renderPanel(['API_TOKEN', 'TAG']);
    fireEvent.change(screen.getByTestId('deploy-secret-API_TOKEN'), { target: { value: 's3cret' } });
    const save = screen.getByTestId('deploy-secret-save-API_TOKEN') as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(mutate).toHaveBeenCalledWith(
      { workstationId: 'ws-1', name: 'API_TOKEN', value: 's3cret' },
      expect.anything(),
    );
    // the reserved name next to it stays refused
    expect((screen.getByTestId('deploy-secret-save-TAG') as HTMLButtonElement).disabled).toBe(true);
  });
});
