import type { GameFilesCompare, GameFilesDto, GameUploadDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { GameFilesPart } from '../pages/project/GameFilesPart.tsx';
import * as WORDS from '../pages/project/game-files-words.ts';

const PROJECT = '0192f3a0-0000-7000-8000-000000000001';
const UPLOAD = '0192f3a0-0000-7000-8000-000000000099';
const BASE = `/api/projects/${PROJECT}/game-files`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const v1 = {
  n: 1,
  kind: 'first' as const,
  at: '2027-01-01T10:00:00.000Z',
  by: { id: '0192f3a0-0000-7000-8000-000000000002', name: 'Ada Lovelace' },
  fileCount: 3,
  counts: null,
  state: 'added' as const,
  reason: null,
  card: null,
};
let files: GameFilesDto;
let list: GameFilesCompare;
const upload: GameUploadDto = {
  id: UPLOAD,
  createdAt: '2027-01-01T10:00:00.000Z',
  keptUntil: '2027-01-15T10:00:00.000Z',
  parts: [],
  summary: {
    root: null,
    games: [],
    files: [{ path: 'cow.png', group: 'picture', size: 10, sha256: 'b' }],
    totals: { files: 1, bytes: 10, expandedBytes: 10, byGroup: { picture: 1 } },
    missing: [],
    external: [],
    saves: false,
    leftOut: [],
    notices: [],
  },
};

const fetchMock = vi.fn();
const calls = (method: string, path: string) =>
  fetchMock.mock.calls.filter(
    ([u, i]) => ((i as RequestInit)?.method ?? 'GET') === method && String(u).split('?')[0] === path,
  );

beforeEach(() => {
  files = { fromFiles: true, canAdd: true, versions: [v1] };
  list = {
    kind: 'replace',
    baseVersion: 1,
    added: [{ path: 'farm/level2.png', size: 10 }],
    changed: [{ path: 'farm/game.js', size: 10 }],
    removed: [{ path: 'farm/sound.mp3' }],
    unchanged: 1,
    nothing: false,
    token: 'a'.repeat(64),
  };
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0] as string;
    const method = init?.method ?? 'GET';
    if (path === BASE && method === 'GET') return json(files);
    if (path === `${BASE}/compare`) return json({ ...list, kind: JSON.parse(String(init?.body)).kind });
    if (path === BASE && method === 'POST')
      return json(
        {
          version: {
            ...v1,
            n: 2,
            kind: 'replace',
            state: 'adding',
            counts: { added: 1, changed: 1, removed: 1 },
          },
          card: { id: '0192f3a0-0000-7000-8000-000000000003', ref: 'GAME-2' },
        },
        201,
      );
    if (path === '/api/uploads' && method === 'POST')
      return json({ ...upload, summary: { ...upload.summary, files: [] } }, 201);
    if (path === `/api/uploads/${UPLOAD}/files`) return json(upload);
    if (path === `/api/uploads/${UPLOAD}` && method === 'GET') return json(upload);
    if (path === `/api/uploads/${UPLOAD}` && method === 'DELETE') return new Response(null, { status: 204 });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>
          <GameFilesPart projectId={PROJECT} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

async function pickFiles(kind: 'replace' | 'add') {
  fireEvent.click(await screen.findByTestId('game-files-add'));
  const choices = await screen.findByTestId('gf-kind');
  expect(within(choices).getAllByRole('radio')).toHaveLength(2);
  fireEvent.click(screen.getByTestId(`gf-kind-${kind}`));
  fireEvent.click(screen.getByTestId('gf-next'));
  await userEvent
    .setup({ applyAccept: false })
    .upload(await screen.findByTestId('game-file-input'), [new File(['x'], 'cow.png')]);
}

describe('the Game files part', () => {
  it('is not shown for a project not started from files', async () => {
    files = { fromFiles: false, canAdd: false, versions: [] };
    const { container } = mount();
    await waitFor(() => expect(calls('GET', BASE)).toHaveLength(1));
    expect(container.querySelector('[data-testid="game-files"]')).toBeNull();
  });

  it('an answer without the lists (an older server) shows nothing and does not break the page', async () => {
    files = {} as GameFilesDto;
    const { container } = mount();
    await waitFor(() => expect(calls('GET', BASE)).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(container.querySelector('[data-testid="game-files"]')).toBeNull();
    files = { fromFiles: true } as GameFilesDto;
    cleanup();
    const again = mount();
    await waitFor(() => expect(calls('GET', BASE)).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(again.container.querySelector('[data-testid="game-files"]')).toBeNull();
  });

  it('lists each upload with when, who, kind, file count and state', async () => {
    files.versions = [
      {
        ...v1,
        n: 2,
        kind: 'add',
        state: 'not_added',
        reason: 'files_changed',
        card: { id: v1.by.id, ref: 'G-2' },
      },
      v1,
    ];
    mount();
    const rows = await screen.findAllByTestId('game-files-version');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Extra pictures and sounds');
    expect(rows[0]).toHaveTextContent('Could not be added');
    expect(rows[0]).toHaveTextContent(WORDS.GF_REASON.files_changed);
    expect(rows[0]).toHaveTextContent(WORDS.GF_SEE_WORK);
    expect(rows[1]).toHaveTextContent('First upload');
    expect(rows[1]).toHaveTextContent('Ada Lovelace');
    expect(rows[1]).toHaveTextContent('3 files');
    expect(rows[1]).toHaveTextContent('Added');
  });

  it('disables Add files while one is being added, and hides it for someone who cannot add', async () => {
    files = { fromFiles: true, canAdd: false, versions: [{ ...v1, n: 2, kind: 'add', state: 'adding' }, v1] };
    mount();
    expect(await screen.findByTestId('game-files-add')).toBeDisabled();
    expect(screen.getByTestId('game-files-busy')).toHaveTextContent(WORDS.GF_BUSY);
    cleanup();
    files = { fromFiles: true, canAdd: false, versions: [v1] };
    mount();
    await screen.findByTestId('game-files');
    expect(screen.queryByTestId('game-files-add')).toBeNull();
  });
});

describe('Add files (S5)', () => {
  it('a newer version: shows new, changed and taken out, and sends exactly the shown list', async () => {
    mount();
    await pickFiles('replace');
    expect(await screen.findByTestId('gf-new')).toHaveTextContent('farm/level2.png');
    expect(screen.getByTestId('gf-changed')).toHaveTextContent('farm/game.js');
    expect(screen.getByTestId('gf-removed')).toHaveTextContent('Taken out (1)');
    expect(screen.getByTestId('gf-same')).toHaveTextContent('1 file is the same as before.');
    expect(calls('POST', BASE)).toHaveLength(0);
    fireEvent.click(screen.getByTestId('gf-send'));
    expect(await screen.findByTestId('gf-sent')).toHaveTextContent(WORDS.GF_DONE);
    const sent = calls('POST', BASE)[0]?.[1] as RequestInit | undefined;
    const body = JSON.parse(String(sent?.body));
    expect(body).toEqual({
      uploadId: UPLOAD,
      kind: 'replace',
      token: 'a'.repeat(64),
      removed: ['farm/sound.mp3'],
    });
  });

  it('extra pictures and sounds: no taken-out list', async () => {
    list = { ...list, kind: 'add', removed: [] };
    mount();
    await pickFiles('add');
    await screen.findByTestId('gf-new');
    expect(screen.queryByTestId('gf-removed')).toBeNull();
  });

  describe('needs a look and left out, as for the first upload', () => {
    const NO_PAGE = 'We did not find a web page (an .html file) in your files.';
    const MISSING = 'The page asks for moo.mp3, which is not in your files.';
    beforeEach(() => {
      upload.summary = {
        ...upload.summary,
        notices: [
          { code: 'no_page', sentence: NO_PAGE },
          { code: 'missing', sentence: MISSING },
        ],
        leftOut: [
          { path: 'farm/run.exe', reason: 'path_outside', sentence: 'run.exe was left out.', system: false },
          { path: 'farm/.DS_Store', reason: 'path_outside', sentence: '.DS_Store', system: true },
        ],
      };
    });
    afterEach(() => {
      upload.summary = { ...upload.summary, notices: [], leftOut: [] };
    });

    it('a newer version: shows every notice and what was left out before sending', async () => {
      mount();
      await pickFiles('replace');
      const look = await screen.findByTestId('game-needs-look');
      expect(look).toHaveTextContent(NO_PAGE);
      expect(look).toHaveTextContent(MISSING);
      const left = screen.getByTestId('game-left-out');
      expect(left).toHaveTextContent('Left out (2)');
      expect(left).toHaveTextContent('run.exe was left out.');
      expect(left).toHaveTextContent('farm/.DS_Store');
      expect(calls('POST', BASE)).toHaveLength(0);
    });

    it('extra pictures and sounds: hides the no-web-page notice, keeps the others', async () => {
      list = { ...list, kind: 'add', removed: [] };
      mount();
      await pickFiles('add');
      const look = await screen.findByTestId('game-needs-look');
      expect(look).toHaveTextContent(MISSING);
      expect(look).not.toHaveTextContent(NO_PAGE);
      expect(screen.getByTestId('game-left-out')).toHaveTextContent('Left out (2)');
    });

    it('extra pictures and sounds with only the no-web-page notice: no needs-a-look part', async () => {
      upload.summary = { ...upload.summary, notices: [{ code: 'no_page', sentence: NO_PAGE }], leftOut: [] };
      list = { ...list, kind: 'add', removed: [] };
      mount();
      await pickFiles('add');
      await screen.findByTestId('gf-new');
      await waitFor(() => expect(calls('GET', `/api/uploads/${UPLOAD}`).length).toBeGreaterThan(0));
      expect(screen.queryByTestId('game-needs-look')).toBeNull();
      expect(screen.queryByTestId('game-left-out')).toBeNull();
    });
  });

  it('the same files again: says nothing new and offers no send', async () => {
    list = { ...list, added: [], changed: [], removed: [], unchanged: 3, nothing: true };
    mount();
    await pickFiles('replace');
    expect(await screen.findByTestId('gf-nothing')).toHaveTextContent(WORDS.GF_NOTHING);
    expect(screen.queryByTestId('gf-send')).toBeNull();
    await waitFor(() => expect(calls('DELETE', `/api/uploads/${UPLOAD}`)).toHaveLength(1));
  });

  it('cancel sends nothing and removes the picked files', async () => {
    mount();
    await pickFiles('replace');
    fireEvent.click(await screen.findByTestId('gf-cancel'));
    await waitFor(() => expect(calls('DELETE', `/api/uploads/${UPLOAD}`)).toHaveLength(1));
    expect(calls('POST', BASE)).toHaveLength(0);
    expect(screen.queryByTestId('add-game-files')).toBeNull();
  });
});

describe('the words', () => {
  it('never speak of how the team keeps the files', () => {
    const texts: string[] = [];
    const walk = (v: unknown) => {
      if (typeof v === 'string') texts.push(v);
      else if (typeof v === 'function') for (const n of [0, 1, 2, 25]) texts.push(String(v(n)));
      else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x);
    };
    walk(WORDS);
    expect(texts.length).toBeGreaterThan(20);
    for (const t of texts)
      expect(t).not.toMatch(/\b(commit|branch|merge|conflict|git|repository|push|pull)/i);
  });
});
