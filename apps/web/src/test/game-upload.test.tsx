import { GAME_UPLOAD_ACCEPT, type GameUploadDto, type GameUploadSummary } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { G_TILE } from '../pages/new-project/game-words.ts';
import { U_DRAFT } from '../pages/new-project/upload-words.ts';
import { NewProject } from '../pages/new-project/NewProject.tsx';

const UPLOAD = '0192f3a0-0000-7000-8000-000000000099';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const summary = (over: Partial<GameUploadSummary> = {}): GameUploadSummary => ({
  root: null,
  games: [{ page: 'index.html', title: 'Farm Memory', viewport: true, canvas: true, engines: [] }],
  files: [
    { path: 'index.html', group: 'page', size: 1000, sha256: 'a' },
    { path: 'cow.png', group: 'picture', size: 1000, sha256: 'b' },
    { path: 'pig.png', group: 'picture', size: 1000, sha256: 'c' },
    { path: 'moo.mp3', group: 'sound', size: 1000, sha256: 'd' },
  ],
  totals: { files: 4, bytes: 4000, expandedBytes: 4000, byGroup: { page: 1, picture: 2, sound: 1 } },
  missing: [],
  external: [],
  saves: true,
  leftOut: [],
  notices: [],
  ...over,
});

const dto = (s: GameUploadSummary = summary()): GameUploadDto => ({
  id: UPLOAD,
  createdAt: '2027-01-01T10:00:00.000Z',
  keptUntil: '2027-01-15T10:00:00.000Z',
  parts: [],
  summary: s,
});

let current: GameUploadDto = dto();
const fetchMock = vi.fn();
const calls = (method: string, part: string) =>
  fetchMock.mock.calls.filter(
    ([u, i]) => ((i as RequestInit)?.method ?? 'GET') === method && String(u).split('?')[0] === part,
  );

beforeEach(() => {
  current = dto();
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
    if (path === '/api/project-plan' && method === 'GET') return new Response(null, { status: 204 });
    if (path === '/api/uploads' && method === 'POST')
      return json(dto(summary({ files: [], games: [] })), 201);
    if (path === `/api/uploads/${UPLOAD}/files`) {
      const name = new URL(url, 'http://x').searchParams.get('name');
      if (name === 'setup.exe')
        return json(
          {
            error: {
              code: 'game_upload_refused',
              message: '"setup.exe" is a program, and programs cannot be uploaded.',
            },
          },
          422,
        );
      return json(current);
    }
    if (path === `/api/uploads/${UPLOAD}` && method === 'GET') return json(current);
    if (path === `/api/uploads/${UPLOAD}` && method === 'DELETE') return new Response(null, { status: 204 });
    if (path === '/api/workstations') return json({ workstations: [] });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(at = '/new') {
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

const file = (name: string, text = 'x') => new File([text], name);

describe('I already have it as a web page', () => {
  it('shows the tile full width on a phone and opens the picker screen', async () => {
    mount();
    const tile = await screen.findByTestId('plan-tile-web-game');
    expect(tile).toHaveTextContent(G_TILE);
    expect(tile.className).toContain('col-span-2');
    expect(tile.className).toContain('sm:col-span-1');
    fireEvent.click(tile);
    const drop = await screen.findByTestId('game-drop');
    expect(within(drop).getByTestId('game-file-input').getAttribute('accept')).toBe(GAME_UPLOAD_ACCEPT);
    // The folder button is hidden on phones by its wrapper. On the button itself "hidden"
    // has the same weight as Button's own inline-flex and loses to it in the built CSS.
    const folder = within(drop).getByTestId('game-choose-folder');
    const wrap = within(drop).getByTestId('game-choose-folder-wrap');
    expect(wrap).toContainElement(folder);
    expect(wrap.className.split(/\s+/)).toEqual(expect.arrayContaining(['hidden', 'sm:flex']));
    expect(wrap.className.split(/\s+/)).not.toContain('inline-flex');
    expect(folder.className.split(/\s+/)).not.toContain('hidden');
    expect(within(drop).getByTestId('game-folder-input').hasAttribute('webkitdirectory')).toBe(true);
  });

  it('sends the files one by one; a refused file shows its sentence and the rest goes on', async () => {
    mount();
    fireEvent.click(await screen.findByTestId('plan-tile-web-game'));
    const input = await screen.findByTestId('game-file-input');
    await userEvent
      .setup({ applyAccept: false })
      .upload(input, [file('index.html', '<title>x</title>'), file('setup.exe'), file('cow.png')]);
    await screen.findByTestId('game-summary');
    const sent = calls('POST', `/api/uploads/${UPLOAD}/files`).map(([u]) =>
      new URL(String(u), 'http://x').searchParams.get('name'),
    );
    expect(sent).toEqual(['index.html', 'setup.exe', 'cow.png']);
    expect(calls('POST', '/api/uploads')).toHaveLength(1);
    expect(calls('POST', '/api/project-plan')).toHaveLength(0);
  });

  it('keeps the refusal sentence on screen when nothing was kept', async () => {
    current = dto(summary({ files: [], games: [] }));
    mount();
    fireEvent.click(await screen.findByTestId('plan-tile-web-game'));
    await userEvent
      .setup({ applyAccept: false })
      .upload(await screen.findByTestId('game-file-input'), [file('setup.exe')]);
    const row = await screen.findByTestId('game-file-row');
    await waitFor(() => expect(row.getAttribute('data-state')).toBe('refused'));
    expect(row).toHaveTextContent('"setup.exe" is a program, and programs cannot be uploaded.');
    expect(await screen.findByTestId('game-try-again')).toBeInTheDocument();
  });

  it('shows Found, Needs a look, Left out and what comes next', async () => {
    current = dto(
      summary({
        notices: [
          { code: 'missing', sentence: '"images/cow.png" is used by index.html but was not in your files.' },
          {
            code: 'external_library',
            sentence: 'Loads Phaser from the internet; we will put it inside the app so it works offline.',
          },
        ],
        leftOut: [
          {
            path: 'save.php',
            reason: 'server_code',
            sentence: '"save.php" is code for a web server.',
            system: false,
          },
          { path: '.DS_Store', reason: 'system', sentence: 'x', system: true },
        ],
      }),
    );
    mount(`/new?upload=${UPLOAD}`);
    const s = await screen.findByTestId('game-summary');
    expect(within(s).getByTestId('game-title')).toHaveTextContent('Farm Memory');
    expect(within(s).getByTestId('game-found')).toHaveTextContent('2 pictures · 1 sound · 1 page · 3.9 KB');
    expect(within(s).getByTestId('game-found')).toHaveTextContent('Remembers progress on the device');
    const look = within(s).getByTestId('game-needs-look');
    expect(look).toHaveTextContent('images/cow.png');
    expect(look).toHaveTextContent('Loads Phaser from the internet');
    const left = within(s).getByTestId('game-left-out');
    expect(left).toHaveTextContent('"save.php" is code for a web server.');
    expect(left).toHaveTextContent('1 system file your computer adds: .DS_Store');
    // the "what comes next" block became the start of the plan; nothing is sent before the person asks
    expect(within(s).getByTestId('upload-start')).toHaveTextContent(U_DRAFT);
    expect(calls('POST', '/api/project-plan')).toHaveLength(0);
  });

  it('hides Needs a look when there is nothing to look at, and Start over deletes the upload', async () => {
    mount(`/new?upload=${UPLOAD}`);
    await screen.findByTestId('game-summary');
    expect(screen.queryByTestId('game-needs-look')).toBeNull();
    expect(screen.queryByTestId('game-left-out')).toBeNull();
    fireEvent.click(screen.getByTestId('game-start-over'));
    await screen.findByTestId('plan-describe');
    expect(calls('DELETE', `/api/uploads/${UPLOAD}`)).toHaveLength(1);
  });
});
