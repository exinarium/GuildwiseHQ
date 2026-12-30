import type { FormStartDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FormStartPanel, formStartSummary } from '../components/forms/FormStartPanel.tsx';
import { ToastProvider } from '../components/ui.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const FORM = ID(1);
const JOURNEY = ID(2);
const PROJECT = ID(3);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let current: FormStartDto;
const calls: Array<{ method: string; path: string; body: unknown }> = [];
const none = (over: Partial<FormStartDto> = {}): FormStartDto => ({
  target: { kind: 'none' },
  setBy: null,
  setAt: null,
  canChange: true,
  limitPerHour: 30,
  held: [],
  ...over,
});

beforeEach(() => {
  current = none();
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0] as string;
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      if (path === `/api/forms/${FORM}/start-target` && method === 'PUT') {
        current = none({
          target: { kind: 'journey', journeyId: JOURNEY, journeyName: 'Leave', projectId: PROJECT },
          setBy: { userId: ID(9), name: 'Ann' },
          setAt: '2026-12-30T10:00:00.000Z',
        });
        return json(current);
      }
      if (path === `/api/forms/${FORM}/start-target`) return json(current);
      if (path === `/api/forms/${FORM}/held-starts/start`) {
        current = { ...current, held: [] };
        return json(current);
      }
      if (path === '/api/journeys')
        return json({
          items: [
            {
              id: JOURNEY,
              projectId: PROJECT,
              name: 'Leave',
              recordType: 'client',
              version: 1,
              stepCount: 2,
              running: 0,
              updatedAt: null,
            },
          ],
        });
      if (path === '/api/projects') return json({ projects: [] });
      return json({});
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const mount = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <FormStartPanel formId={FORM} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );

describe('FormStartPanel', () => {
  it('an existing form shows "Only keep the answers" with the three choices', async () => {
    mount();
    expect(await screen.findByTestId('form-start-summary')).toBeTruthy();
    expect(screen.getByTestId('form-start-summary').textContent).toContain('Only keep the answers');
    expect((screen.getByTestId('form-start-none') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId('form-start-journey')).toBeTruthy();
    expect(screen.getByTestId('form-start-workflow')).toBeTruthy();
  });

  it('choosing a journey saves it and shows which journey the form starts', async () => {
    mount();
    await userEvent.click(await screen.findByTestId('form-start-journey'));
    await userEvent.selectOptions(await screen.findByLabelText('Journey'), JOURNEY);
    await userEvent.click(screen.getByTestId('form-start-save'));
    await waitFor(() =>
      expect(screen.getByTestId('form-start-summary').textContent).toContain('Starts the journey Leave'),
    );
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ kind: 'journey', journeyId: JOURNEY });
  });

  it('is read-only without the right to change it', async () => {
    current = none({ canChange: false });
    mount();
    expect(await screen.findByTestId('form-start-readonly')).toBeTruthy();
    expect(screen.queryByTestId('form-start-save')).toBeNull();
  });

  it('shows held submissions with Start them now', async () => {
    current = none({ held: [{ cause: 'limit', count: 3 }] });
    mount();
    expect((await screen.findByTestId('form-start-held')).textContent).toContain('3 submissions are waiting');
    await userEvent.click(screen.getByTestId('form-start-held-start'));
    await waitFor(() => expect(screen.queryByTestId('form-start-held')).toBeNull());
  });

  it('summarises a workflow target', () => {
    expect(
      formStartSummary(
        none({
          target: {
            kind: 'workflow',
            projectId: PROJECT,
            projectName: 'Toy',
            workflowKey: 'code',
            cardType: 'feature',
          },
        }),
      ),
    ).toBe('Makes a card in Toy (code)');
  });
});
