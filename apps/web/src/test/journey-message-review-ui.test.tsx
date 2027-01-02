import type { DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstanceMessage, InstanceView } from '../api/queries/journeys.ts';
import { isJourneyDeskSubkind, JourneyDeskItem } from '../components/JourneyDeskItem.tsx';
import { InstanceHistory } from '../components/journeys/InstanceHistory.tsx';
import { ReplyAddressCard } from '../components/orgsettings/ReplyAddressCard.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { ConfirmReplyAddress } from '../pages/ConfirmReplyAddress.tsx';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const M1 = '0192f3a0-0000-7000-8000-0000000000c1';
const I1 = '0192f3a0-0000-7000-8000-0000000000b1';
const HASH = 'a'.repeat(64);

type Handler = (url: string, init: RequestInit) => Response | undefined;
let calls: Array<{ method: string; url: string; body: unknown }>;
let handler: Handler;

beforeEach(() => {
  calls = [];
  handler = () => undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return handler(url, init) ?? json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function wrap(ui: React.ReactNode, path = '/') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const reviewItem = (): DeskItemDto =>
  ({
    id: 'd1',
    kind: 'question',
    subkind: 'journey_message_review',
    status: 'open',
    canAnswer: true,
    title: 'A message waits for you',
    data: { messageId: M1, instanceId: I1, stepId: 's1' },
  }) as unknown as DeskItemDto;

const reviewView = (over: Record<string, unknown> = {}) => ({
  id: M1,
  status: 'review',
  mode: 'review',
  stepId: 's1',
  stepLabel: 'Invite to an interview',
  maskedTo: 'j***@e***.com',
  approvedBy: null,
  result: null,
  canDecide: true,
  preview: {
    fromName: 'Acme Software',
    replyTo: 'jobs@acme.example',
    subject: 'Your application, Jane',
    text: 'Hello <b>Jane</b>,\nbook a time: https://evil.example/x',
    // the server's shape (GET /api/journey-messages/:id): the url and the label the mail shows
    link: { url: 'https://cal.com/acme/interview', label: 'Book a time' },
    contentHash: HASH,
  },
  ...over,
});

const messageCalls = (suffix: string) => calls.filter((c) => c.method === 'POST' && c.url.endsWith(suffix));

describe('the Desk item of a message to review', () => {
  it('is a journey Desk item, so the generic answer form stays away', () => {
    expect(isJourneyDeskSubkind('journey_message_review')).toBe(true);
  });

  it('shows the rendered message with the address masked, as plain text (AC: review shows the full message)', async () => {
    handler = (url) => (url === `/api/journey-messages/${M1}` ? json(reviewView()) : undefined);
    wrap(<JourneyDeskItem item={reviewItem()} />);
    expect(await screen.findByTestId('journey-message-subject')).toHaveTextContent('Your application, Jane');
    expect(screen.getByTestId('journey-message-to')).toHaveTextContent('j***@e***.com');
    expect(screen.getByTestId('journey-message-from')).toHaveTextContent('Acme Software');
    expect(screen.getByTestId('journey-message-reply-to')).toHaveTextContent('jobs@acme.example');
    expect(screen.getByTestId('journey-message-link')).toHaveTextContent(
      'Book a time: https://cal.com/acme/interview',
    );
    expect(screen.getByTestId('journey-message-link-url')).toHaveTextContent(
      'https://cal.com/acme/interview',
    );
    const text = screen.getByTestId('journey-message-text');
    // answers are shown as text: no markup, no link is made of a URL in an answer
    expect(text.textContent).toContain('<b>Jane</b>');
    expect(text.querySelector('b, a')).toBeNull();
    expect(screen.queryAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([
      `/journeys/instances/${I1}`,
    ]);
    // nothing is sent by showing it
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('shows a link without a label as its url, and no link row when the step has no link', async () => {
    const noLabel = reviewView({
      preview: { ...reviewView().preview, link: { url: 'https://cal.com/acme/interview', label: '' } },
    });
    handler = (url) => (url === `/api/journey-messages/${M1}` ? json(noLabel) : undefined);
    const first = wrap(<JourneyDeskItem item={reviewItem()} />);
    expect(await screen.findByTestId('journey-message-link')).toHaveTextContent(
      /^https:\/\/cal\.com\/acme\/interview$/,
    );
    expect(screen.queryByTestId('journey-message-link-label')).toBeNull();
    first.unmount();

    const noLink = reviewView({ preview: { ...reviewView().preview, link: null } });
    handler = (url) => (url === `/api/journey-messages/${M1}` ? json(noLink) : undefined);
    wrap(<JourneyDeskItem item={reviewItem()} />);
    expect(await screen.findByTestId('journey-message-subject')).toBeInTheDocument();
    expect(screen.queryByTestId('journey-message-link')).toBeNull();
    expect(screen.getByTestId('journey-message-send')).toBeEnabled();
  });

  it('sends with the hash of what was shown', async () => {
    handler = (url, init) => {
      if (init.method === 'POST') return json({ ...reviewView(), status: 'queued', preview: undefined });
      return url === `/api/journey-messages/${M1}` ? json(reviewView()) : undefined;
    };
    wrap(<JourneyDeskItem item={reviewItem()} />);
    await userEvent.click(await screen.findByTestId('journey-message-send'));
    await waitFor(() => expect(messageCalls('/send')).toHaveLength(1));
    expect(messageCalls('/send')[0]).toMatchObject({
      url: `/api/journey-messages/${M1}/send`,
      body: { contentHash: HASH },
    });
    expect(messageCalls('/stop')).toHaveLength(0);
  });

  it('stops without sending (AC: stopping sends nothing)', async () => {
    handler = (url, init) => {
      if (init.method === 'POST') return json({ ...reviewView(), status: 'stopped' });
      return url === `/api/journey-messages/${M1}` ? json(reviewView()) : undefined;
    };
    wrap(<JourneyDeskItem item={reviewItem()} />);
    await userEvent.click(await screen.findByTestId('journey-message-stop'));
    await waitFor(() => expect(messageCalls('/stop')).toHaveLength(1));
    expect(messageCalls('/send')).toHaveLength(0);
  });

  it('reads the message again when it changed since it was shown', async () => {
    handler = (url, init) => {
      if (init.method === 'POST')
        return json({ error: { code: 'message_changed', message: 'The message changed' } }, 409);
      return url === `/api/journey-messages/${M1}` ? json(reviewView()) : undefined;
    };
    wrap(<JourneyDeskItem item={reviewItem()} />);
    await userEvent.click(await screen.findByTestId('journey-message-send'));
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === 'GET' && c.url === `/api/journey-messages/${M1}`).length,
      ).toBeGreaterThan(1),
    );
    expect(await screen.findByText(/changed since you read it/)).toBeInTheDocument();
  });

  it('offers no Send when the message cannot be sent, and says why', async () => {
    handler = (url) =>
      url === `/api/journey-messages/${M1}`
        ? json(reviewView({ canDecide: false, preview: null, problem: 'no_address' }))
        : undefined;
    wrap(<JourneyDeskItem item={reviewItem()} />);
    expect(await screen.findByTestId('journey-message-problem')).toHaveTextContent(
      /no longer has the e-mail/,
    );
    expect(screen.queryByTestId('journey-message-send')).toBeNull();
    expect(screen.queryByTestId('journey-message-stop')).toBeNull();
  });

  it('shows what became of a message already decided, without buttons', async () => {
    handler = (url) =>
      url === `/api/journey-messages/${M1}`
        ? json(reviewView({ status: 'accepted', canDecide: false, preview: null }))
        : undefined;
    wrap(<JourneyDeskItem item={reviewItem()} />);
    expect(await screen.findByTestId('journey-message-state')).toHaveTextContent(/accepted/);
    expect(screen.queryByTestId('journey-message-send')).toBeNull();
  });

  it('shows the error when the message cannot be loaded', async () => {
    handler = (url) =>
      url === `/api/journey-messages/${M1}`
        ? json({ error: { code: 'not_found', message: 'not found' } }, 404)
        : undefined;
    wrap(<JourneyDeskItem item={reviewItem()} />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByTestId('journey-message-send')).toBeNull();
  });
});

describe('the message in the run history', () => {
  const visit = (message: InstanceMessage | null): InstanceView['history'][number] => ({
    visit: 2,
    stepId: 's1',
    stepLabel: 'Invite to an interview',
    handoffId: null,
    status: 'done',
    cardId: null,
    cardRef: null,
    playbookThreadId: null,
    enteredAt: '2027-01-01T10:00:00.000Z',
    startedAt: '2027-01-01T10:00:00.000Z',
    endedAt: '2027-01-01T10:05:00.000Z',
    message,
  });
  const base: InstanceMessage = {
    mode: 'review',
    status: 'accepted',
    holdReason: null,
    failReason: null,
    maskedTo: 'j***@e***.com',
    smtpCode: 250,
    smtpStatus: '2.0.0',
    approvedBy: 'Pat Owner',
    approvedAt: '2027-01-01T10:04:00.000Z',
    stoppedBy: null,
    at: '2027-01-01T10:05:00.000Z',
  };

  it('shows result, mode, approver, relay code and the masked address (AC: history)', () => {
    wrap(<InstanceHistory history={[visit(base)]} />);
    const line = screen.getByTestId('journey-history-message');
    expect(screen.getByTestId('journey-history-message-status')).toHaveTextContent(
      /accepted by the mail server/,
    );
    expect(line).toHaveTextContent('Review first');
    expect(line).toHaveTextContent('to j***@e***.com');
    expect(line).toHaveTextContent('approved by Pat Owner');
    expect(line).toHaveTextContent('mail server code 250 (2.0.0)');
    expect(screen.getByText('Invite to an interview')).toBeInTheDocument();
  });

  it('shows a refused, a stopped and a failed message with who or why', () => {
    wrap(
      <InstanceHistory
        history={[
          {
            ...visit({ ...base, mode: 'automatic', status: 'refused', smtpCode: 550, approvedBy: null }),
            visit: 1,
          },
          {
            ...visit({ ...base, status: 'stopped', smtpCode: null, approvedBy: null, stoppedBy: 'Sam' }),
            visit: 2,
          },
          {
            ...visit({
              ...base,
              status: 'failed',
              failReason: 'no_address',
              smtpCode: null,
              approvedBy: null,
            }),
            visit: 3,
          },
        ]}
      />,
    );
    const [refused, stopped, failed] = screen.getAllByTestId('journey-history-message');
    expect(refused).toHaveTextContent(/Refused by the mail server/);
    expect(refused).toHaveTextContent('Automatic');
    expect(refused).toHaveTextContent('mail server code 550');
    expect(stopped).toHaveTextContent('stopped by Sam');
    expect(failed).toHaveTextContent(/no e-mail address/);
  });

  it('shows no message line for a step without a message (older server or other step)', () => {
    wrap(<InstanceHistory history={[visit(null)]} />);
    expect(screen.queryByTestId('journey-history-message')).toBeNull();
  });
});

describe('the reply address card', () => {
  const state = (over: Record<string, unknown> = {}) => ({
    address: null,
    verified: false,
    pending: null,
    ...over,
  });

  it('asks for a new address and shows it as pending', async () => {
    handler = (url, init) => {
      if (url !== '/api/org/reply-address') return undefined;
      if (init.method === 'PUT') return json(state({ pending: 'jobs@acme.example' }));
      return json(state());
    };
    wrap(<ReplyAddressCard />);
    expect(await screen.findByTestId('reply-address-none')).toBeInTheDocument();
    await userEvent.type(screen.getByTestId('reply-address-input'), 'jobs@acme.example');
    await userEvent.click(screen.getByTestId('reply-address-save'));
    await waitFor(() => expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1));
    expect(calls.find((c) => c.method === 'PUT')).toMatchObject({ body: { address: 'jobs@acme.example' } });
    expect(await screen.findByTestId('reply-address-pending')).toHaveTextContent('jobs@acme.example');
  });

  it('refuses something that is not one plain address without asking the server', async () => {
    handler = (url) => (url === '/api/org/reply-address' ? json(state()) : undefined);
    wrap(<ReplyAddressCard />);
    await screen.findByTestId('reply-address-none');
    await userEvent.type(screen.getByTestId('reply-address-input'), 'a@b.com, c@d.com');
    await userEvent.click(screen.getByTestId('reply-address-save'));
    expect(await screen.findByText(/one plain e-mail address/)).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
  });

  it('shows the server refusal (mail not set up) on the field', async () => {
    handler = (url, init) => {
      if (url !== '/api/org/reply-address') return undefined;
      if (init.method === 'PUT')
        return json(
          { error: { code: 'mail_not_configured', message: 'outbound mail is not set up on this server' } },
          409,
        );
      return json(state());
    };
    wrap(<ReplyAddressCard />);
    await screen.findByTestId('reply-address-none');
    await userEvent.type(screen.getByTestId('reply-address-input'), 'jobs@acme.example');
    await userEvent.click(screen.getByTestId('reply-address-save'));
    expect(await screen.findByText(/outbound mail is not set up/)).toBeInTheDocument();
  });

  it('shows a confirmed address and removes it', async () => {
    handler = (url, init) => {
      if (url !== '/api/org/reply-address') return undefined;
      if (init.method === 'DELETE') return json(state());
      return json(state({ address: 'jobs@acme.example', verified: true }));
    };
    wrap(<ReplyAddressCard />);
    expect(await screen.findByTestId('reply-address-confirmed')).toHaveTextContent('jobs@acme.example');
    await userEvent.click(screen.getByTestId('reply-address-remove'));
    await waitFor(() => expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1));
    expect(await screen.findByTestId('reply-address-none')).toBeInTheDocument();
  });
});

describe('the reply address confirmation page', () => {
  it('confirms only on the button, with the token of the link', async () => {
    handler = (url) => (url === '/api/public/reply-address/confirm' ? json({ ok: true }) : undefined);
    wrap(<ConfirmReplyAddress />, '/confirm-reply-address?token=abc.def.ghi1234');
    expect(calls).toHaveLength(0);
    await userEvent.click(screen.getByTestId('confirm-reply-address-button'));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: '/api/public/reply-address/confirm',
      body: { token: 'abc.def.ghi1234' },
    });
    expect(await screen.findByText('The reply address is confirmed')).toBeInTheDocument();
  });

  it('shows the same message for any refusal', async () => {
    handler = (url) =>
      url === '/api/public/reply-address/confirm'
        ? json({ error: { code: 'invalid_link', message: 'invalid' } }, 400)
        : undefined;
    wrap(<ConfirmReplyAddress />, '/confirm-reply-address?token=abc.def.ghi1234');
    await userEvent.click(screen.getByTestId('confirm-reply-address-button'));
    expect(await screen.findByText('This link is no longer valid')).toBeInTheDocument();
  });

  it('says the link is not valid when it has no token', () => {
    wrap(<ConfirmReplyAddress />, '/confirm-reply-address');
    expect(screen.getByText('This link is no longer valid')).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });
});
