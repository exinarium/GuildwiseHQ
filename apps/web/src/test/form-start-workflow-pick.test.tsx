import type { FormStartDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FormStartPanel } from '../components/forms/FormStartPanel.tsx';
import { ToastProvider } from '../components/ui.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const FORM = ID(1);
const PROJECT = ID(3);

vi.mock('../api/queries/projects.ts', () => ({
  useProjects: () => ({
    data: [
      { id: ID(3), name: 'Toy', status: 'active', workflowKey: 'code', myRole: 'owner' },
      { id: ID(5), name: 'Not mine', status: 'active', workflowKey: 'code', myRole: 'manager' },
    ],
  }),
}));
vi.mock('../api/queries/project-workflows.ts', () => ({
  useProjectWorkflows: (projectId: string | undefined) => ({
    data: projectId
      ? {
          enabled: [
            { workflowKey: 'code', name: 'Code', cardTypes: ['feature'] },
            { workflowKey: 'intake', name: 'Client intake', cardTypes: ['enquiry', 'complaint'] },
          ],
          available: [],
          canEdit: true,
        }
      : undefined,
  }),
}));

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const dto: FormStartDto = {
  target: { kind: 'none' },
  setBy: null,
  setAt: null,
  canChange: true,
  limitPerHour: 30,
  held: [],
};
const puts: unknown[] = [];

beforeEach(() => {
  puts.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0] as string;
      if (path === `/api/forms/${FORM}/start-target` && init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)));
        return json(dto);
      }
      if (path === `/api/forms/${FORM}/start-target`) return json(dto);
      if (path === '/api/journeys') return json({ items: [] });
      return json({});
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Start a workflow: project, workflow and card type pickers', () => {
  it('picks an enabled workflow of the project and a card type, and saves them', async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <MemoryRouter>
            <FormStartPanel formId={FORM} />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByTestId('form-start-workflow'));
    expect(screen.getByLabelText('Project').textContent).not.toContain('Not mine');
    await userEvent.selectOptions(screen.getByLabelText('Project'), PROJECT);
    // the project's main workflow comes first; it has one card type, so no card type picker
    expect((screen.getByLabelText('Workflow') as HTMLSelectElement).value).toBe('code');
    expect(screen.queryByTestId('form-start-card-type-pick')).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText('Workflow'), 'intake');
    expect(screen.getByLabelText('Card type').textContent).toContain('Enquiry');
    await userEvent.selectOptions(screen.getByLabelText('Card type'), 'complaint');
    await userEvent.click(screen.getByTestId('form-start-save'));
    await waitFor(() =>
      expect(puts).toEqual([
        { kind: 'workflow', projectId: PROJECT, workflowKey: 'intake', cardType: 'complaint' },
      ]),
    );
  });
});
