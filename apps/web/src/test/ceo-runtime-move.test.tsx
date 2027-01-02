import { agentPlacementProblem, CEO_EFFECTIVE_PERMISSIONS } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type MovableAgent, MoveAgentDialog } from '../components/agents/MoveAgentDialog.tsx';

/**
 * The CEO moves to another runtime (it is never hired in the hire dialog or sheet): the move dialog asks the shared rule, so the
 * CEO may pick opencode, the Gemini CLI, Codex and every Claude Code backend, and a refusal shows the guarantee it lacks.
 */
const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const WS = ID(11);
const runtime = (id: string) => ({ id, version: '1', available: true, capabilities: ['shell'] });
const targets = {
  current: { id: ID(10), name: 'Old', state: 'unpaired' },
  workstations: [
    {
      id: WS,
      name: 'Desk',
      ownerUserId: ID(1),
      ownerName: 'Olga',
      mine: true,
      connected: true,
      runtimes: ['claude-code', 'opencode', 'gemini', 'codex'].map(runtime),
    },
  ],
};
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) =>
    url.includes('/move-targets') ? json(targets) : json({}),
  );
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const agentOf = (roleKey: string): MovableAgent => ({
  id: ID(100),
  name: 'Ada',
  status: 'active',
  runtime: 'claude-code',
  model: 'sonnet',
  isDevops: false,
  roleKey,
});

function renderDialog(agent: MovableAgent) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <MoveAgentDialog agent={agent} onClose={() => {}} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('moving the CEO to another runtime', () => {
  it('lets the CEO pick opencode, the Gemini CLI, Codex and the Claude Code backends', async () => {
    const user = userEvent.setup();
    renderDialog(agentOf('ceo'));
    await screen.findByRole('option', { name: 'opencode' });
    const select = screen.getByLabelText('Runtime');
    for (const rt of ['opencode', 'gemini', 'codex', 'claude-code']) {
      await user.selectOptions(select, rt);
      expect(screen.queryByTestId('move-runtime-problem'), rt).toBeNull();
      expect(screen.getByRole('button', { name: 'Move' })).toBeEnabled();
    }
    for (const model of ['gateway:qwen3-coder', 'bedrock:us.anthropic.claude', 'vertex:claude-x@1']) {
      const input = screen.getByLabelText('Model');
      await user.clear(input);
      await user.type(input, model);
      expect(screen.queryByTestId('move-runtime-problem'), model).toBeNull();
    }
  });

  it("shows the shared rule's guarantee-naming text where the CEO is refused", () => {
    // the only CEO refusal left: Codex in its own sandbox cannot limit the shell to aom (the dialog shows this same text)
    const text = agentPlacementProblem(
      'codex',
      undefined,
      { roleKey: 'ceo', permissions: CEO_EFFECTIVE_PERMISSIONS },
      { harness: false },
    );
    expect(text).toContain('a shell limited to aom is not available');
    expect(text).toContain('the CEO cannot run on');
  });

  it('leaves other roles to the server, as before', async () => {
    const user = userEvent.setup();
    renderDialog(agentOf('builder'));
    await screen.findByRole('option', { name: 'codex' });
    await user.selectOptions(screen.getByLabelText('Runtime'), 'codex');
    expect(screen.queryByTestId('move-runtime-problem')).toBeNull();
  });
});
