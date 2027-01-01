import type { GameUploadDto, GameUploadSummary, PlanDraftDto, ProjectPlan } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import * as GAME_WORDS from '../pages/new-project/game-words.ts';
import { NewProject } from '../pages/new-project/NewProject.tsx';
import * as UPLOAD_WORDS from '../pages/new-project/upload-words.ts';

const UPLOAD = '0192f3a0-0000-7000-8000-0000000000a1';
const WS = '0192f3a0-0000-7000-8000-0000000000a2';
const DRAFT = '0192f3a0-0000-7000-8000-0000000000a3';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const game = (page: string, title: string) => ({ page, title, viewport: true, canvas: true, engines: [] });
const summary = (games: GameUploadSummary['games']): GameUploadSummary => ({
  root: null,
  games,
  files: [{ path: 'index.html', group: 'page', size: 10, sha256: 'a' }],
  totals: { files: 1, bytes: 10, expandedBytes: 10, byGroup: { page: 1 } },
  missing: [],
  external: [],
  saves: false,
  leftOut: [],
  notices: [],
});
const dto = (s: GameUploadSummary): GameUploadDto => ({
  id: UPLOAD,
  createdAt: '2027-01-01T10:00:00.000Z',
  keptUntil: '2027-01-15T10:00:00.000Z',
  parts: [],
  summary: s,
});

const plan = (ageBand: string | null, kind: 'local' | 'new' = 'local'): ProjectPlan =>
  ({
    version: 1,
    name: 'Farm Memory',
    key: 'FARM',
    builtWith: { pick: { id: 'web-game', reason: 'x' }, alternatives: [], chosen: 'web-game' },
    repository:
      kind === 'local'
        ? { kind: 'local', name: 'farm-memory' }
        : { kind: 'new', owner: null, name: 'farm-memory' },
    crew: { preset: 'product', reason: 'x' },
    tools: [],
    runsOn: { workstationId: WS },
    firstCards: [{ title: 'Put the game in an app shell', description: '' }],
    upload: { uploadId: UPLOAD, game: null, ageBand },
  }) as ProjectPlan;

const draft = (p: ProjectPlan): PlanDraftDto => ({
  id: DRAFT,
  version: 3,
  state: 'ready',
  phase: null,
  source: { kind: 'upload', uploadId: UPLOAD, shape: 'one_app', game: null },
  exchanges: [],
  question: null,
  plan: p,
  failure: null,
  computer: { id: WS, name: 'Pat laptop' },
  computers: [{ id: WS, name: 'Pat laptop' }],
  repoOwner: null,
  offlineSince: null,
  projectId: null,
  updatedAt: '2027-01-01T10:00:00.000Z',
});

let games: GameUploadSummary['games'] = [game('index.html', 'Farm Memory')];
let current: PlanDraftDto | null = null;
const fetchMock = vi.fn();
const bodies = (method: string, path: string) =>
  fetchMock.mock.calls
    .filter(([u, i]) => ((i as RequestInit)?.method ?? 'GET') === method && String(u).split('?')[0] === path)
    .map(([, i]) => JSON.parse(String((i as RequestInit).body)));

beforeEach(() => {
  games = [game('index.html', 'Farm Memory')];
  current = null;
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0] as string;
    const method = init?.method ?? 'GET';
    if (path === '/api/auth/me')
      return json({
        user: { id: 'u1', email: 'a@b.test', displayName: 'A', role: 'member' },
        isAdmin: false,
        orgs: [{ id: 'o1', name: 'Acme', status: 'active', role: 'owner' }],
        activeOrg: { id: 'o1', name: 'Acme', status: 'active', role: 'owner', mode: 'dev' },
        visibleProjectIds: [],
      });
    if (path === '/api/project-plan' && method === 'GET')
      return current ? json(current) : new Response(null, { status: 204 });
    if (path === '/api/project-plan' && method === 'POST') {
      current = { ...draft(plan(null)), state: 'drafting', plan: null };
      return json(current);
    }
    if (path === '/api/project-plan' && method === 'PUT') {
      const b = JSON.parse(String(init?.body));
      current = { ...draft(b.plan), version: (current?.version ?? 3) + 1 };
      return json(current);
    }
    if (path === '/api/project-plan/start' && method === 'POST')
      return json({ error: { code: 'upload_changed', message: 'server words' } }, 409);
    if (path === `/api/uploads/${UPLOAD}` && method === 'GET') return json(dto(summary(games)));
    if (path === '/api/workstations') return json({ workstations: [] });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(at: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[at]}>
          <NewProject />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const BANNED = /\b(git|github repo|repositor(y|ies)|commits?|branch(es)?|push(es|ed)?)\b/i;

describe('starting a project from a game (S3 and the plan)', () => {
  it('one game: Draft the plan sends only the upload source, with the person’s sentence', async () => {
    mount(`/new?upload=${UPLOAD}`);
    await screen.findByTestId('upload-start');
    expect(screen.queryByTestId('upload-shape')).toBeNull();
    fireEvent.change(screen.getByTestId('upload-text'), { target: { value: 'For my niece' } });
    fireEvent.click(screen.getByTestId('upload-draft'));
    await waitFor(() => expect(bodies('POST', '/api/project-plan')).toHaveLength(1));
    expect(bodies('POST', '/api/project-plan')[0]).toEqual({
      source: { kind: 'upload', uploadId: UPLOAD, shape: 'one_app', game: null, text: 'For my niece' },
    });
    // the upload query is cleared, so the draft shows
    await screen.findByText(/drafting/i);
  });

  it('two games: nothing is sent before the choice; "Start 2 projects" plans the first game', async () => {
    games = [game('farm/index.html', 'Farm'), game('space/index.html', 'Space')];
    mount(`/new?upload=${UPLOAD}`);
    await screen.findByTestId('upload-shape');
    expect(screen.getByTestId('upload-start')).toHaveTextContent('Start 2 projects');
    expect(screen.getByTestId('upload-start')).toHaveTextContent('It is one app');
    expect(screen.getByTestId('upload-draft')).toBeDisabled();
    fireEvent.click(screen.getByTestId('upload-shape-per_game'));
    fireEvent.click(screen.getByTestId('upload-draft'));
    await waitFor(() => expect(bodies('POST', '/api/project-plan')).toHaveLength(1));
    expect(bodies('POST', '/api/project-plan')[0].source).toMatchObject({ shape: 'per_game', game: 0 });
  });

  it('two games: "It is one app" plans every file as one', async () => {
    games = [game('farm/index.html', 'Farm'), game('space/index.html', 'Space')];
    mount(`/new?upload=${UPLOAD}`);
    fireEvent.click(await screen.findByTestId('upload-shape-one_app'));
    fireEvent.click(screen.getByTestId('upload-draft'));
    await waitFor(() => expect(bodies('POST', '/api/project-plan')).toHaveLength(1));
    expect(bodies('POST', '/api/project-plan')[0].source).toMatchObject({ shape: 'one_app', game: null });
  });

  it('the next game of "one project per game" is sent at once from its link', async () => {
    games = [game('farm/index.html', 'Farm'), game('space/index.html', 'Space')];
    mount(`/new?upload=${UPLOAD}&game=1`);
    await waitFor(() => expect(bodies('POST', '/api/project-plan')).toHaveLength(1));
    expect(bodies('POST', '/api/project-plan')[0].source).toEqual({
      kind: 'upload',
      uploadId: UPLOAD,
      shape: 'per_game',
      game: 1,
    });
  });

  it('with no start page there is no button', async () => {
    games = [];
    mount(`/new?upload=${UPLOAD}`);
    expect(await screen.findByTestId('upload-no-page')).toHaveTextContent('index.html');
    expect(screen.queryByTestId('upload-draft')).toBeNull();
  });

  it('the plan: kept on this computer by default, Start waits for the age, GitHub is private', async () => {
    current = draft(plan(null));
    mount('/new');
    const view = await screen.findByTestId('upload-plan');
    expect(screen.getByTestId('upload-kept-local')).toBeChecked();
    expect(view).toHaveTextContent('On Pat laptop');
    expect(view).toHaveTextContent('In your private GitHub');
    expect(screen.getByTestId('plan-start')).toBeDisabled();
    fireEvent.click(screen.getByTestId('upload-age-6_8'));
    await waitFor(() => expect(bodies('PUT', '/api/project-plan')).toHaveLength(1));
    expect(bodies('PUT', '/api/project-plan')[0].plan.upload.ageBand).toBe('6_8');
    await waitFor(() => expect(screen.getByTestId('plan-start')).toBeEnabled());
    fireEvent.click(screen.getByTestId('upload-kept-new'));
    await waitFor(() => expect(bodies('PUT', '/api/project-plan')).toHaveLength(2));
    expect(bodies('PUT', '/api/project-plan')[1].plan.repository.kind).toBe('new');
    for (const text of [view.textContent ?? '']) expect(text).not.toMatch(BANNED);
  });

  it('a changed upload at Start is told in plain words', async () => {
    current = draft(plan('6_8'));
    mount('/new');
    fireEvent.click(await screen.findByTestId('plan-start'));
    expect(await screen.findByTestId('upload-plan-error')).toHaveTextContent(
      'Your game files changed since they were checked. Nothing was created. Check your game again.',
    );
  });
});

describe('the words of this flow', () => {
  const all = (mod: Record<string, unknown>): string[] =>
    Object.values(mod).flatMap((v) =>
      typeof v === 'string'
        ? [v]
        : typeof v === 'function'
          ? [String((v as (...a: unknown[]) => unknown)(2, 3, 'Farm'))]
          : v && typeof v === 'object'
            ? Object.values(v).flatMap((x) => (typeof x === 'string' ? [x] : Array.isArray(x) ? x : []))
            : [],
    );
  it('never speak of git, repositories, commits, branches or pushes', () => {
    for (const t of [...all(UPLOAD_WORDS), ...all(GAME_WORDS)]) expect(t, t).not.toMatch(BANNED);
  });
});
