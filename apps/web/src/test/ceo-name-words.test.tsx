import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { meKey } from '../api/queries/auth.ts';
import { useCeoName } from '../components/ceo/useCeoName.ts';
import { buildNav } from '../components/shell/nav-config.ts';

function Name() {
  return <span data-testid="name">{useCeoName()}</span>;
}

const renderWithMe = (me: unknown) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(meKey, me);
  render(
    <QueryClientProvider client={qc}>
      <Name />
    </QueryClientProvider>,
  );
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
});
