import type { WorkstationDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { hasNoClaudeAccount, NoClaudeSetup } from '../components/workstations/NoClaudeSetup.tsx';

const keyCalls: unknown[] = [];
vi.mock('../api/queries/providers.ts', () => ({
  useSetProviderKey: () => ({
    isPending: false,
    error: null,
    mutate: (v: unknown, o?: { onSuccess?: () => void }) => {
      keyCalls.push(v);
      o?.onSuccess?.();
    },
  }),
}));
vi.mock('../lib/secure.ts', () => ({ canSealHere: () => true }));

const WS = '0192f3a0-0000-7000-8000-0000000000c2';
const claude = (login: 'ok' | 'none' | 'expired') => ({
  id: 'claude-code',
  version: '2',
  available: login === 'ok',
  capabilities: [],
  accounts: [{ key: 'main', main: true, source: 'default', login, usage: 'ok' }],
});
const ws = (login: 'ok' | 'none' | 'expired', modelOverride: unknown = null) =>
  ({
    id: WS,
    name: 'Devbox',
    mode: 'full',
    connected: true,
    runtimes: [claude(login)],
    modelOverride,
  }) as unknown as WorkstationDto;

const wrap = (ui: ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );

const calls: Array<{ url: string; body: unknown }> = [];
afterEach(() => {
  calls.length = 0;
  keyCalls.length = 0;
  vi.unstubAllGlobals();
});

describe('hasNoClaudeAccount', () => {
  it('is true only when no Claude account can run', () => {
    expect(hasNoClaudeAccount(ws('none'))).toBe(true);
    expect(hasNoClaudeAccount(ws('expired'))).toBe(true);
    expect(hasNoClaudeAccount(ws('ok'))).toBe(false);
    expect(hasNoClaudeAccount({ ...ws('none'), runtimes: [] } as WorkstationDto)).toBe(false);
  });
});

describe('NoClaudeSetup', () => {
  it('shows the callout only with no Claude account and no override', () => {
    const { unmount } = wrap(<NoClaudeSetup w={ws('none')} canEdit />);
    expect(screen.getByTestId('no-claude-callout')).toBeTruthy();
    unmount();
    const a = wrap(<NoClaudeSetup w={ws('ok')} canEdit />);
    expect(screen.queryByTestId('no-claude-callout')).toBeNull();
    a.unmount();
    wrap(<NoClaudeSetup w={ws('none', { backend: 'gateway', model: 'm' })} canEdit />);
    expect(screen.queryByTestId('no-claude-callout')).toBeNull();
  });

  it('a local model server with no key: one step stores the gateway and turns the switch on', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') !== 'GET')
          calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );
    wrap(<NoClaudeSetup w={ws('none')} canEdit />);
    await userEvent.click(screen.getByTestId('no-claude-open'));
    const save = screen.getByTestId('no-claude-save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await userEvent.type(screen.getByTestId('no-claude-models-gateway'), 'qwen3-coder');
    expect(save.disabled).toBe(false);
    await userEvent.click(save);
    await waitFor(() => expect(calls.length).toBe(1));
    expect(keyCalls[0]).toMatchObject({ provider: 'gateway', models: ['qwen3-coder'] });
    expect(calls[0]?.url).toContain(`/workstations/${WS}/model-override`);
    expect(calls[0]?.body).toEqual({
      override: { backend: 'gateway', model: 'qwen3-coder' },
      allowUnreported: true,
    });
  });

  it('asks which AI the team should use', async () => {
    wrap(<NoClaudeSetup w={ws('none')} canEdit />);
    await userEvent.click(screen.getByTestId('no-claude-open'));
    const dialog = screen.getByTestId('no-claude-dialog');
    expect(dialog).toHaveTextContent('Which AI should your team use?');
    expect(dialog).not.toHaveTextContent(/your agents/);
  });

  it('an API-key provider needs the key', async () => {
    wrap(<NoClaudeSetup w={ws('none')} canEdit />);
    await userEvent.click(screen.getByTestId('no-claude-open'));
    await userEvent.click(screen.getByTestId('no-claude-choice-api-key'));
    await userEvent.type(screen.getByTestId('no-claude-models-gateway'), 'm');
    expect((screen.getByTestId('no-claude-save') as HTMLButtonElement).disabled).toBe(true);
  });
});
