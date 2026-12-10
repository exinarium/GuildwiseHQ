import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { PlatformBlogPost } from '../pages/platform/PlatformBlogPost.tsx';

const ID = '11111111-1111-4111-8111-111111111111';
const K = 'ab'.repeat(32);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const stockImages = [
  { target: 'blog', source: 'stock', size: '1200x630', url: '/blog/cover/ai-agents.png' },
  { target: 'youtube', source: 'video', size: null, url: null },
  { target: 'instagram', source: 'video', size: null, url: null },
];
const composedImages = [
  { target: 'blog', source: 'composed', size: '1200x630', url: `/blog/cover/g/${K}-1200x630.png` },
  { target: 'youtube', source: 'composed', size: '1280x720', url: `/blog/cover/g/${K}-1280x720.png` },
  { target: 'instagram', source: 'video', size: null, url: null },
];

const post = (over: Record<string, unknown> = {}) => ({
  id: ID,
  slug: 'first-post',
  title: 'A first article about agents',
  summary: 'x'.repeat(90),
  bodyMarkdown: 'b'.repeat(4000),
  originKind: 'writer',
  authorName: null,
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
  autoPublishAt: null,
  shares: [],
  coverImages: stockImages,
  composition: { state: 'none', error: null, retryAt: null },
  ...over,
});

let serverPost: ReturnType<typeof post>;
let patchAnswer: ((body: Record<string, unknown>) => ReturnType<typeof post>) | null;
let patches: Array<Record<string, unknown>>;
let qc: QueryClient;

beforeEach(() => {
  serverPost = post();
  patches = [];
  patchAnswer = null;
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(`/api/platform/blog/posts/${ID}/cover`)) return json({ error: 'not_found' }, 404);
      if (url.startsWith(`/api/platform/blog/posts/${ID}`)) {
        if (init?.method === 'PATCH') {
          const b = JSON.parse(String(init.body ?? '{}'));
          patches.push(b);
          if (patchAnswer) serverPost = patchAnswer(b);
        }
        return json(serverPost);
      }
      return json({ posts: [], pending: 0 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const renderEditor = async () => {
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[`/platform/blog/${ID}`]}>
          <Routes>
            <Route path="/platform/blog/:id" element={<PlatformBlogPost />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  await screen.findByTestId('blog-post-editor');
};

/** The server copy changes and the page reads it again (as on a poll, window focus or reconnect). */
const serverChanges = async (over: Record<string, unknown>) => {
  serverPost = { ...serverPost, ...over };
  await act(() => qc.invalidateQueries({ queryKey: ['platform', 'blog', 'post', ID] }));
  await waitFor(() =>
    expect(qc.getQueryData<{ updatedAt: string }>(['platform', 'blog', 'post', ID])?.updatedAt).toBe(
      serverPost.updatedAt,
    ),
  );
  // let the editor render the new copy and run its effects
  await act(async () => {});
};

const body = () => screen.getByTestId('blog-body-input') as HTMLTextAreaElement;
const title = () => screen.getByTestId('blog-title') as HTMLInputElement;
const summary = () => screen.getByLabelText('Summary') as HTMLTextAreaElement;
const alt = () => screen.getByLabelText('Cover description') as HTMLInputElement;
const sources = () => screen.getByLabelText(/^Sources/) as HTMLTextAreaElement;
const metaTitle = () => screen.getByLabelText(/^Search title/) as HTMLInputElement;
const metaDesc = () => screen.getByLabelText(/^Search description/) as HTMLInputElement;
const tag = (label: RegExp) => screen.getByRole('checkbox', { name: label }) as HTMLInputElement;
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

describe('blog post editor when the post is read again', () => {
  it('keeps unsaved edits, lets untouched fields follow the server and shows the notice', async () => {
    await renderEditor();
    type(body(), 'My new body text');
    type(title(), 'My new title');
    expect(screen.queryByTestId('blog-updated-elsewhere')).toBeNull();

    await serverChanges({ updatedAt: '2026-10-10T09:00:00.000Z', summary: 's'.repeat(95) });

    expect(body().value).toBe('My new body text');
    expect(title().value).toBe('My new title');
    // the writer never touched the summary: it shows the server's
    expect(summary().value).toBe('s'.repeat(95));
    expect(screen.getByTestId('blog-updated-elsewhere')).toBeTruthy();
  });

  it('keeps edits to every other text field the same way', async () => {
    await renderEditor();
    type(summary(), 'y'.repeat(91));
    fireEvent.click(tag(/automation/i));
    type(alt(), 'A described picture');
    type(sources(), 'A source | https://example.com/a');
    type(metaTitle(), 'Search title');
    type(metaDesc(), 'Search description');
    const tagsBefore = tagState();

    await serverChanges({ updatedAt: '2026-10-10T09:00:00.000Z' });

    expect(summary().value).toBe('y'.repeat(91));
    expect(tagState()).toEqual(tagsBefore);
    expect(alt().value).toBe('A described picture');
    expect(sources().value).toBe('A source | https://example.com/a');
    expect(metaTitle().value).toBe('Search title');
    expect(metaDesc().value).toBe('Search description');
    expect(screen.getByTestId('blog-updated-elsewhere')).toBeTruthy();
  });

  it('with a clean form follows the server copy, with no notice', async () => {
    await renderEditor();
    await serverChanges({ updatedAt: '2026-10-10T09:00:00.000Z', title: 'A title changed elsewhere' });
    await waitFor(() => expect(title().value).toBe('A title changed elsewhere'));
    expect(screen.queryByTestId('blog-updated-elsewhere')).toBeNull();
  });

  it('a refetch with the same revision changes nothing', async () => {
    await renderEditor();
    type(body(), 'Typed');
    await serverChanges({});
    expect(body().value).toBe('Typed');
    expect(screen.queryByTestId('blog-updated-elsewhere')).toBeNull();
  });

  it("'Load the latest' replaces every field with the server copy and hides the notice", async () => {
    await renderEditor();
    type(body(), 'My new body text');
    type(title(), 'My new title');
    type(alt(), 'Mine');
    await serverChanges({
      updatedAt: '2026-10-10T09:00:00.000Z',
      title: 'Server title',
      bodyMarkdown: 'Server body',
    });
    fireEvent.click(screen.getByTestId('blog-load-latest'));

    expect(title().value).toBe('Server title');
    expect(body().value).toBe('Server body');
    expect(alt().value).toBe('An abstract picture');
    expect(screen.queryByTestId('blog-updated-elsewhere')).toBeNull();

    // clean again: the next server change is followed
    await serverChanges({ updatedAt: '2026-10-10T10:00:00.000Z', title: 'Newer server title' });
    await waitFor(() => expect(title().value).toBe('Newer server title'));
    expect(screen.queryByTestId('blog-updated-elsewhere')).toBeNull();
  });

  it("'Keep editing' hides the notice and keeps the edits", async () => {
    await renderEditor();
    type(body(), 'Mine');
    await serverChanges({ updatedAt: '2026-10-10T09:00:00.000Z' });
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByTestId('blog-updated-elsewhere')).toBeNull();
    expect(body().value).toBe('Mine');
  });

  it('the composition state and the composed cover show live while the form is dirty', async () => {
    await renderEditor();
    type(body(), 'Typed while the cover is made');

    // queued and running may not move updatedAt
    await serverChanges({ composition: { state: 'queued', error: null, retryAt: null } });
    await waitFor(() => expect(screen.getByTestId('network-images-pending')).toBeTruthy());
    await serverChanges({
      updatedAt: '2026-10-10T08:30:00.000Z',
      composition: { state: 'running', error: null, retryAt: null },
    });
    expect(screen.getByTestId('network-images-pending')).toBeTruthy();
    expect(body().value).toBe('Typed while the cover is made');

    await serverChanges({
      updatedAt: '2026-10-10T09:00:00.000Z',
      composition: { state: 'composed', error: null, retryAt: null },
      coverImages: composedImages,
    });
    await waitFor(() => expect(screen.queryByTestId('network-images-pending')).toBeNull());
    const blog = screen.getByTestId('network-images-blog');
    expect(within(blog).getByRole('img').getAttribute('src')).toBe(`/blog/cover/g/${K}-1200x630.png`);
    expect(body().value).toBe('Typed while the cover is made');
    expect(screen.getByTestId('blog-updated-elsewhere')).toBeTruthy();
  });

  it('a failed composition shows while the form is dirty', async () => {
    await renderEditor();
    type(title(), 'Mine');
    await serverChanges({ composition: { state: 'failed', error: 'renderer down', retryAt: null } });
    await waitFor(() => expect(screen.getByTestId('network-images-failed')).toBeTruthy());
    expect(title().value).toBe('Mine');
  });

  it('after a save the form shows the stored copy, is clean and shows no notice', async () => {
    await renderEditor();
    patchAnswer = (b) =>
      post({
        ...serverPost,
        title: b.title,
        bodyMarkdown: b.bodyMarkdown,
        // the server stores the sources trimmed
        sources: [{ title: 'A source', url: 'https://example.com/a' }],
        updatedAt: '2026-10-10T09:00:00.000Z',
      });
    type(title(), 'Saved title');
    type(body(), 'Saved body');
    type(sources(), '  A source   |   https://example.com/a  ');
    fireEvent.click(screen.getByTestId('blog-save'));

    await waitFor(() => expect(sources().value).toBe('A source | https://example.com/a'));
    expect(patches).toHaveLength(1);
    expect(title().value).toBe('Saved title');
    expect(body().value).toBe('Saved body');
    expect(screen.queryByTestId('blog-updated-elsewhere')).toBeNull();

    // clean: the next server change is followed without a notice
    await serverChanges({ updatedAt: '2026-10-10T10:00:00.000Z', title: 'Changed elsewhere' });
    await waitFor(() => expect(title().value).toBe('Changed elsewhere'));
    expect(screen.queryByTestId('blog-updated-elsewhere')).toBeNull();
  });

  it('a save after the notice clears it', async () => {
    await renderEditor();
    type(body(), 'Mine');
    await serverChanges({ updatedAt: '2026-10-10T09:00:00.000Z' });
    expect(screen.getByTestId('blog-updated-elsewhere')).toBeTruthy();
    patchAnswer = (b) =>
      post({ ...serverPost, bodyMarkdown: b.bodyMarkdown, updatedAt: '2026-10-10T09:30:00.000Z' });
    fireEvent.click(screen.getByTestId('blog-save'));
    await waitFor(() =>
      expect(qc.getQueryData<{ updatedAt: string }>(['platform', 'blog', 'post', ID])?.updatedAt).toBe(
        '2026-10-10T09:30:00.000Z',
      ),
    );
    await waitFor(() => expect(screen.queryByTestId('blog-updated-elsewhere')).toBeNull());
    expect(body().value).toBe('Mine');
  });
});

function tagState() {
  return screen
    .getAllByRole('checkbox')
    .map((c) => (c as HTMLInputElement).checked)
    .join(',');
}
