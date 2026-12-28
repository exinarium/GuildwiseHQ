import { MAINTENANCE_WORDS } from '@aom/shared';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { MaintenanceComputers } from '../components/orgsettings/MaintenanceComputers.tsx';

const U = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;

const show = (data: Parameters<typeof MaintenanceComputers>[0]['query']['data']) =>
  render(
    <MemoryRouter>
      <MaintenanceComputers query={{ data, isPending: false, error: null, refetch: vi.fn() }} />
    </MemoryRouter>,
  );

describe('MaintenanceComputers (org Settings, DevOps log tab)', () => {
  it('shows On, Off and Not reported yet per computer, read-only', () => {
    show([
      { workstationId: U(1), name: 'Desk', on: true, ownedByMe: true },
      { workstationId: U(2), name: 'Laptop', on: false, ownedByMe: true },
      { workstationId: U(3), name: 'Old box', on: null, ownedByMe: true },
    ]);
    expect(screen.getByText(MAINTENANCE_WORDS.webSection)).toBeTruthy();
    expect(screen.getByText(MAINTENANCE_WORDS.webNote)).toBeTruthy();
    const rows = screen.getAllByTestId('maintenance-computer');
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining(`Desk${MAINTENANCE_WORDS.on}`),
      expect.stringContaining(`Laptop${MAINTENANCE_WORDS.off}`),
      expect.stringContaining(`Old box${MAINTENANCE_WORDS.notReported}`),
    ]);
    // no switch here: it is changed only on the computer itself
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it("links to the computer's DevOps log only when the viewer owns it", () => {
    show([
      { workstationId: U(1), name: 'Mine', on: true, ownedByMe: true },
      { workstationId: U(2), name: 'Theirs', on: false, ownedByMe: false },
    ]);
    const [mine, theirs] = screen.getAllByTestId('maintenance-computer') as [HTMLElement, HTMLElement];
    expect(within(mine).getByRole('link', { name: MAINTENANCE_WORDS.webLog }).getAttribute('href')).toBe(
      `/settings/computers/${U(1)}/devops-log`,
    );
    expect(within(theirs).queryByRole('link')).toBeNull();
    expect(within(theirs).getByText(MAINTENANCE_WORDS.webNotOwner)).toBeTruthy();
  });

  it('says so when no computer serves the organization', () => {
    show([]);
    expect(screen.getByText(MAINTENANCE_WORDS.webNone)).toBeTruthy();
    expect(screen.queryByTestId('maintenance-computers')).toBeNull();
  });
});
