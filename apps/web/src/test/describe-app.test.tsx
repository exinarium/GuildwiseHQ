import {
  APP_DRAFT_EXAMPLES,
  type AppDraftDto,
  checkAppDraft,
  LEAVE_REQUEST_EXAMPLE,
  sampleAppDraft,
} from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DescribeAppButton } from '../components/journeys/DescribeAppButton.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { AppDraftPage } from '../pages/describe-app/AppDraftPage.tsx';
import { DescribeApp } from '../pages/describe-app/DescribeApp.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const PROJECT = ID(5);
const FACTS = {
  workstationId: ID(10),
  computerName: 'Studio',
  formId: ID(11),
  project: { id: PROJECT, name: 'Toy' },
  members: [],
  workflows: [],
};

let role: 'owner' | 'admin' | 'member' = 'owner';
let myRole: 'owner' | 'manager' = 'owner';
let current: AppDraftDto;
const fetchMock = vi.fn();

function dto(over: Partial<AppDraftDto> = {}): AppDraftDto {
  const checked = checkAppDraft(sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS), FACTS, [LEAVE_REQUEST_EXAMPLE]);
  if (!checked.ok) throw new Error(checked.reason);
  return {
    id: ID(1),
    version: 2,
    state: 'ready',
    phase: null,
    failure: null,
    description: LEAVE_REQUEST_EXAMPLE,
    tweaks: [],
    question: null,
    project: { id: PROJECT, name: 'Toy' },
    draft: checked.draft,
    answers: {},
    open: checked.draft.questions,
    choices: { members: [], workflows: [], storage: [{ id: ID(20), name: 'Firm folder' }] },
    opened: { formId: null, journeyId: null },
    live: null,
    computer: { id: ID(10), name: 'Studio' },
    computers: [{ id: ID(10), name: 'Studio' }],
    offlineSince: null,
    updatedAt: new Date(0).toISOString(),
    ...over,
  };
}

beforeEach(() => {
  role = 'owner';
  myRole = 'owner';
  current = dto();
  fetchMock.mockReset().mockImplementation(async (url: string) => {
    const path = url.split('?')[0] as string;
    if (path === '/api/auth/me')
      return json({
        user: { id: 'u1', email: 'a@b.test', displayName: 'A', role: 'member' },
        isAdmin: false,
        orgs: [{ id: 'o1', name: 'Acme', status: 'active', role }],
        activeOrg: { id: 'o1', name: 'Acme', status: 'active', role, mode: 'dev' },
        visibleProjectIds: [],
      });
    if (path === '/api/projects')
      return json({
        projects: [
          {
            id: PROJECT,
            orgId: ID(30),
            key: 'TOY',
            name: 'Toy',
            workflowKey: 'code',
            branchPrefix: 'aom',
            status: 'active',
            myRole,
          },
        ],
      });
    if (path === `/api/app-drafts/${ID(1)}`) return json(current);
    if (path === '/api/app-drafts')
      return json({
        items: [{ id: ID(1), name: 'Leave requests', state: 'ready', updatedAt: new Date(0).toISOString() }],
      });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(ui: React.ReactNode, path = '/') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/" element={ui} />
            <Route path="/apps/describe" element={<DescribeApp />} />
            <Route path="/apps/describe/:id" element={<AppDraftPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('Describe an app button', () => {
  it('shows for an Owner who owns a project', async () => {
    mount(<DescribeAppButton />);
    expect(await screen.findByTestId('describe-app')).toBeTruthy();
  });
  it('is hidden for a Member', async () => {
    role = 'member';
    mount(<DescribeAppButton />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId('describe-app')).toBeNull();
  });
  it('is hidden for an Admin who owns no project', async () => {
    role = 'admin';
    myRole = 'manager';
    mount(<DescribeAppButton />);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId('describe-app')).toBeNull();
  });
});

describe('What should the app do?', () => {
  it('shows the field, the three examples that fill it, the template button and the note', async () => {
    mount(<div />, '/apps/describe');
    expect(await screen.findByText('What should the app do?')).toBeTruthy();
    expect(screen.getByLabelText('Your idea')).toBeTruthy();
    expect(screen.getByTestId('describe-note').textContent).toContain('asks before it guesses');
    expect(screen.getByRole('button', { name: 'Start from a template' })).toBeTruthy();
    const draftBtn = screen.getByRole('button', { name: 'Draft the app' }) as HTMLButtonElement;
    expect(draftBtn.disabled).toBe(true);
    for (const ex of APP_DRAFT_EXAMPLES) {
      await userEvent.click(screen.getByRole('button', { name: ex.label }));
      expect((screen.getByLabelText('Your idea') as HTMLTextAreaElement).value).toBe(ex.text);
    }
    expect(draftBtn.disabled).toBe(false);
  });
});

describe('the draft page', () => {
  it('shows the header, the panels, the question and the limits, and keeps Make it live disabled', async () => {
    mount(<div />, `/apps/describe/${ID(1)}`);
    expect(await screen.findByText('Draft: Leave requests')).toBeTruthy();
    expect(screen.getByText('Generated from your description. Nothing is live yet.')).toBeTruthy();
    expect(screen.getByText('Needs your answer')).toBeTruthy();
    expect(screen.getAllByText('Guildwise cannot do this part yet').length).toBeGreaterThan(0);
    for (const t of ['The form', 'The journey steps', 'Who does what', 'Cards and screens'])
      expect(screen.getByText(t)).toBeTruthy();
    expect(screen.queryByText(/data table/i)).toBeNull();
    expect((screen.getByTestId('make-live') as HTMLButtonElement).disabled).toBe(true);
  });

  it('says before the press that Make it live publishes the form', async () => {
    mount(<div />, `/apps/describe/${ID(1)}`);
    const note = await screen.findByTestId('make-live-note');
    expect(note.textContent).toContain('publishes the form');
    expect(note.textContent).toContain('link people can open');
  });

  it('shows the full web address of a web hook step', async () => {
    const base = dto({ open: [] });
    const url = 'https://hooks.example.com/leave?team=hr';
    const draft = {
      ...base.draft!,
      journey: {
        ...base.draft!.journey,
        steps: [...base.draft!.journey.steps, { id: 'hook1', kind: 'webhook_call', label: 'Tell HR', url }],
      },
    } as unknown as AppDraftDto['draft'];
    current = { ...base, draft };
    mount(<div />, `/apps/describe/${ID(1)}`);
    const el = await screen.findByTestId('step-url-hook1');
    expect(el.textContent).toContain(url);
  });

  it('enables Make it live when nothing is open', async () => {
    current = dto({ open: [] });
    mount(<div />, `/apps/describe/${ID(1)}`);
    await screen.findByText('Draft: Leave requests');
    await waitFor(() => expect((screen.getByTestId('make-live') as HTMLButtonElement).disabled).toBe(false));
  });

  it.each([
    ['drafting', { state: 'drafting' as const, phase: 'sent' as const }, 'state-drafting'],
    ['offline', { state: 'failed' as const, failure: 'offline' as const }, 'state-failed-offline'],
    ['signed out', { state: 'failed' as const, failure: 'signed_out' as const }, 'state-failed-signed_out'],
    [
      'unusable answer',
      { state: 'failed' as const, failure: 'bad_output' as const },
      'state-failed-bad_output',
    ],
  ])('shows its own message when %s', async (_n, over, testId) => {
    current = dto(over);
    mount(<div />, `/apps/describe/${ID(1)}`);
    expect(await screen.findByTestId(testId)).toBeTruthy();
    if (over.state === 'failed') expect(screen.getByTestId('try-again')).toBeTruthy();
  });

  it('shows the live set with a way to start a run', async () => {
    current = dto({ state: 'live', open: [], live: { formId: ID(2), journeyId: ID(3), publicUrl: null } });
    mount(<div />, `/apps/describe/${ID(1)}`);
    expect(await screen.findByTestId('state-live')).toBeTruthy();
    expect(screen.getByTestId('start-run')).toBeTruthy();
    expect(screen.getByText('Leave requests')).toBeTruthy();
    expect(screen.queryByText(/Nothing is live yet/)).toBeNull();
    expect(screen.queryByText(/^Draft:/)).toBeNull();
    expect(screen.queryByTestId('make-live')).toBeNull();
  });

  it('shows the public link of the form after Make it live, with a copy button', async () => {
    const url = 'https://hq.example.com/f/AbCdEfGhIjKlMnOpQrStUv';
    current = dto({ state: 'live', open: [], live: { formId: ID(2), journeyId: ID(3), publicUrl: url } });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    mount(<div />, `/apps/describe/${ID(1)}`);
    const link = await screen.findByTestId('public-link');
    expect(link.textContent).toContain(url);
    await userEvent.click(screen.getByTestId('copy-public-link'));
    expect(writeText).toHaveBeenCalledWith(url);
    expect(screen.getByText('Copied')).toBeTruthy();
  });

  it('shows an answered question with its choice and Change, which asks again', async () => {
    const base = dto();
    const storage = base.draft?.questions.find((x) => x.kind === 'storage');
    if (!storage) throw new Error('no storage question');
    current = dto({
      answers: { [storage.key]: { kind: 'storage', connectionId: ID(20) } },
      open: base.open.filter((x) => x.key !== storage.key),
    });
    mount(<div />, `/apps/describe/${ID(1)}`);
    const row = await screen.findByTestId(`answered-${storage.key}`);
    expect(row.textContent).toContain('Firm folder');
    await userEvent.click(screen.getByTestId(`change-${storage.key}`));
    expect(await screen.findByLabelText(storage.text)).toBeTruthy();
  });

  it('shows the server message at Try again when the retry is refused', async () => {
    current = dto({ state: 'failed', failure: 'bad_output' });
    const base = fetchMock.getMockImplementation() as (u: string, i?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (u: string, i?: RequestInit) =>
      u.includes('/retry')
        ? json({ error: { code: 'x', message: 'No computer of yours is online' } }, 409)
        : base(u, i),
    );
    mount(<div />, `/apps/describe/${ID(1)}`);
    await userEvent.click(await screen.findByTestId('try-again'));
    expect((await screen.findByTestId('retry-error')).textContent).toContain('No computer');
  });

  it('shows readable names for field types and step kinds, not code words', async () => {
    mount(<div />, `/apps/describe/${ID(1)}`);
    await screen.findByText('Draft: Leave requests');
    expect(screen.getAllByText('Approval').length).toBeGreaterThan(0);
    expect(screen.queryByText('short_text')).toBeNull();
    expect(screen.queryByText('long_text')).toBeNull();
    expect(screen.queryByText('gate')).toBeNull();
  });

  it('links the storage question to the storage tab of the organisation settings', async () => {
    current = dto({ choices: { members: [], workflows: [], storage: [] } });
    mount(<div />, `/apps/describe/${ID(1)}`);
    const link = await screen.findByRole('link', { name: 'Storage' });
    expect(link.getAttribute('href')).toBe('/settings/org?tab=storage');
  });

  it('shows why an answer was refused', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const path = url.split('?')[0] as string;
      if (path === `/api/app-drafts/${ID(1)}`) return json(current);
      if (path === `/api/app-drafts/${ID(1)}/answer`)
        return json({ error: { code: 'bad', message: 'No such person' } }, 422);
      return json({});
    });
    mount(<div />, `/apps/describe/${ID(1)}`);
    const sel = (await screen.findAllByRole('combobox'))[0] as HTMLSelectElement;
    await userEvent.selectOptions(sel, 'admin');
    expect(await screen.findByText(/That answer was not accepted/)).toBeTruthy();
  });

  it('discards a draft after a confirmation, also one that failed', async () => {
    current = dto({ state: 'failed', failure: 'bad_output', draft: null, open: [] });
    mount(<div />, `/apps/describe/${ID(1)}`);
    await userEvent.click(await screen.findByTestId('discard'));
    await userEvent.click(await screen.findByTestId('discard-confirm'));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some((c) => c[0] === `/api/app-drafts/${ID(1)}` && c[1]?.method === 'DELETE'),
      ).toBe(true),
    );
  });
});
