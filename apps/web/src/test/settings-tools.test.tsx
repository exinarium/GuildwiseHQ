import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { ToolDeskItem } from '../pages/Desk.tsx';
import { failureWords, SettingsTools, TOOLS_WORDS } from '../pages/SettingsTools.tsx';
import { devopsAgents } from './devops-agent-fixture.ts';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let overview: Record<string, unknown>;
let agentsBody: unknown = { agents: [] };
const puts: unknown[] = [];

const node = {
  toolId: 'node',
  label: 'Node.js 22',
  version: '22.23.5',
  source: 'trusted',
  projects: ['Shop', 'Blog'],
  state: 'installed',
};

beforeEach(() => {
  puts.length = 0;
  overview = { policy: 'trusted', canChange: true, computers: [], waiting: [] };
  agentsBody = { agents: [] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/tools/policy') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        puts.push(body);
        overview = { ...overview, policy: body.policy };
        return json(overview);
      }
      if (url.endsWith('/api/tools')) return json(overview);
      if (url.split('?')[0]?.endsWith('/api/agents')) return json(agentsBody);
      return json({}, 404);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const page = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>{ui}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );

describe('Settings > Tools', () => {
  it('shows the empty state in the drawn words', async () => {
    overview = { ...overview, computers: [{ workstationId: ID(10), name: 'Sam’s PC', tools: [] }] };
    page(<SettingsTools />);
    expect(await screen.findByTestId('tools-empty')).toHaveTextContent(TOOLS_WORDS.empty);
    expect(TOOLS_WORDS.empty).toBe(
      'Nothing yet. Tools are installed when a project needs them, inside the agents’ private space.',
    );
  });

  it('lists an installed tool with its version, projects and chip, per computer', async () => {
    overview = { ...overview, computers: [{ workstationId: ID(10), name: 'Sam’s PC', tools: [node] }] };
    page(<SettingsTools />);
    const row = await screen.findByTestId('tool-node');
    expect(row).toHaveTextContent('Node.js 22');
    expect(row).toHaveTextContent('22.23.5 · Shop, Blog');
    expect(row).toHaveTextContent('Up to date');
    expect(screen.getByText('Installed on Sam’s PC')).toBeInTheDocument();
    expect(screen.getByText('In the agents’ private space, not on your account')).toBeInTheDocument();
  });

  it('shows what waits for the owner with Decide, and a tool that is installing', async () => {
    overview = {
      ...overview,
      computers: [
        {
          workstationId: ID(10),
          name: 'Sam’s PC',
          tools: [{ ...node, toolId: 'go', label: 'Go 1.25', state: 'installing', projects: [] }],
        },
      ],
      waiting: [
        { deskItemId: ID(20), title: 'Install Node.js 22 on Sam’s PC', label: 'Node.js 22', onList: true },
      ],
    };
    page(<SettingsTools />);
    const waiting = await screen.findByTestId('tools-waiting');
    expect(waiting).toHaveTextContent('Waiting for you');
    expect(screen.getByRole('link', { name: 'Decide' })).toHaveAttribute('href', `/desk#desk-item-${ID(20)}`);
    expect(screen.getByTestId('tool-go')).toHaveTextContent('Installing');
  });

  it('shows a failed download with the drawn sentences', async () => {
    overview = {
      ...overview,
      computers: [
        {
          workstationId: ID(10),
          name: 'Sam’s PC',
          tools: [
            {
              ...node,
              toolId: 'playwright-chromium',
              label: 'Chromium',
              state: 'failed',
              failure: { code: 'download_failed', percent: 61 },
            },
          ],
        },
      ],
    };
    page(<SettingsTools />);
    const row = await screen.findByTestId('tool-playwright-chromium');
    expect(row).toHaveTextContent('The browser for tests did not download.');
    expect(row).toHaveTextContent(
      'The connection dropped at 61%. Nothing is broken; the other tools are installed.',
    );
  });

  it('words a checksum mismatch as nothing installed', () => {
    expect(failureWords({ ...node, state: 'failed', failure: { code: 'checksum_failed' } } as never)).toEqual(
      {
        title: 'The Node.js 22 download did not match its checksum.',
        detail: 'Nothing was installed. Try again; if it happens again, ask the DevOps engineer to look.',
      },
    );
    expect(
      failureWords({ ...node, state: 'failed', failure: { code: 'checksum_failed' } } as never, 'Forge')
        ?.detail,
    ).toBe('Nothing was installed. Try again; if it happens again, ask Forge to look.');
  });

  it("names the computer's DevOps engineer Forge on a failed tool, never Atlas", async () => {
    agentsBody = devopsAgents(ID(10), 'Forge');
    overview = {
      ...overview,
      computers: [
        {
          workstationId: ID(10),
          name: 'Sam’s PC',
          tools: [{ ...node, state: 'failed', failure: { code: 'checksum_failed' } }],
        },
      ],
    };
    const { container } = page(<SettingsTools />);
    const row = await screen.findByTestId('tool-node');
    await waitFor(() => expect(row).toHaveTextContent('ask Forge to look'));
    expect(container.textContent).not.toMatch(/\bAtlas\b/);
  });

  it('reads the policy and lets an owner change it; others see it read only', async () => {
    page(<SettingsTools />);
    const trusted = await screen.findByLabelText(/Install from the trusted list, ask me for anything else/);
    expect(trusted).toBeChecked();
    expect(screen.getByText('Recommended')).toBeInTheDocument();
    screen.getByLabelText(/Always ask me/).click();
    await waitFor(() => expect(puts).toEqual([{ policy: 'ask' }]));
    await waitFor(() => expect(screen.getByLabelText(/Always ask me/)).toBeChecked());
  });

  it('disables the choice for a member', async () => {
    overview = { ...overview, canChange: false };
    page(<SettingsTools />);
    expect(await screen.findByLabelText(/Never install/)).toBeDisabled();
  });
});

describe('the Desk tool item', () => {
  const item = (data: Record<string, unknown>) =>
    ({
      id: ID(30),
      kind: 'tool',
      subkind: 'on_list',
      title: 'Install Node.js 22 on Sam’s PC',
      body: 'Ada needs it. From the trusted list, 24 MB.',
      status: 'open',
      canAnswer: true,
      data,
    }) as never;

  it('recommends approving a trusted-list tool and shows the Routine level', () => {
    page(<ToolDeskItem item={item({ onList: true, needsPasskey: false })} />);
    expect(screen.getByText('Tool install')).toBeInTheDocument();
    expect(screen.getByTestId('desk-tool-recommendation')).toHaveTextContent('Ada recommends: approve');
    expect(screen.getByTestId('desk-tool-level')).toHaveTextContent('Routine');
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Not now' })).toBeInTheDocument();
  });

  it('does not recommend an off-list tool, and an item that needs the passkey cannot be approved here', () => {
    page(<ToolDeskItem item={item({ onList: false, needsPasskey: true })} />);
    expect(screen.queryByTestId('desk-tool-recommendation')).toBeNull();
    expect(screen.getByTestId('desk-tool-level')).toHaveTextContent('Needs your passkey');
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });
});

describe('the Tools sidebar entry', () => {
  it('is a page under Organization (Settings) for Owners and Admins only', async () => {
    const { buildNav } = await import('../components/shell/nav-config.ts');
    const ids = (canManage: boolean) => buildNav({ projectKey: null, canManage }).moved.map((i) => i.id);
    expect(ids(true)).toContain('tools');
    expect(ids(false)).not.toContain('tools');
    const entry = buildNav({ projectKey: null, canManage: true }).moved.find((i) => i.id === 'tools');
    expect(entry).toMatchObject({ label: 'Tools', to: '/settings/tools' });
  });
});
