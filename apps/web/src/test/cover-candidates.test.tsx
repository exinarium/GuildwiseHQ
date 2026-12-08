import type { CoverState } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COVER_POLL_MS } from '../api/queries/cover.ts';
import { CoverCandidates } from '../components/blog/CoverCandidates.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { ThumbnailPicker } from '../components/video/VideoReview.tsx';
import { ALT_MESSAGE, PlatformBlogPost } from '../pages/platform/PlatformBlogPost.tsx';

const K1 = 'a'.repeat(64);
const K2 = 'b'.repeat(64);
const K3 = 'c'.repeat(64);
const POST_ID = '11111111-1111-4111-8111-111111111111';
const VIDEO_ID = '33333333-3333-4333-8333-333333333333';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const state = (over: Partial<CoverState> = {}): CoverState => ({
  inUse: { kind: 'generated', assetKey: K2 },
  stockKey: 'ai-agents',
  alt: 'An abstract picture',
  brief: { subject: 'A lighthouse at dusk' },
  candidates: [K1, K2, K3].map((k) => ({ assetKey: k, previewUrl: `/blog/cover/g/${k}-1200x630.png` })),
  requests: [],
  pending: false,
  sharedWith: null,
  rerenderNeeded: false,
  ...over,
});

const req = (status: CoverState['requests'][number]['status'], brief: CoverState['brief'] = null) => ({
  status,
  requestedAt: '2026-12-08T10:00:00.000Z',
  finishedAt: null,
  brief,
  added: 0,
});

function panel(over: Partial<CoverState> = {}, props: Record<string, unknown> = {}) {
  const fns = {
    onChoose: vi.fn(async () => {}),
    onRegenerate: vi.fn(async () => {}),
    onStock: vi.fn(async () => {}),
  };
  const r = render(
    <CoverCandidates
      noun="cover"
      state={state(over)}
      stock={{
        label: 'Stock cover',
        options: ['ai-agents', 'automation'].map((v) => ({ value: v, label: v })),
      }}
      {...fns}
      {...props}
    />,
  );
  return { ...fns, ...r };
}

describe('CoverCandidates', () => {
  it('lists every picture with a label and marks the one in use by text', () => {
    panel();
    const list = screen.getByRole('list', { name: 'Generated covers' });
    expect(within(list).getAllByRole('group')).toHaveLength(3);
    const inUse = screen.getByRole('group', { name: 'Cover option 2 of 3, in use' });
    expect(within(inUse).getByText('In use', { selector: 'span' })).toBeInTheDocument();
    const btn = within(inUse).getByRole('button', { name: 'Cover option 2 of 3 is in use' });
    expect(btn).toHaveAttribute('aria-pressed', 'true');
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('group', { name: 'Cover option 1 of 3' })).toBeInTheDocument();
  });

  it('Use this one chooses the picture, also by keyboard', async () => {
    const { onChoose } = panel();
    await userEvent.click(screen.getByRole('button', { name: 'Use cover option 1 of 3' }));
    expect(onChoose).toHaveBeenCalledWith(K1);
    screen.getByRole('button', { name: 'Use cover option 3 of 3' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(onChoose).toHaveBeenLastCalledWith(K3);
  });

  it('the in-use button stays focusable and does nothing', async () => {
    const { onChoose } = panel();
    await userEvent.tab();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Cover option 2 of 3 is in use' })).toHaveFocus();
    await userEvent.keyboard(' ');
    expect(onChoose).not.toHaveBeenCalled();
  });

  it('Regenerate without changes sends no brief', async () => {
    const { onRegenerate } = panel();
    await userEvent.click(screen.getByRole('button', { name: 'Make new covers' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('What the picture shows')).toHaveValue('A lighthouse at dusk');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make new covers' }));
    expect(onRegenerate).toHaveBeenCalledWith(undefined);
  });

  it('Regenerate after editing the brief sends the edited brief', async () => {
    const { onRegenerate } = panel();
    await userEvent.click(screen.getByRole('button', { name: 'Make new covers' }));
    const dialog = await screen.findByRole('dialog');
    const subject = within(dialog).getByLabelText('What the picture shows');
    await userEvent.clear(subject);
    await userEvent.type(subject, 'A bridge over calm water');
    await userEvent.type(within(dialog).getByLabelText('Mood (optional)'), 'quiet');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make new covers' }));
    expect(onRegenerate).toHaveBeenCalledWith({ subject: 'A bridge over calm water', mood: 'quiet' });
  });

  it('shows the server message inside the dialog when the brief is refused', async () => {
    const onRegenerate = vi.fn(async () => {
      throw new Error('A picture cannot show text, logos or people: remove "logo" from Mood.');
    });
    panel({}, { onRegenerate });
    await userEvent.click(screen.getByRole('button', { name: 'Make new covers' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Mood (optional)'), 'logo');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make new covers' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('remove "logo" from Mood');
  });

  it.each([
    ['queued', 'Waiting to start making new covers.'],
    ['generating', 'Making new covers. This can take a few minutes.'],
    ['ready', 'New covers are ready. Choose one to use it.'],
    ['failed', 'We could not make new covers this time.'],
  ] as const)('announces the %s status', (status, text) => {
    panel({ requests: [req(status)], pending: status === 'queued' || status === 'generating' });
    expect(screen.getByRole('status')).toHaveTextContent(text);
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
  });

  it('keeps the pictures selectable while new ones are made', () => {
    panel({ requests: [req('generating')], pending: true });
    expect(screen.getByRole('button', { name: 'Use cover option 1 of 3' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Make new covers' })).toBeDisabled();
  });

  it('Try again after a failure sends the last brief', async () => {
    const { onRegenerate } = panel({
      requests: [req('failed', { subject: 'A quiet harbour', mood: 'calm' })],
    });
    expect(screen.queryByText(/error|stack|model/i)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRegenerate).toHaveBeenCalledWith({ subject: 'A quiet harbour', mood: 'calm' });
  });

  it('Use a stock cover instead sends the selected key', async () => {
    const { onStock } = panel();
    await userEvent.selectOptions(screen.getByLabelText('Stock cover'), 'automation');
    await userEvent.click(screen.getByRole('button', { name: 'Use a stock cover instead' }));
    expect(onStock).toHaveBeenCalledWith('automation');
  });

  it('marks a stock cover in use and keeps the pictures', () => {
    panel({ inUse: { kind: 'stock', key: 'ai-agents' } });
    expect(screen.getByText('In use: stock cover')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use cover option 2 of 3' })).toBeEnabled();
  });

  it('a locked panel disables every action and says why', () => {
    panel({ requests: [req('failed')] }, { lockedReason: 'Save your changes first to change the cover.' });
    expect(screen.getByText('Save your changes first to change the cover.')).toBeInTheDocument();
    for (const name of [
      'Use cover option 1 of 3',
      'Make new covers',
      'Try again',
      'Use a stock cover instead',
    ])
      expect(screen.getByRole('button', { name })).toBeDisabled();
  });
});

// ---- pages

let calls: Array<{ url: string; method: string; body?: string }> = [];
let cover: CoverState;
let thumb: CoverState;

const blogPost = (over: Record<string, unknown> = {}) => ({
  id: POST_ID,
  slug: 'first-post',
  title: 'A first article about agents',
  summary: 'x'.repeat(90),
  bodyMarkdown: 'b'.repeat(4000),
  coverImage: { defaultKey: 'ai-agents', alt: 'An abstract picture' },
  tags: ['ai-agents'],
  sources: [],
  seo: {},
  social: {},
  aiDisclosure: {},
  status: 'in_review',
  rejectionReason: null,
  publishedAt: null,
  createdAt: '2026-10-10T08:00:00.000Z',
  updatedAt: '2026-10-10T08:00:00.000Z',
  readingMinutes: 4,
  wordCount: 800,
  warnings: [],
  origin: 'Blog writer',
  originKind: 'writer',
  authorName: 'Guild team',
  autoPublishAt: null,
  shares: [],
  ...over,
});
let currentPost = blogPost();

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

const openEditor = () =>
  render(
    <QueryClientProvider client={client()}>
      <ToastProvider>
        <MemoryRouter initialEntries={[`/platform/blog/${POST_ID}`]}>
          <Routes>
            <Route path="/platform/blog/:id" element={<PlatformBlogPost />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );

beforeEach(() => {
  calls = [];
  currentPost = blogPost();
  cover = state();
  thumb = state({
    inUse: { kind: 'stock', key: 'template' },
    stockKey: 'template',
    alt: null,
    sharedWith: 'A first article about agents',
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, ...(init?.body ? { body: String(init.body) } : {}) });
      if (url.endsWith('/cover/choose')) {
        cover = { ...cover, inUse: { kind: 'generated', assetKey: JSON.parse(String(init?.body)).assetKey } };
        return json(cover);
      }
      if (url.endsWith('/cover/stock')) {
        cover = { ...cover, inUse: { kind: 'stock', key: JSON.parse(String(init?.body)).key } };
        return json(cover);
      }
      if (url.endsWith('/cover/regenerate')) {
        cover = { ...cover, requests: [req('queued')], pending: true };
        return json(cover, 202);
      }
      if (url.endsWith('/cover')) return json(cover);
      if (url.endsWith('/thumbnail/choose')) {
        thumb = { ...thumb, inUse: { kind: 'generated', assetKey: JSON.parse(String(init?.body)).assetKey } };
        return json(thumb);
      }
      if (url.endsWith('/thumbnail/stock')) {
        thumb = { ...thumb, inUse: { kind: 'stock', key: 'template' } };
        return json(thumb);
      }
      if (url.endsWith('/thumbnail/regenerate')) {
        thumb = { ...thumb, requests: [req('queued')], pending: true };
        return json(thumb, 202);
      }
      if (url.endsWith('/thumbnail')) return json(thumb);
      if (url.startsWith(`/api/platform/blog/posts/${POST_ID}`)) return json(currentPost);
      return json({});
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const posts = (suffix: string) => calls.filter((c) => c.method === 'POST' && c.url.endsWith(suffix));

describe('blog editor cover picker', () => {
  it('an old post without pictures shows only the stock dropdown', async () => {
    cover = state({ candidates: [], requests: [], inUse: { kind: 'stock', key: 'ai-agents' } });
    openEditor();
    expect(await screen.findByLabelText('Cover')).toBeInTheDocument();
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/cover'))).toBe(true));
    expect(screen.queryByTestId('blog-cover-picker')).toBeNull();
    expect(screen.queryByRole('list', { name: 'Generated covers' })).toBeNull();
  });

  it('shows the pictures and chooses one', async () => {
    openEditor();
    await userEvent.click(await screen.findByRole('button', { name: 'Use cover option 1 of 3' }));
    await waitFor(() => expect(posts('/cover/choose')).toHaveLength(1));
    expect(JSON.parse(posts('/cover/choose')[0]?.body ?? '{}')).toEqual({ assetKey: K1 });
    expect(await screen.findByRole('group', { name: 'Cover option 1 of 3, in use' })).toBeInTheDocument();
  });

  it('regenerates with and without an edited brief', async () => {
    openEditor();
    await userEvent.click(await screen.findByRole('button', { name: 'Make new covers' }));
    let dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make new covers' }));
    await waitFor(() => expect(posts('/cover/regenerate')).toHaveLength(1));
    expect(JSON.parse(posts('/cover/regenerate')[0]?.body ?? '')).toEqual({});
    expect(await screen.findByRole('status')).toHaveTextContent('Waiting to start making new covers.');

    cover = { ...cover, requests: [req('failed')], pending: false };
    // the next poll brings the failure; Try again sends the request again
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('could not make new covers'), {
      timeout: COVER_POLL_MS + 2000,
    });
    await userEvent.click(screen.getByRole('button', { name: 'Make new covers' }));
    dialog = await screen.findByRole('dialog');
    const subject = within(dialog).getByLabelText('What the picture shows');
    await userEvent.clear(subject);
    await userEvent.type(subject, 'A bridge over calm water');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make new covers' }));
    await waitFor(() => expect(posts('/cover/regenerate')).toHaveLength(2));
    expect(JSON.parse(posts('/cover/regenerate')[1]?.body ?? '')).toEqual({
      brief: { subject: 'A bridge over calm water' },
    });
  }, 15_000);

  it('switches to a stock cover', async () => {
    openEditor();
    await userEvent.selectOptions(await screen.findByLabelText('Stock cover'), 'automation');
    await userEvent.click(screen.getByRole('button', { name: 'Use a stock cover instead' }));
    await waitFor(() => expect(posts('/cover/stock')).toHaveLength(1));
    expect(JSON.parse(posts('/cover/stock')[0]?.body ?? '')).toEqual({ key: 'automation' });
  });

  it('locks the cover while the form has unsaved changes', async () => {
    openEditor();
    await screen.findByRole('button', { name: 'Use cover option 1 of 3' });
    await userEvent.type(screen.getByTestId('blog-title'), ' (draft)');
    expect(screen.getByText('Save your changes first to change the cover.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use cover option 1 of 3' })).toBeDisabled();
  });

  it('save sends the server stock key and blocks an empty alt text', async () => {
    cover = { ...cover, stockKey: 'automation' };
    openEditor();
    const altInput = await screen.findByLabelText(/Cover description \(alt text\)/);
    await userEvent.clear(altInput);
    await userEvent.click(screen.getByTestId('blog-save'));
    expect(await screen.findByText(ALT_MESSAGE)).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    await userEvent.type(altInput, 'A lighthouse at dusk');
    await userEvent.click(screen.getByTestId('blog-save'));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    const body = JSON.parse(calls.find((c) => c.method === 'PATCH')?.body ?? '{}');
    expect(body.coverImage).toEqual({ defaultKey: 'automation', alt: 'A lighthouse at dusk' });
  });

  it('publish is blocked while the stored alt text is too short', async () => {
    currentPost = blogPost({ coverImage: { defaultKey: 'ai-agents', alt: '' } });
    cover = state({ candidates: [], requests: [] });
    openEditor();
    await userEvent.click(await screen.findByTestId('blog-publish'));
    expect(await screen.findByText(ALT_MESSAGE)).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith('/publish'))).toBe(false);
  });

  it('polls while a request is pending and stops when nothing is pending', async () => {
    cover = state({ requests: [req('generating')], pending: true });
    openEditor();
    expect(await screen.findByText(/Making new covers/)).toBeInTheDocument();
    const count = () => calls.filter((c) => c.method === 'GET' && c.url.endsWith('/cover')).length;
    const first = count();
    cover = state({ requests: [{ ...req('ready'), added: 4 }], pending: false });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('New covers are ready'), {
      timeout: COVER_POLL_MS + 2000,
    });
    const after = count();
    expect(after).toBeGreaterThan(first);
    await new Promise((r) => setTimeout(r, COVER_POLL_MS + 500));
    expect(count()).toBe(after);
  }, 15_000);
});

describe('video thumbnail picker', () => {
  const video = {
    id: VIDEO_ID,
    status: 'in_review',
    format: 'long',
    kind: 'article',
    library: false,
  } as unknown as Parameters<typeof ThumbnailPicker>[0]['post'];

  const openPicker = (lockedReason?: string) =>
    render(
      <QueryClientProvider client={client()}>
        <ThumbnailPicker post={video} lockedReason={lockedReason} />
      </QueryClientProvider>,
    );

  it('hides itself when the article has no pictures', async () => {
    thumb = state({ candidates: [], requests: [] });
    openPicker();
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/thumbnail'))).toBe(true));
    expect(screen.queryByTestId('video-thumbnail-picker')).toBeNull();
  });

  it('shows the shared pictures, chooses one, regenerates and goes back to the plain thumbnail', async () => {
    openPicker();
    expect(await screen.findByText(/Pictures shared with the article/)).toBeInTheDocument();
    expect(screen.getByText('In use: plain thumbnail')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Use thumbnail option 2 of 3' }));
    await waitFor(() => expect(posts('/thumbnail/choose')).toHaveLength(1));
    expect(await screen.findByRole('group', { name: 'Thumbnail option 2 of 3, in use' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Use the plain thumbnail instead' }));
    await waitFor(() => expect(posts('/thumbnail/stock')).toHaveLength(1));
    expect(JSON.parse(posts('/thumbnail/stock')[0]?.body ?? '')).toEqual({});

    await userEvent.click(screen.getByRole('button', { name: 'Make new thumbnails' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make new thumbnails' }));
    await waitFor(() => expect(posts('/thumbnail/regenerate')).toHaveLength(1));
    expect(await screen.findByRole('status')).toHaveTextContent('Waiting to start making new thumbnails.');
  });

  it.each([
    ['generating', 'Making new thumbnails.'],
    ['ready', 'New thumbnails are ready.'],
  ] as const)('shows the %s status', async (status, text) => {
    thumb = { ...thumb, requests: [req(status)], pending: status === 'generating' };
    openPicker();
    expect(await screen.findByRole('status')).toHaveTextContent(text);
  });

  it('Try again after a failure, and the re-render hint', async () => {
    thumb = { ...thumb, requests: [req('failed', { subject: 'A calm harbour' })], rerenderNeeded: true };
    openPicker();
    expect(await screen.findByText(/The preview still shows the old thumbnail/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts('/thumbnail/regenerate')).toHaveLength(1));
    expect(JSON.parse(posts('/thumbnail/regenerate')[0]?.body ?? '')).toEqual({
      brief: { subject: 'A calm harbour' },
    });
  });

  it('a scheduled video cannot change its thumbnail', async () => {
    openPicker('A scheduled video cannot change its thumbnail.');
    expect(await screen.findByText('A scheduled video cannot change its thumbnail.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use thumbnail option 1 of 3' })).toBeDisabled();
  });

  it.each([
    ['queued', 'Waiting to start making new thumbnails.'],
    ['failed', 'We could not make new thumbnails this time.'],
  ] as const)('announces the %s status in a live region', async (status, text) => {
    thumb = { ...thumb, requests: [req(status)], pending: status === 'queued' };
    openPicker();
    const live = await screen.findByRole('status');
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(live).toHaveTextContent(text);
    if (status === 'failed') {
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/job|error|stack|model/i);
    }
  });

  it('regenerates after editing the brief', async () => {
    thumb = { ...thumb, brief: { subject: 'A calm harbour' } };
    openPicker();
    await userEvent.click(await screen.findByRole('button', { name: 'Make new thumbnails' }));
    const dialog = await screen.findByRole('dialog');
    const subject = within(dialog).getByLabelText('What the picture shows');
    expect(subject).toHaveValue('A calm harbour');
    await userEvent.clear(subject);
    await userEvent.type(subject, 'A film reel beside a notebook');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make new thumbnails' }));
    await waitFor(() => expect(posts('/thumbnail/regenerate')).toHaveLength(1));
    expect(JSON.parse(posts('/thumbnail/regenerate')[0]?.body ?? '')).toEqual({
      brief: { subject: 'A film reel beside a notebook' },
    });
  });

  it('chooses a picture by keyboard', async () => {
    openPicker();
    const use = await screen.findByRole('button', { name: 'Use thumbnail option 3 of 3' });
    use.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(posts('/thumbnail/choose')).toHaveLength(1));
    expect(JSON.parse(posts('/thumbnail/choose')[0]?.body ?? '')).toEqual({ assetKey: K3 });
  });

  it('polls while a request is pending and stops when nothing is pending', async () => {
    thumb = { ...thumb, requests: [req('generating')], pending: true };
    openPicker();
    expect(await screen.findByRole('status')).toHaveTextContent('Making new thumbnails.');
    const count = () => calls.filter((c) => c.method === 'GET' && c.url.endsWith('/thumbnail')).length;
    const first = count();
    thumb = { ...thumb, requests: [{ ...req('ready'), added: 4 }], pending: false };
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('New thumbnails are ready.'), {
      timeout: COVER_POLL_MS + 2000,
    });
    const after = count();
    expect(after).toBeGreaterThan(first);
    await new Promise((r) => setTimeout(r, COVER_POLL_MS + 500));
    expect(count()).toBe(after);
  }, 15_000);
});

describe('hand-written article editor cover picker', () => {
  const manual = (over: Record<string, unknown> = {}) =>
    blogPost({ originKind: 'manual', origin: 'Root', status: 'draft', ...over });

  it('an article without pictures shows no picker', async () => {
    currentPost = manual();
    cover = state({ candidates: [], requests: [], inUse: { kind: 'stock', key: 'ai-agents' } });
    openEditor();
    expect(await screen.findByTestId('article-editor')).toBeInTheDocument();
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/cover'))).toBe(true));
    expect(screen.queryByTestId('article-cover-picker')).toBeNull();
  });

  it('shows the pictures, chooses one and switches to a stock cover', async () => {
    currentPost = manual();
    openEditor();
    expect(await screen.findByTestId('article-cover-picker')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Use cover option 3 of 3' }));
    await waitFor(() => expect(posts('/cover/choose')).toHaveLength(1));
    expect(JSON.parse(posts('/cover/choose')[0]?.body ?? '')).toEqual({ assetKey: K3 });
    await userEvent.selectOptions(screen.getByLabelText('Stock cover'), 'automation');
    await userEvent.click(screen.getByRole('button', { name: 'Use a stock cover instead' }));
    await waitFor(() => expect(posts('/cover/stock')).toHaveLength(1));
  });

  it('save sends the server stock key with the alt text, and an empty alt text blocks it', async () => {
    currentPost = manual();
    cover = { ...cover, stockKey: 'automation' };
    openEditor();
    const altInput = await screen.findByLabelText(/Cover description \(alt text\)/);
    // an edited alt text is an unsaved change: the cover actions wait for the save
    await userEvent.clear(altInput);
    expect(screen.getByText('Save your changes first to change the cover.')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('article-save'));
    expect(await screen.findByText(/Describe the cover in at least 5 characters/)).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    await userEvent.type(altInput, 'A lighthouse at dusk');
    await userEvent.click(screen.getByTestId('article-save'));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const body = JSON.parse(calls.find((c) => c.method === 'PUT')?.body ?? '{}');
    expect(body.coverImage).toEqual({ defaultKey: 'automation', alt: 'A lighthouse at dusk' });
  });

  it('publish is blocked while the stored alt text is too short', async () => {
    currentPost = manual({ coverImage: { defaultKey: 'ai-agents', alt: 'abc' } });
    openEditor();
    await userEvent.click(await screen.findByTestId('article-publish'));
    expect(await screen.findByText(/Describe the cover in at least 5 characters/)).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith('/publish'))).toBe(false);
  });
});
