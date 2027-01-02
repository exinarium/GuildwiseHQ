import type { DeskItemDto } from '@aom/shared';
import { Link } from 'react-router';
import { ApiError, errorMessage } from '../../api/client.ts';
import {
  useJourneyMessage,
  useSendJourneyMessage,
  useStopJourneyMessage,
} from '../../api/queries/journeys.ts';
import { Button, Callout, ErrorBox, Skeleton, useToast } from '../ui.tsx';

const PROBLEM: Record<string, string> = {
  no_address: 'The run no longer has the e-mail address from the form, so this message cannot be sent.',
  missing_answer: 'An answer the message uses is missing from the form that started the run.',
  mail_not_configured: 'Outbound mail is not set up on this server.',
  no_reply_address: 'The organization has no confirmed reply address.',
};

const DONE: Record<string, string> = {
  queued: 'Sent to the mail server queue.',
  sending: 'Being handed to the mail server.',
  accepted: 'Sent. The mail server accepted it.',
  refused: 'The mail server refused it.',
  unknown: 'It is unknown whether it went out; it is not sent again.',
  failed: 'Not sent.',
  stopped: 'Stopped. Nothing was sent.',
  held: 'Held by a sending limit.',
};

/**
 * The Desk item of a Send a message step in review mode: the message exactly as it will go out, the address masked,
 * and Send or Stop. Send carries the hash of what was shown, so a message that changed since is refused.
 */
export function MessageReview({ item }: { item: DeskItemDto }) {
  const toast = useToast();
  const data = (item.data ?? {}) as { messageId?: string; instanceId?: string };
  const id = data.messageId ?? '';
  const msg = useJourneyMessage(id || undefined);
  const send = useSendJourneyMessage(id);
  const stop = useStopJourneyMessage(id);
  const busy = send.isPending || stop.isPending;
  const fail = (e: unknown) => {
    if (e instanceof ApiError && e.code === 'message_changed') {
      toast.error('The message changed since you read it. Read it again before you send it.');
      void msg.refetch();
      return;
    }
    toast.error(errorMessage(e));
  };

  if (!id) return <p className="mt-2 text-sm text-muted">This item has no message.</p>;
  if (msg.isPending)
    return (
      <div className="mt-2 space-y-2" role="status" aria-live="polite">
        <span className="sr-only">Loading the message...</span>
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-20 w-full" />
      </div>
    );
  if (msg.isError) return <ErrorBox error={msg.error} onRetry={() => msg.refetch()} />;
  const m = msg.data;
  const p = m.preview;

  return (
    <div className="mt-2 flex flex-col gap-3" data-testid="journey-message-desk-item">
      {data.instanceId && (
        <p className="text-sm text-muted">
          <Link
            to={`/journeys/instances/${data.instanceId}`}
            className="font-medium text-brand-text underline"
          >
            Open the journey
          </Link>{' '}
          to see the run first, or read the message and decide here.
        </p>
      )}
      {m.problem && (
        <div data-testid="journey-message-problem">
          <Callout tone="warning">{PROBLEM[m.problem] ?? 'This message cannot be sent.'}</Callout>
        </div>
      )}
      {!m.canDecide && !m.problem && (
        <p className="text-sm text-fg" data-testid="journey-message-state">
          {DONE[m.status] ?? m.status}
        </p>
      )}
      {p && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-control border border-line p-3 text-sm">
          <dt className="text-subtle">To</dt>
          <dd data-testid="journey-message-to">{m.maskedTo ?? '—'}</dd>
          <dt className="text-subtle">From</dt>
          <dd data-testid="journey-message-from">{p.fromName}</dd>
          <dt className="text-subtle">Replies go to</dt>
          <dd data-testid="journey-message-reply-to">{p.replyTo}</dd>
          <dt className="text-subtle">Subject</dt>
          <dd className="font-medium" data-testid="journey-message-subject">
            {p.subject}
          </dd>
          <dt className="text-subtle">Text</dt>
          {/* plain text: answers of the person outside are shown as text, never as markup or a link */}
          <dd className="whitespace-pre-wrap break-words" data-testid="journey-message-text">
            {p.text}
          </dd>
          {p.link && (
            <>
              <dt className="text-subtle">Link</dt>
              {/* shown as text, not as a link: the reviewer reads where it goes without opening it */}
              <dd className="break-all" data-testid="journey-message-link">
                {p.link.label && <span data-testid="journey-message-link-label">{p.link.label}: </span>}
                <span data-testid="journey-message-link-url">{p.link.url}</span>
              </dd>
            </>
          )}
        </dl>
      )}
      {m.canDecide && p && (
        <div className="sticky-actions flex flex-wrap gap-2 max-md:[&>button]:flex-1">
          <Button
            loading={send.isPending}
            disabled={busy}
            data-testid="journey-message-send"
            onClick={() => send.mutate({ contentHash: p.contentHash }, { onError: fail })}
          >
            Send
          </Button>
          <Button
            variant="danger"
            loading={stop.isPending}
            disabled={busy}
            data-testid="journey-message-stop"
            onClick={() => stop.mutate(undefined, { onError: fail })}
          >
            Stop, do not send
          </Button>
        </div>
      )}
    </div>
  );
}
