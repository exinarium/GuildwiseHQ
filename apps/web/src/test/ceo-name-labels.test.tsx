import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { meKey } from '../api/queries/auth.ts';
import { useCeoName, useConfiguredCeoName } from '../components/ceo/useCeoName.ts';
import { crumbsFor } from '../components/shell/Breadcrumbs.tsx';
import { Ceo } from '../pages/Ceo.tsx';
import { filterLabel } from '../pages/Desk.tsx';

/** Where the word CEO stood in for the CEO's name: the Desk chips, the breadcrumbs and the CEO page header. */
const me = (ceoName: string | null) => ({
  user: { id: 'u1' },
  activeOrg: { id: 'o1', role: 'owner', features: {}, ceoName },
  orgs: [],
});

const renderWithMe = (m: unknown, ui: ReactNode) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(meKey, m);
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
};

function Names() {
  return (
    <>
      <span data-testid="configured">{useConfiguredCeoName() ?? 'none'}</span>
      <span data-testid="name">{useCeoName()}</span>
    </>
  );
}

describe('useConfiguredCeoName', () => {
  afterEach(cleanup);

  it('is the configured name, and useCeoName is built on it', () => {
    renderWithMe(me('Cora'), <Names />);
    expect(screen.getByTestId('configured')).toHaveTextContent(/^Cora$/);
    expect(screen.getByTestId('name')).toHaveTextContent(/^Cora$/);
  });

  it('is null without a name (also a blank one); useCeoName still falls back to Ada', () => {
    for (const n of [null, '  ']) {
      renderWithMe(me(n), <Names />);
      expect(screen.getByTestId('configured')).toHaveTextContent(/^none$/);
      expect(screen.getByTestId('name')).toHaveTextContent(/^Ada$/);
      cleanup();
    }
  });
});

describe('the Desk CEO chips', () => {
  const ceo = { key: 'ceo' as const, label: 'Handled by CEO' };
  const decisions = { key: 'ceoDecisions' as const, label: 'CEO decisions' };

  it('carry the configured name', () => {
    expect(filterLabel(ceo, 'Cora')).toBe('Handled by Cora');
    expect(filterLabel(decisions, 'Cora')).toBe('Cora’s decisions');
  });

  it('read CEO when no name is set', () => {
    expect(filterLabel(ceo, null)).toBe('Handled by CEO');
    expect(filterLabel(decisions, null)).toBe('CEO decisions');
  });

  it('leave the other chips alone', () => {
    expect(filterLabel({ key: 'all', label: 'All' }, 'Cora')).toBe('All');
    expect(filterLabel({ key: 'blocking', label: 'Blocking' }, 'Cora')).toBe('Blocking');
  });
});

describe('the CEO breadcrumbs', () => {
  it('/org/ceo shows the name, or CEO', () => {
    expect(crumbsFor('/org/ceo', '', [], undefined, undefined, 'Cora')).toEqual([
      { label: 'Organization' },
      { label: 'Cora' },
    ]);
    expect(crumbsFor('/org/ceo', '', [])).toEqual([{ label: 'Organization' }, { label: 'CEO' }]);
  });

  it('/ceo-chat and a thread show the chat with the name, or CEO chat', () => {
    for (const path of ['/ceo-chat', '/ceo-chat/t1']) {
      expect(crumbsFor(path, '', [], undefined, undefined, 'Cora').at(-1)).toEqual({
        label: 'Chat with Cora',
      });
      expect(crumbsFor(path, '', []).at(-1)).toEqual({ label: 'CEO chat' });
    }
  });
});

describe('the CEO page header', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    );
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows the configured name while it loads', () => {
    renderWithMe(me('Cora'), <Ceo />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Cora$/);
  });

  it('shows CEO while it loads when no name is set', () => {
    renderWithMe(me(null), <Ceo />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^CEO$/);
  });
});
