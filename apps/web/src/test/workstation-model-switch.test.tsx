import type { WorkstationDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import {
  ModelOverrideBadge,
  WorkstationModelSwitch,
} from '../components/workstations/WorkstationModelSwitch.tsx';

const WS = '0192f3a0-0000-7000-8000-0000000000c1';
const backends = [
  { id: 'gateway', label: 'Gateway', models: ['qwen3-coder', 'other'], detail: 'http://localhost:8080' },
] as never;
const ws = (modelOverride: unknown = null) =>
  ({ id: WS, name: 'Desktop', mode: 'full', runtimes: [], modelOverride }) as unknown as WorkstationDto;

const wrap = (ui: ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );

const calls: Array<{ url: string; body: unknown }> = [];
afterEach(() => {
  calls.length = 0;
  vi.unstubAllGlobals();
});
const stubFetch = () =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') !== 'GET')
        calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );

describe('WorkstationModelSwitch', () => {
  it('off: turning it on sends the chosen backend and model', async () => {
    stubFetch();
    wrap(<WorkstationModelSwitch w={ws()} backends={backends} canEdit />);
    await userEvent.selectOptions(screen.getByTestId('ws-model-switch-model'), 'other');
    await userEvent.click(screen.getByTestId('ws-model-switch-save'));
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]?.url).toContain(`/workstations/${WS}/model-override`);
    expect(calls[0]?.body).toEqual({ override: { backend: 'gateway', model: 'other' } });
  });

  it('on: says what it uses and turning it off sends null', async () => {
    stubFetch();
    wrap(
      <WorkstationModelSwitch
        w={ws({ backend: 'gateway', model: 'qwen3-coder' })}
        backends={backends}
        canEdit
      />,
    );
    expect(screen.getByTestId('ws-model-switch-on').textContent).toMatch(/qwen3-coder/);
    expect(screen.getByTestId('ws-model-switch-on').textContent).toMatch(/own model is kept/);
    await userEvent.click(screen.getByTestId('ws-model-switch-off'));
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]?.body).toEqual({ override: null });
  });

  it('off: says the CEO (Ada when no name is set) runs restricted and DevOps works on a gateway or on Bedrock', () => {
    wrap(<WorkstationModelSwitch w={ws()} backends={backends} canEdit />);
    const text = document.body.textContent ?? '';
    expect(text).toContain('On it, Ada runs restricted');
    expect(text).toContain('DevOps works on a gateway, on Bedrock or on Vertex AI');
    expect(text).not.toContain('not on Bedrock');
  });

  it('asks for a backend first when none is set up', () => {
    wrap(<WorkstationModelSwitch w={ws()} backends={[] as never} canEdit />);
    expect(screen.getByTestId('ws-model-switch-none')).toBeTruthy();
  });

  it('the badge names the backend and model', () => {
    wrap(<ModelOverrideBadge label="Gateway / qwen3-coder" testId="agent-workstation-override" />);
    expect(screen.getByTestId('agent-workstation-override').textContent).toBe(
      'Computer override: Gateway / qwen3-coder',
    );
  });
});
