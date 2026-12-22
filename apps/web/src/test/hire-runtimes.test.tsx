import { BUILTIN_ROLES } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HireDialog } from '../components/agents/HireDialog.tsx';
import { HirePackDialog } from '../components/capabilities/HirePackDialog.tsx';
import { CrewHireDialog } from '../components/crew/CrewHireDialog.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { fakeAiCapacity } from './ai-capacity-fake.ts';

/**
 * The hire dialogs on every code runtime: the architect and the writer (path-limited edit) can be placed on each of them, and
 * the sandbox warning a dialog shows follows the runtime the agent will run on.
 */

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const USER = ID(1);
const WS = ID(10);
const PROJ = ID(70);
const PACK = ID(80);
const RUNTIMES = ['claude-code', 'codex', 'gemini', 'opencode'] as const;
type Runtime = (typeof RUNTIMES)[number];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const runtimeInfo = (id: Runtime, unsandboxed: boolean) => ({
  id,
  version: '1',
  available: true,
  capabilities: ['shell', 'edit'],
  sandbox: unsandboxed ? 'unsandboxed' : 'enforced',
  ...(unsandboxed ? { sandboxReason: `${id} has no sandbox here` } : {}),
  ...(id === 'claude-code'
    ? {
        accounts: [
          {
            key: 'main',
            main: true,
            source: 'default',
            email: 'a@x.test',
            plan: 'claude_max',
            login: 'ok',
            usage: 'ok',
          },
        ],
      }
    : {}),
});

/** One workstation with all four runtimes; `unsandboxed` lists the ones without an OS sandbox. */
const station = (unsandboxed: Runtime[]) => ({
  id: WS,
  userId: USER,
  name: 'Desk',
  platform: 'linux',
  hostname: 'h',
  runnerVersion: '1',
  status: 'active',
  connected: true,
  mode: 'full',
  officeReason: null,
  lastSeenAt: null,
  runtimes: RUNTIMES.map((r) => runtimeInfo(r, unsandboxed.includes(r))),
  repos: [],
  pairedAt: new Date(0).toISOString(),
  shifts: { running: 0, limit: null },
});

const roles = ['architect', 'writer'].map((k) => BUILTIN_ROLES.find((r) => r.key === k));

let stations: unknown[] = [];
const fetchMock = vi.fn();
const posts = (part: string) =>
  fetchMock.mock.calls
    .filter(([u, i]) => (i as RequestInit)?.method === 'POST' && String(u).includes(part))
    .map(([, i]) => JSON.parse(String((i as RequestInit).body ?? '{}')));

beforeEach(() => {
  stations = [station([])];
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0] as string;
    const method = init?.method ?? 'GET';
    if (path === '/api/agents' && method === 'POST') return json({ id: ID(90) }, 201);
    if (path === '/api/crews/hire' && method === 'POST')
      return json({ crewId: 'product', workstationId: WS, agents: [] }, 201);
    if (path === '/api/workstations') return json({ workstations: stations });
    if (path === '/api/ai-capacity') return json(fakeAiCapacity(stations as never));
    if (path === '/api/agents') return json({ agents: [] });
    if (path === '/api/agents/name-suggestions') return json({ names: ['Ada'] });
    if (path === '/api/roles') return json({ roles: roles.map((definition) => ({ definition })) });
    if (path === '/api/projects')
      return json({
        projects: [{ id: PROJ, key: 'APP', name: 'App', orgId: USER, orgName: null, myRole: 'owner' }],
      });
    if (path === `/api/packs/${PACK}/personas`)
      return json({
        packId: PACK,
        packName: 'sample',
        trusted: true,
        readableNow: true,
        personas: [
          {
            key: 'analyst',
            name: 'Mary, Analyst',
            description: 'Digs into the problem.',
            icon: 'M',
            declaredTools: ['read'],
            permissions: {
              allowedTools: ['read'],
              deniedShellPatterns: [],
              writableGlobs: [],
              mayCommit: false,
              browser: false,
              riskTiers: ['small', 'large'],
              readOrgRepos: false,
              repoIds: null,
            },
            withheld: [],
            provenanceLabel: 'sample · analyst · v1',
            roleKey: 'sample-analyst',
            role: null,
            hiredAgentIds: [],
          },
        ],
      });
    if (path === '/api/auth/me' || path === '/api/me')
      return json({
        user: { id: USER, email: 'o@x.test', displayName: 'Olga', kind: 'user' },
        account: { kind: 'user' },
        isAdmin: true,
        orgs: [{ id: USER, name: 'Olga org', role: 'owner', status: 'active' }],
        activeOrg: { id: USER, name: 'Olga org', role: 'owner', status: 'active', features: {}, banners: [] },
        guestIn: [],
        guestProjectIds: [],
        visibleProjectIds: [],
        features: { mockUi: false },
      });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>{ui}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('HireDialog on every runtime', () => {
  for (const roleKey of ['architect', 'writer'])
    it.each(RUNTIMES)(
      `${roleKey} on %s: placeable (path-limited edit), the warning follows the runtime`,
      async (rt) => {
        // only the chosen runtime is unsandboxed: the warning names it; the others never gate the hire
        stations = [station([rt])];
        const user = userEvent.setup();
        wrap(<HireDialog open onOpenChange={() => undefined} prefill={{ roleKey, projectId: PROJ }} />);
        const select = await screen.findByRole('combobox', { name: 'Runtime' });
        await waitFor(() => expect(within(select).getByRole('option', { name: rt })).toBeInTheDocument());
        await user.selectOptions(select, rt);
        expect(screen.queryByTestId('hire-runtime-problem')).toBeNull();
        const warning = await screen.findByTestId('hire-sandbox-warning');
        expect(warning).toHaveTextContent('Runs without an OS sandbox on Desk');
        // another runtime that has its sandbox: no warning
        const other = RUNTIMES.find((r) => r !== rt) as Runtime;
        await user.selectOptions(select, other);
        expect(screen.queryByTestId('hire-runtime-problem')).toBeNull();
        expect(screen.queryByTestId('hire-sandbox-warning')).toBeNull();
        // back on the unsandboxed one: the hire needs the confirmation and carries the runtime
        await user.selectOptions(select, rt);
        await user.type(screen.getByLabelText('Name'), 'Ada');
        await user.click(screen.getByRole('checkbox', { name: /runs without an OS sandbox on Desk/ }));
        await user.click(screen.getByRole('button', { name: 'Hire' }));
        await waitFor(() => expect(posts('/api/agents')).toHaveLength(1));
        expect(posts('/api/agents')[0]).toMatchObject({ roleKey, runtime: rt, acknowledgeUnsandboxed: true });
      },
    );

  it.each(RUNTIMES)('%s with its sandbox: no warning, no runtime problem for the architect', async (rt) => {
    stations = [station([])];
    const user = userEvent.setup();
    wrap(
      <HireDialog open onOpenChange={() => undefined} prefill={{ roleKey: 'architect', projectId: PROJ }} />,
    );
    const select = await screen.findByRole('combobox', { name: 'Runtime' });
    await waitFor(() => expect(within(select).getByRole('option', { name: rt })).toBeInTheDocument());
    await user.selectOptions(select, rt);
    expect(screen.queryByTestId('hire-runtime-problem')).toBeNull();
    expect(screen.queryByTestId('hire-sandbox-warning')).toBeNull();
  });
});

describe('CrewHireDialog on every runtime', () => {
  it.each(RUNTIMES)(
    'only %s unsandboxed: the warning shows only when that is Claude Code (crews hire on it)',
    async (rt) => {
      stations = [station([rt])];
      wrap(<CrewHireDialog open onOpenChange={() => undefined} />);
      await screen.findByTestId('crew-option-full');
      if (rt === 'claude-code') expect(await screen.findByTestId('crew-sandbox-warning')).toBeInTheDocument();
      else {
        await waitFor(() => expect(screen.getByTestId('ai-plan-card')).toBeInTheDocument());
        expect(screen.queryByTestId('crew-sandbox-warning')).toBeNull();
      }
    },
  );
});

describe('HirePackDialog on every runtime', () => {
  it.each(RUNTIMES)(
    'a workstation where %s is unsandboxed: the dialog shows no sandbox warning (today)',
    async (rt) => {
      stations = [station([rt])];
      wrap(<HirePackDialog packId={PACK} packName="sample" onClose={() => undefined} />);
      expect(await screen.findByTestId('persona-analyst')).toBeInTheDocument();
      expect(document.querySelector('[data-testid$="sandbox-warning"]')).toBeNull();
    },
  );
});
