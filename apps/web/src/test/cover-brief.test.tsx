import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.ts';
import { briefProblem } from '../components/blog/CoverBriefPanel.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { ext } from '../extension/index.ts';
import { ArticleEditor } from '../pages/platform/PlatformBlogArticle.tsx';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const POST_ID = '11111111-1111-4111-8111-111111111111';
const BRIEF = {
  subject: 'A lighthouse at dawn over calm water',
  visualMetaphor: 'A steady light guiding small boats',
  mood: 'calm and hopeful',
  compositionNotes: 'wide frame, horizon in the lower third',
};
const stored = (over: Record<string, unknown> = {}) => ({
  id: POST_ID,
  slug: 'my-own-article',
  title: 'My own article',
  summary: 'A summary that is long enough to pass.',
  bodyMarkdown: 'Hello',
  coverImage: { defaultKey: 'ai-agents', alt: 'My own article' },
  tags: [],
  sources: [],
  seo: {},
  social: {},
  aiDisclosure: {},
  status: 'draft',
  rejectionReason: null,
  publishedAt: null,
  createdAt: '2026-11-01T08:00:00.000Z',
  updatedAt: '2026-11-01T08:00:00.000Z',
  readingMinutes: 1,
  wordCount: 1,
  warnings: [],
  origin: 'Ann',
  originKind: 'manual',
  authorName: 'Ann',
  autoPublishAt: null,
  shares: [],
  ...over,
});
const coverState = (brief: unknown = null) => ({
  inUse: { kind: 'stock', key: 'ai-agents' },
  stockKey: 'ai-agents',
  alt: 'My own article',
  brief,
  candidates: [],
  requests: [],
  pending: false,
  sharedWith: null,
  rerenderNeeded: false,
});
const writerState = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  postsPerDay: 1,
  queuedPerDay: 1,
  releasePosts: true,
  topics: [],
  model: 'm',
  models: ['m'],
  prices: {},
  priceOverrides: {},
  searchUsd: 0,
  capUsd: 10,
  spentMonthUsd: 1.2,
  runsMonth: 1,
  postsMonth: 1,
  month: '2026-12',
  estimateRunUsd: 0.1,
  keyConfigured: true,
  blogEnabled: true,
  ...over,
});

let calls: Array<{ url: string; method: string; body?: string }> = [];
let suggestAnswer: () => Response = () => json({ brief: BRIEF, message: 'ok' });
let writer: Record<string, unknown> = {};

beforeEach(() => {
  calls = [];
  suggestAnswer = () => json({ brief: BRIEF, message: 'ok' });
  writer = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
      if (url.startsWith('/api/auth/me'))
        return json({ user: { id: 'u1', displayName: 'Ann' }, account: { kind: 'super_admin' } });
      if (url.endsWith('/writer/brief')) return suggestAnswer();
      if (url.endsWith('/platform/blog/writer')) return json(writerState(writer));
      if (url.endsWith('/cover-brief')) return json(coverState(BRIEF));
      if (url.includes('/cover')) return json(coverState());
      if (url.startsWith('/api/platform/blog/manual')) return json(stored());
      return json({});
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete ext.PlatformBlogWriter;
});

const open = (post = stored()) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <ArticleEditor post={post as never} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
const withWriter = () => {
  ext.PlatformBlogWriter = () => null;
};
const asked = (suffix: string) => calls.filter((c) => c.url.endsWith(suffix));

describe('Suggest a picture', () => {
  it('shows nothing without the hosted writer and without a saved brief, and never calls the writer', async () => {
    open();
    await screen.findByTestId('article-title');
    expect(screen.queryByTestId('cover-brief')).toBeNull();
    expect(calls.some((c) => c.url.includes('/platform/blog/writer'))).toBe(false);
  });

  it('shows a saved brief without a button on a self-hosted build', async () => {
    open(
      stored({
        coverImage: {
          defaultKey: 'ai-agents',
          alt: 'x y z q w',
          generated: { prompt: 'p', style: 's', brief: BRIEF },
        },
      }),
    );
    expect(await screen.findByTestId('cover-brief-saved')).toHaveTextContent('A lighthouse at dawn');
    expect(screen.queryByTestId('cover-brief-suggest')).toBeNull();
  });

  it('suggests a brief in plain words and saves exactly that brief', async () => {
    withWriter();
    const u = userEvent.setup();
    open();
    expect(await screen.findByTestId('cover-brief-budget')).toHaveTextContent('$1.20 of $10.00');
    await u.click(screen.getByTestId('cover-brief-suggest'));
    const card = await screen.findByTestId('cover-brief-suggestion');
    expect(card).toHaveTextContent('What the picture shows');
    expect(card).toHaveTextContent('calm and hopeful');
    expect(JSON.parse(asked('/writer/brief')[0]?.body ?? '{}')).toEqual({ postId: POST_ID });
    expect(asked('/cover-brief')).toHaveLength(0); // nothing stored until Save
    await u.click(screen.getByTestId('cover-brief-save'));
    await waitFor(() => expect(asked('/cover-brief')).toHaveLength(1));
    expect(asked('/cover-brief')[0]?.method).toBe('PUT');
    expect(JSON.parse(asked('/cover-brief')[0]?.body ?? '{}')).toEqual({ brief: BRIEF });
    await waitFor(() => expect(screen.queryByTestId('cover-brief-suggestion')).toBeNull());
    expect(screen.getByTestId('cover-brief-saved')).toHaveTextContent('A lighthouse at dawn');
  });

  it('discards a suggestion without storing anything', async () => {
    withWriter();
    const u = userEvent.setup();
    open();
    await u.click(await screen.findByTestId('cover-brief-suggest'));
    await u.click(await screen.findByTestId('cover-brief-discard'));
    expect(screen.queryByTestId('cover-brief-suggestion')).toBeNull();
    expect(asked('/cover-brief')).toHaveLength(0);
  });

  it('saves a changed draft before asking the writer', async () => {
    withWriter();
    const u = userEvent.setup();
    open();
    await u.type(await screen.findByTestId('article-body'), ' more');
    await u.click(screen.getByTestId('cover-brief-suggest'));
    await screen.findByTestId('cover-brief-suggestion');
    const order = calls.map((c) => `${c.method} ${c.url}`);
    const put = order.findIndex((c) => c === `PUT /api/platform/blog/manual/${POST_ID}`);
    const ask = order.findIndex((c) => c.endsWith('/writer/brief'));
    expect(put).toBeGreaterThan(-1);
    expect(put).toBeLessThan(ask);
  });

  it('says the monthly limit is reached in plain words and stores nothing', async () => {
    withWriter();
    suggestAnswer = () =>
      json({ error: { code: 'cap_reached', message: 'ANTHROPIC cap_reached spent 10.01' } }, 409);
    const u = userEvent.setup();
    open();
    await u.click(await screen.findByTestId('cover-brief-suggest'));
    const status = await screen.findByTestId('cover-brief-status');
    await waitFor(() => expect(status).toHaveTextContent('used its budget for this month'));
    expect(document.body.textContent).not.toContain('ANTHROPIC');
    expect(asked('/cover-brief')).toHaveLength(0);
  });

  it('disables the button when the budget is already used up', async () => {
    withWriter();
    writer = { spentMonthUsd: 10, capUsd: 10 };
    open();
    await waitFor(() => expect(screen.getByTestId('cover-brief-suggest')).toBeDisabled());
    expect(screen.getByTestId('cover-brief-status')).toHaveTextContent('used its budget');
  });

  it('says so when the writer has no suggestion, and when it is not available', async () => {
    withWriter();
    suggestAnswer = () => json({ brief: null, message: 'internal wording' });
    const u = userEvent.setup();
    open();
    await u.click(await screen.findByTestId('cover-brief-suggest'));
    await waitFor(() =>
      expect(screen.getByTestId('cover-brief-status')).toHaveTextContent('could not suggest'),
    );
    expect(document.body.textContent).not.toContain('internal wording');
    suggestAnswer = () => json({ error: { code: 'no_api_key', message: 'ANTHROPIC_API_KEY missing' } }, 503);
    await u.click(screen.getByTestId('cover-brief-suggest'));
    await waitFor(() => expect(screen.getByTestId('cover-brief-status')).toHaveTextContent('not available'));
    expect(document.body.textContent).not.toContain('ANTHROPIC');
  });

  it('shows the working text while the writer reads the article', async () => {
    withWriter();
    let release: (r: Response) => void = () => undefined;
    const pending = new Promise<Response>((r) => {
      release = r;
    });
    suggestAnswer = (() => pending) as never;
    const u = userEvent.setup();
    open();
    await u.click(await screen.findByTestId('cover-brief-suggest'));
    await waitFor(() =>
      expect(screen.getByTestId('cover-brief-status')).toHaveTextContent('Reading the article'),
    );
    expect(screen.getByTestId('cover-brief-suggest')).toBeDisabled();
    release(json({ brief: BRIEF, message: 'ok' }));
    await screen.findByTestId('cover-brief-suggestion');
  });

  it('shows a plain message when the brief cannot be saved', async () => {
    withWriter();
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/cover-brief')
        ? json({ error: { code: 'brief_not_allowed', message: 'remove "woman" from x' } }, 400)
        : base(input, init),
    );
    const u = userEvent.setup();
    open();
    await u.click(await screen.findByTestId('cover-brief-suggest'));
    await u.click(await screen.findByTestId('cover-brief-save'));
    await waitFor(() =>
      expect(screen.getByTestId('cover-brief-status')).toHaveTextContent('cannot be used for a cover'),
    );
    expect(screen.getByTestId('cover-brief-suggestion')).toBeInTheDocument();
  });
});

describe('briefProblem', () => {
  const err = (status: number, code: string) => new ApiError(status, code, 'technical');
  it('maps the writer answers to what a person can act on', () => {
    expect(briefProblem(err(409, 'cap_reached'))).toBe('limit');
    expect(briefProblem(err(429, 'brief_post_limit'))).toBe('today');
    expect(briefProblem(err(429, 'brief_daily_limit'))).toBe('today');
    expect(briefProblem(err(429, 'busy'))).toBe('busy');
    expect(briefProblem(err(409, 'already_running'))).toBe('busy');
    expect(briefProblem(err(429, 'other'))).toBe('busy');
    expect(briefProblem(err(503, 'no_api_key'))).toBe('unavailable');
    expect(briefProblem(err(404, 'not_found'))).toBe('unavailable');
    expect(briefProblem(err(500, 'x'))).toBe('unavailable');
    expect(briefProblem(new TypeError('network'))).toBe('unavailable');
  });
});
