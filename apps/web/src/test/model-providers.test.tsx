import type { ReportedProvider, WorkstationDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewBoardroomDialog } from '../components/boardroom/NewBoardroomDialog.tsx';
import { ModelChip } from '../components/ceo/ModelChip.tsx';
import { NewDiscoveryDialog } from '../components/discovery/NewDiscoveryDialog.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { ModelProviders } from '../components/workstations/ModelProviders.tsx';

const WS = '0192f3a0-0000-7000-8000-0000000000c1';
const openai: ReportedProvider = {
  id: 'openai',
  label: 'OpenAI',
  models: [
    { id: 'gpt-5-mini', label: 'GPT-5 mini', tier: 'medium' },
    { id: 'gpt-5', label: 'GPT-5', tier: 'large' },
  ],
};
const google: ReportedProvider = {
  id: 'google',
  label: 'Google Gemini',
  models: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', tier: 'large' }],
};
const ws = (over: Record<string, unknown> = {}, providers?: ReportedProvider[]): WorkstationDto =>
  ({
    id: WS,
    name: 'Desktop',
    connected: true,
    runtimes: [
      { id: 'claude-code', version: '1', available: true, capabilities: [] },
      ...(providers
        ? [{ id: 'direct-model', version: '1', available: true, capabilities: [], providers }]
        : []),
    ],
    ...over,
  }) as unknown as WorkstationDto;

type Call = { method: string; url: string; body?: any };
let calls: Call[];
let workstations: WorkstationDto[];
beforeEach(() => {
  calls = [];
  workstations = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      const json = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
      if (url.endsWith('/sudo-key')) return json({ keyId: 'k1', publicKey: 'AAAA' });
      if (url.includes('/providers/')) return json({ queued: true }, 202);
      if (url.includes('/private-endpoints')) return json({ queued: true }, 202);
      if (url.startsWith('/api/workstations')) return json({ workstations });
      if (url.startsWith('/api/capabilities'))
        return json({
          items: [
            {
              kind: 'persona',
              key: 'cost-hawk',
              name: 'Cost Hawk',
              description: 'Money',
              hash: 'h',
              source: 'builtin',
              overrides: false,
            },
            {
              kind: 'persona',
              key: 'security',
              name: 'Security',
              description: 'Risk',
              hash: 'h',
              source: 'builtin',
              overrides: false,
            },
            {
              kind: 'persona',
              key: 'ops',
              name: 'Ops',
              description: 'Run it',
              hash: 'h',
              source: 'builtin',
              overrides: false,
            },
          ],
          issues: [],
          indexedAt: null,
        });
      if (url.startsWith('/api/board-rooms')) return json({ rooms: [] });
      if (url.startsWith('/api/agents')) return json({ agents: [] });
      if (url.startsWith('/api/projects')) return json({ projects: [] });
      if (url.startsWith('/api/ceo')) return json({ state: 'none' });
      if (url === '/api/board' && method === 'POST') return json({ state: { threadId: 'x' } }, 201);
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const wrap = (ui: React.ReactElement) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>{ui}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
};

// Web Crypto: sealing needs a real RSA public key; the test swaps the sealing function for a marker.
vi.mock('@aom/shared', async (orig) => ({
  ...(await orig<typeof import('@aom/shared')>()),
  sealProviderKey: async (_k: string, text: string) => `h2.sealed(${text.length})`,
}));

describe('model providers on the computer card', () => {
  it('the owner sees the AI accounts status with a link, and no key, backend or no-Claude setup here', async () => {
    wrap(<ModelProviders w={ws({}, [openai])} canEdit />);
    const block = screen.getByTestId('setup-lives-in-ai');
    expect(within(block).getByTestId('setup-lives-in-ai-link')).toHaveAttribute(
      'href',
      `/settings/ai?computer=${WS}`,
    );
    for (const gone of ['provider-openai', 'provider-edit-openai', 'claude-backends', 'no-claude-callout'])
      expect(screen.queryByTestId(gone)).toBeNull();
    // the status comes from the computer's AI runtimes, the same read AI accounts makes
    await waitFor(() =>
      expect(calls.some((c) => c.url === `/api/workstations/${WS}/ai-runtimes`)).toBe(true),
    );
  });

  it('someone who does not own the computer keeps the read-only list, with no status block', () => {
    wrap(
      <ModelProviders
        w={ws({}, [openai, { ...google, problem: 'The key was refused (401)' }])}
        canEdit={false}
      />,
    );
    expect(within(screen.getByTestId('provider-openai')).getByText('Configured')).toBeInTheDocument();
    expect(screen.getByTestId('provider-models-openai')).toHaveTextContent('GPT-5 mini, GPT-5');
    expect(screen.getByRole('alert')).toHaveTextContent('The key was refused (401)');
    expect(screen.queryByTestId('provider-edit-openai')).toBeNull();
    expect(screen.queryByTestId('provider-remove-openai')).toBeNull();
    expect(screen.queryByTestId('setup-lives-in-ai')).toBeNull();
  });
});

describe('model pickers with direct providers', () => {
  it('the CEO chat model chip offers direct models, marks them conversation only and keeps provider in the choice', async () => {
    const user = userEvent.setup();
    const onMessage = vi.fn();
    wrap(
      <ModelChip
        model={{
          default: { runtime: 'claude-code', model: 'sonnet' },
          thread: null,
          runtimes: ['claude-code', 'direct-model'],
          providers: [openai],
        }}
        messageChoice={null}
        onMessageChoice={onMessage}
      />,
    );
    await user.click(screen.getByTestId('model-chip'));
    expect(screen.getByText('OpenAI (direct)')).toBeInTheDocument();
    // GWP-444: the CEO acts on a direct model through its aom tool; only full power needs Claude Code
    expect(screen.getByTestId('restricted-note')).toHaveTextContent(
      'Acts through Guildwise only; full power needs Claude Code.',
    );
    expect(screen.queryByText(/Conversation only/)).toBeNull();
    await user.click(screen.getByLabelText('GPT-5 mini'));
    await user.click(screen.getByRole('button', { name: 'This message' }));
    await user.click(screen.getByTestId('model-apply'));
    expect(onMessage).toHaveBeenCalledWith({ runtime: 'direct-model', model: 'openai:gpt-5-mini' });
  });

  it('a boardroom can mix providers: seat on OpenAI, seat on Claude, the Chair on Gemini', async () => {
    workstations = [ws({}, [openai, google])];
    const user = userEvent.setup();
    wrap(<NewBoardroomDialog open onOpenChange={() => undefined} />);
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Topic'), 'Launch?');
    await user.click(await within(dialog).findByRole('checkbox', { name: 'Cost Hawk' }));
    await user.click(within(dialog).getByRole('checkbox', { name: 'Security' }));
    await user.click(within(dialog).getByRole('checkbox', { name: 'Ops' }));
    await user.click(within(dialog).getByText(/Model per seat/));
    await user.selectOptions(
      await within(dialog).findByLabelText('Model for Cost Hawk'),
      'direct-model/openai:gpt-5-mini',
    );
    await user.selectOptions(within(dialog).getByLabelText('Model for Security'), 'claude-code/haiku');
    await user.selectOptions(
      within(dialog).getByLabelText('The Chair runs on'),
      'direct-model/google:gemini-2.5-pro',
    );
    await user.click(within(dialog).getByTestId('start-boardroom'));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'POST' && c.url === '/api/board')).toBeTruthy(),
    );
    const body = (calls.find((c) => c.method === 'POST' && c.url === '/api/board') as Call).body;
    expect(body.models).toEqual({ chair: { runtime: 'direct-model', model: 'google:gemini-2.5-pro' } });
    expect(body.cast).toEqual([
      { kind: 'persona', refId: 'optimist', seat: 'Optimist' },
      { kind: 'persona', refId: 'devils-advocate', seat: "Devil's Advocate" },
      { kind: 'persona', refId: 'cost-hawk', model: { runtime: 'direct-model', model: 'openai:gpt-5-mini' } },
      { kind: 'persona', refId: 'security', model: { runtime: 'claude-code', model: 'haiku' } },
      { kind: 'persona', refId: 'ops' },
    ]);
  });

  it('a discovery session can pick the facilitator model', async () => {
    workstations = [ws({}, [openai])];
    const user = userEvent.setup();
    wrap(<NewDiscoveryDialog open onOpenChange={() => undefined} />);
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Title/), 'Idea');
    await user.selectOptions(
      await within(dialog).findByLabelText('Facilitator model (optional)'),
      'direct-model/openai:gpt-5',
    );
    await user.click(within(dialog).getByRole('button', { name: /start|create/i }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'POST' && c.url === '/api/discovery')).toBeTruthy(),
    );
    expect((calls.find((c) => c.url === '/api/discovery') as Call).body.model).toEqual({
      runtime: 'direct-model',
      model: 'openai:gpt-5',
    });
  });
});

describe('card work stays on Claude Code', () => {
  it('the agent pickers do not use the direct model groups', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    const dir = join(__dirname, '..');
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, f.name);
        if (f.isDirectory()) {
          if (f.name !== 'test') walk(p);
        } else if (/\.tsx?$/.test(f.name)) files.push(p);
      }
    };
    walk(dir);
    const users = files.filter((f) => /modelChoicesFor\(/.test(readFileSync(f, 'utf8')));
    // Only the session and chat pickers merge providers; none of them is an agent or role default picker.
    for (const f of users) {
      if (/ModelChip|ModelSelect/.test(f)) continue;
      // The hire form suggests the models of one runtime: it passes no direct providers, so no direct group can appear.
      expect(f).toMatch(/(Agents|HireDialog|HirePackAgentForm|HirePackTeamDialog)\.tsx$/);
      expect(readFileSync(f, 'utf8')).toMatch(
        /modelChoicesFor\(\s*(?:\[effectiveRuntime\]|effectiveRuntimes),\s*\[\],/,
      );
    }
  });
});

describe('private endpoints of a workstation', () => {
  const withEndpoints = (list: string[] | undefined) =>
    ws(
      {
        runtimes: [
          { id: 'claude-code', version: '1', available: true, capabilities: [] },
          {
            id: 'direct-model',
            version: '1',
            available: true,
            capabilities: [],
            providers: [],
            ...(list ? { privateEndpoints: list } : {}),
          },
        ],
      },
      undefined,
    );

  it('is off by default, validates what is typed, and saves the exact entry', async () => {
    wrap(<ModelProviders w={withEndpoints([])} canEdit />);
    const box = within(screen.getByTestId('private-endpoints'));
    expect(box.getByTestId('private-endpoints-empty')).toBeInTheDocument();
    const input = box.getByLabelText('Add host:port');
    const add = box.getByRole('button', { name: 'Add' });
    expect(add).toBeDisabled();
    for (const [bad, why] of [
      ['192.168.*.*:80', /wildcards/],
      ['8.8.8.8:53', /private/],
      ['169.254.169.254:80', /never/],
      ['10.0.0.5', /host:port/],
    ] as const) {
      await userEvent.clear(input);
      await userEvent.type(input, bad);
      expect(box.getByTestId('private-endpoint-problem')).toHaveTextContent(why);
      expect(add).toBeDisabled();
    }
    await userEvent.clear(input);
    await userEvent.type(input, ' 192.168.1.12:11434 ');
    expect(add).toBeEnabled();
    await userEvent.click(add);
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT' && c.url.endsWith('/private-endpoints'))?.body).toEqual({
        endpoints: ['192.168.1.12:11434'],
      }),
    );
  });

  it('lists the entries and removes one', async () => {
    wrap(<ModelProviders w={withEndpoints(['192.168.1.12:11434', 'studio.lan:1234'])} canEdit />);
    await userEvent.click(screen.getByRole('button', { name: 'Remove 192.168.1.12:11434' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT' && c.url.endsWith('/private-endpoints'))?.body).toEqual({
        endpoints: ['studio.lan:1234'],
      }),
    );
  });

  it('is read-only for someone who does not own the workstation, and absent for an older runner', () => {
    const { unmount } = wrap(<ModelProviders w={withEndpoints(['10.0.0.5:80'])} canEdit={false} />);
    expect(screen.getByText('10.0.0.5:80')).toBeInTheDocument();
    expect(screen.queryByLabelText('Add host:port')).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
    unmount();
    wrap(<ModelProviders w={withEndpoints(undefined)} canEdit />);
    expect(screen.queryByTestId('private-endpoints')).toBeNull();
  });
});
