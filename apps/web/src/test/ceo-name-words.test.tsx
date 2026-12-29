import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { meKey } from '../api/queries/auth.ts';
import { RememberCheckbox } from '../components/ceo/DeskCeo.tsx';
import { useCeoName } from '../components/ceo/useCeoName.ts';
import { buildNav } from '../components/shell/nav-config.ts';

function Name() {
  return <span data-testid="name">{useCeoName()}</span>;
}

const renderWithMe = (me: unknown, ui: ReactNode = <Name />) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(meKey, me);
  render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
};

const me = (role: string, ceoName: string | null) => ({
  user: { id: 'u1' },
  activeOrg: { id: 'o1', role, features: {}, ceoName },
  orgs: [],
});

describe("the CEO's name in texts", () => {
  it('shows the name the organization gave its CEO, also to a member (no admin-only request)', () => {
    renderWithMe(me('member', 'Max'));
    expect(screen.getByTestId('name')).toHaveTextContent(/^Max$/);
  });

  it('shows Ada when no name is set', () => {
    renderWithMe(me('owner', null));
    expect(screen.getByTestId('name')).toHaveTextContent(/^Ada$/);
  });

  it('labels the CEO entry of the navigation with the name, and keeps "CEO" for search', () => {
    const find = (ceoName?: string) =>
      buildNav({ projectKey: 'P', canManage: true, ceoName }).moved.find((e) => e.id === 'ceo');
    expect(find('Max')).toMatchObject({ label: 'Max', aliases: ['CEO'], to: '/org/ceo' });
    expect(find(undefined)?.label).toBe('Ada');
  });

  it('names the CEO in the CEO page words: the configured name, or Ada', () => {
    renderWithMe(me('owner', 'Max'), <RememberCheckbox checked={false} onChange={() => {}} />);
    expect(screen.getByRole('checkbox', { name: 'Remember this for Max' })).toBeInTheDocument();
    cleanup();
    renderWithMe(me('owner', null), <RememberCheckbox checked={false} onChange={() => {}} />);
    expect(screen.getByRole('checkbox', { name: 'Remember this for Ada' })).toBeInTheDocument();
  });
});
