import { BUILTIN_ROLES, BUILTIN_WORKFLOWS, BUSINESS_ROLES } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { meKey } from '../api/queries/auth.ts';
import { AddRepoForm } from '../components/AddRepoForm.tsx';
import { HireDialog } from '../components/agents/HireDialog.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { isOfficeRefusalError } from '../components/workstations/OfficeOnly.tsx';
import { Projects } from '../pages/Projects.tsx';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fetchMock = vi.fn();
type Handler = (method: string, url: string, body: any) => unknown;
let handler: Handler = () => ({});
beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async (url: string, init: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const out = handler(init?.method ?? 'GET', url, body);
    if (out instanceof Response) return out;
    return json(out ?? {});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());
const sent = () =>
  fetchMock.mock.calls.map(([url, init]) => ({
    method: (init as RequestInit)?.method ?? 'GET',
    url: url as string,
    body: (init as RequestInit)?.body ? JSON.parse(String((init as RequestInit).body)) : null,
  }));

function wrap(ui: React.ReactElement, opts: { path?: string; me?: unknown } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  if (opts.me) qc.setQueryData(meKey, opts.me);
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[opts.path ?? '/']}>{ui}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const OFFICE = '0192f3a0-0000-7000-8000-0000000000f1';
const FULL = '0192f3a0-0000-7000-8000-0000000000f2';
const PROJ = '0192f3a0-0000-7000-8000-0000000000c1';
const station = (id: string, name: string, office: boolean) => ({
  id,
  name,
  status: 'active',
  connected: true,
  ...(office ? { mode: 'office', officeReason: 'no_admin' } : { mode: 'full', officeReason: null }),
  runtimes: office
    ? [{ id: 'direct-model', version: '1', available: true, capabilities: ['skills'] }]
    : [{ id: 'claude-code', version: '1', available: true, capabilities: ['shell', 'edit'] }],
});
const builder = BUILTIN_ROLES.find((r) => r.key === 'builder');
const frontDesk = BUSINESS_ROLES.find((r) => r.key === 'front_desk');

function serve(stations: unknown[], extra?: Handler) {
  handler = (method, url, body) => {
    const out = extra?.(method, url, body);
    if (out !== undefined) return out;
    if (url.startsWith('/api/workstations')) return { workstations: stations };
    if (url.startsWith('/api/projects') && method === 'GET')
      return {
        projects: [{ id: PROJ, orgId: 'o1', key: 'TOY', name: 'Toy', status: 'active', myRole: 'owner' }],
      };
    if (url.startsWith('/api/auth/me'))
      return { user: { id: 'u1' }, activeOrg: { id: 'o1', role: 'owner' }, orgs: [] };
    if (url.startsWith('/api/roles')) return { roles: [{ definition: builder }, { definition: frontDesk }] };
    if (url.startsWith('/api/agents/name-suggestions')) return { names: ['Ada'] };
    return {};
  };
}

describe('office-only workstations: the hire form', () => {
  it('marks office computers and explains a code role instead of submitting it', async () => {
    serve([station(OFFICE, 'Office PC', true)]);
    const user = userEvent.setup();
    wrap(
      <HireDialog open onOpenChange={() => undefined} prefill={{ roleKey: 'builder', projectId: PROJ }} />,
    );
    const picker = await screen.findByRole('combobox', { name: 'Workstation' });
    await waitFor(() => expect(picker).toHaveTextContent('Office PC (connected) · Office work only'));
    const notice = await screen.findByTestId('office-refusal');
    expect(notice).toHaveTextContent('Linux feature');
    expect(screen.getByRole('button', { name: 'Hire' })).toBeDisabled();
    await user.type(screen.getByLabelText('Name'), 'Bob');
    expect(sent().some((c) => c.method === 'POST' && c.url.startsWith('/api/agents'))).toBe(false);
  });

  it('hires a business role on an office computer without a runtime (the PC key runs it)', async () => {
    serve([station(OFFICE, 'Office PC', true)], (method, url) =>
      method === 'POST' && url === '/api/agents' ? { id: 'new' } : undefined,
    );
    const user = userEvent.setup();
    wrap(
      <HireDialog open onOpenChange={() => undefined} prefill={{ roleKey: 'front_desk', projectId: PROJ }} />,
    );
    expect(await screen.findByTestId('hire-office-runtime')).toBeInTheDocument();
    expect(screen.queryByTestId('office-refusal')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Runtime' })).toBeNull();
    await user.type(screen.getByLabelText('Name'), 'Fran');
    await user.click(screen.getByRole('button', { name: 'Hire' }));
    await waitFor(() =>
      expect(sent().some((c) => c.method === 'POST' && c.url === '/api/agents')).toBe(true),
    );
    const body = sent().find((c) => c.method === 'POST' && c.url === '/api/agents')?.body;
    expect(body).toMatchObject({ roleKey: 'front_desk', workstationId: OFFICE });
    expect(body.runtime).toBeUndefined();
  });

  it('shows the explanation when the server answers 409 office_only_workstation', async () => {
    serve([station(FULL, 'Desk', false)], (method, url) =>
      method === 'POST' && url === '/api/agents'
        ? json({ error: { code: 'office_only_workstation', message: 'Office work only' } }, 409)
        : undefined,
    );
    const user = userEvent.setup();
    wrap(
      <HireDialog open onOpenChange={() => undefined} prefill={{ roleKey: 'builder', projectId: PROJ }} />,
    );
    await screen.findByRole('combobox', { name: 'Workstation' });
    expect(screen.queryByTestId('office-refusal')).toBeNull();
    await user.type(screen.getByLabelText('Name'), 'Bob');
    await user.click(screen.getByRole('button', { name: 'Hire' }));
    expect(await screen.findByTestId('office-refusal')).toHaveTextContent('Linux feature');
  });
});

describe('office-only workstations: adding a repository', () => {
  it('explains what is needed when every computer is office only', async () => {
    serve([station(OFFICE, 'Office PC', true)]);
    wrap(<AddRepoForm projectId={PROJ} />);
    expect(await screen.findByTestId('office-refusal')).toHaveTextContent('Linux feature');
    expect(screen.getByRole('button', { name: 'Add repository' })).toBeDisabled();
  });

  it('adds as before when a full computer is there too', async () => {
    serve([station(OFFICE, 'Office PC', true), station(FULL, 'Desk', false)]);
    wrap(<AddRepoForm projectId={PROJ} />);
    expect(await screen.findByRole('button', { name: 'Add repository' })).not.toBeDisabled();
    await waitFor(() => expect(sent().some((c) => c.url.startsWith('/api/workstations'))).toBe(true));
    expect(screen.queryByTestId('office-refusal')).toBeNull();
  });
});

describe('office-only workstations: a new code project', () => {
  const workflows = [...new Map(BUILTIN_WORKFLOWS.map((d) => [d.key, d])).values()].map((definition, n) => ({
    id: `0192f3a0-0000-7000-8000-${String(300 + n).padStart(12, '0')}`,
    orgId: null,
    status: 'active',
    definition,
  }));
  const me = {
    user: { id: 'u1', email: 'owner@example.test', displayName: 'Owner', role: 'member' },
    isAdmin: false,
    orgs: [{ id: 'o1', name: 'Acme', status: 'active', role: 'owner' }],
    activeOrg: { id: 'o1', name: 'Acme', status: 'active', role: 'owner', mode: 'dev' },
    visibleProjectIds: [],
  };
  const serveProjects = (stations: unknown[]) => {
    handler = (method, url) => {
      if (url === '/api/auth/me') return me;
      if (url.startsWith('/api/workstations')) return { workstations: stations };
      if (method === 'POST' && url === '/api/projects') return json({ project: { id: PROJ } }, 201);
      if (url.startsWith('/api/projects')) return { projects: [] };
      if (url.includes('invitations')) return { invitations: [] };
      if (url.startsWith('/api/workflows')) return { workflows };
      return {};
    };
  };

  it('explains what a code project needs when every computer is office only, and creates nothing', async () => {
    serveProjects([station(OFFICE, 'Office PC', true)]);
    const user = userEvent.setup();
    wrap(<Projects />, { path: '/projects?new=1', me });
    const form = await screen.findByRole('form', { name: 'New project' });
    await waitFor(() => expect(within(form).getAllByRole('radio').length).toBeGreaterThan(1));
    expect(await within(form).findByTestId('office-refusal')).toHaveTextContent('Code projects need');
    expect(within(form).getByRole('button', { name: 'Create project' })).toBeDisabled();
    expect(sent().some((c) => c.method === 'POST' && c.url === '/api/projects')).toBe(false);
  });

  it('shows nothing extra when a full computer is there', async () => {
    serveProjects([station(FULL, 'Desk', false)]);
    const user = userEvent.setup();
    wrap(<Projects />, { path: '/projects?new=1', me });
    const form = await screen.findByRole('form', { name: 'New project' });
    await waitFor(() => expect(within(form).getAllByRole('radio').length).toBeGreaterThan(1));
    await waitFor(() => expect(sent().some((c) => c.url.startsWith('/api/workstations'))).toBe(true));
    expect(within(form).queryByTestId('office-refusal')).toBeNull();
    expect(within(form).getByRole('button', { name: 'Create project' })).not.toBeDisabled();
  });
});

describe('the office refusal error', () => {
  it('recognises only the office_only_workstation code', () => {
    expect(isOfficeRefusalError({ code: 'office_only_workstation' })).toBe(true);
    expect(isOfficeRefusalError({ code: 'conflict' })).toBe(false);
    expect(isOfficeRefusalError(null)).toBe(false);
  });
});
