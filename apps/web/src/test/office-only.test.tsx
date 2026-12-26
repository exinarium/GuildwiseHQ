import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  isOfficeOnly,
  OfficeOnlyBadge,
  OfficeRefusalNotice,
} from '../components/workstations/OfficeOnly.tsx';

describe('office-only workstations on the web', () => {
  it('shows nothing for a full workstation (or an older server that sends no mode)', () => {
    const { container, rerender } = render(
      <MemoryRouter>
        <OfficeOnlyBadge w={{ mode: 'full', officeReason: null }} />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(
      <MemoryRouter>
        <OfficeOnlyBadge w={{}} />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
    expect(isOfficeOnly({ mode: 'full' })).toBe(false);
    expect(isOfficeOnly(null)).toBe(false);
  });

  it('marks an office-only workstation with its reason and the way to the Linux feature', () => {
    render(
      <MemoryRouter>
        <OfficeOnlyBadge w={{ mode: 'office', officeReason: 'virtualization_off' }} />
      </MemoryRouter>,
    );
    expect(screen.getByText('Office work only')).toBeInTheDocument();
    expect(screen.getByText(/Virtualization is switched off/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Set up the Linux feature' })).toHaveAttribute(
      'href',
      '/help/install-troubleshooting#windows-virtualization',
    );
  });

  it('explains a code project on an office-only workstation instead of failing', () => {
    render(
      <MemoryRouter>
        <OfficeRefusalNotice kind="code_project" reason="no_admin" />
      </MemoryRouter>,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Code projects need the Linux feature');
    expect(alert).toHaveTextContent('no administrator rights');
    expect(alert).toHaveTextContent('Or use another workstation.');
    expect(screen.getByRole('link')).toHaveAttribute(
      'href',
      '/help/install-troubleshooting#administrator-rights',
    );
  });

  it('explains a repository and a code role the same way', () => {
    render(
      <MemoryRouter>
        <OfficeRefusalNotice kind="repository" />
        <OfficeRefusalNotice kind="code_role" reason="linux_feature_failed" />
      </MemoryRouter>,
    );
    expect(screen.getByText('Repositories need the Linux feature')).toBeInTheDocument();
    expect(screen.getByText('This role needs the Linux feature')).toBeInTheDocument();
  });
});
