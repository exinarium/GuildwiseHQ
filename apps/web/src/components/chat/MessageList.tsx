import type { ModelChoice, ThreadMessageDto } from '@aom/shared';
import { modelChoiceLabel, notAnsweredMarkerOf, parseDeskTurn, resendOfData } from '@aom/shared';
import { ArrowDown, Loader2 } from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect, useRef } from 'react';
import { chatErrorText } from '../../lib/chatErrorText.ts';
import { type ChatSegment, parseSegments } from '../../lib/chatSegments.ts';
import type { RunnerCliSource } from '../workstations/RunnerCommand.tsx';
import { AgentTurn, UserBubble } from './AgentTurn.tsx';
import { type DelegationData, delegationOf, RouteLine } from './RouteLine.tsx';
import { useStickToBottom } from './useStickToBottom.ts';

/** The model that answered, from the message data (a name, or a `{runtime, model, effort}` choice). */
export function answeredWith(data: Record<string, unknown>): string | null {
  const m = data.model;
  if (typeof m === 'string') return m;
  if (m && typeof m === 'object' && 'model' in m && 'runtime' in m) return modelChoiceLabel(m as ModelChoice);
  return null;
}

/**
 * A route or result line the server posted for a delegated request. Ada's closing note on it (`final`) is her own words
 * and stays a normal turn.
 */
function delegationLine(m: ThreadMessageDto): DelegationData | null {
  const d = delegationOf(m.data);
  return d && !d.final ? d : null;
}

/**
 * The owner messages marked not answered (by a system marker message), the ones sent again ("Send again" posts a new message
 * with `data.resendOf`), and the ids of the user messages in the list (a marker whose message is shown is not drawn itself).
 */
export function notAnsweredOf(messages: ThreadMessageDto[]): {
  /** Message id -> why its turn was cut off (the server's reason, if it recorded one). */
  notAnswered: ReadonlyMap<string, string | undefined>;
  resent: ReadonlySet<string>;
  userIds: ReadonlySet<string>;
} {
  const notAnswered = new Map<string, string | undefined>();
  const resent = new Set<string>();
  const userIds = new Set<string>();
  for (const m of messages) {
    if (m.authorKind === 'user') {
      userIds.add(m.id);
      const of = resendOfData(m.data);
      if (of) resent.add(of);
    } else if (m.authorKind === 'system') {
      const marker = notAnsweredMarkerOf(m.data);
      if (marker) notAnswered.set(marker.messageId, marker.reason);
    }
  }
  return { notAnswered, resent, userIds };
}

/** Why a message was not answered, as the owner reads it ("Stopped." is not a failure reason worth repeating). */
export function notAnsweredReason(
  reason: string | undefined,
  ceoName?: string,
  w: RunnerCliSource = null,
): string | undefined {
  if (!reason || reason === 'cancelled') return undefined;
  return chatErrorText(reason, ceoName, w);
}

/** The turn being streamed right now. */
export interface StreamTurn {
  segments: ChatSegment[];
  startedAt: number;
}

export function MessageList({
  messages,
  agentName,
  agentId,
  showModel,
  failedIds,
  onResend,
  busy,
  pending,
  stream,
  empty,
  hasOlder,
  loadingOlder,
  olderError,
  onLoadOlder,
  ceoName,
  ceoCli,
}: {
  messages: ThreadMessageDto[];
  agentName: string;
  /** The CEO's name, for reasons that name it (Ada when absent). */
  ceoName?: string | undefined;
  /** The CEO's workstation (what it reported), for the runner command in a reason. */
  ceoCli?: RunnerCliSource;
  agentId?: string | undefined;
  /** CEO chat: show the model chip on agent turns. */
  showModel: boolean;
  /** A key's chat: the user messages Ada gave up on. */
  failedIds?: ReadonlySet<string> | undefined;
  /** "Send again" on a message that was not answered (absent: the notice shows without the button). */
  onResend?: ((m: ThreadMessageDto) => void) | undefined;
  /** A reply is being written: "Send again" waits. */
  busy?: boolean | undefined;
  pending: { id: string; body: string } | null;
  stream: StreamTurn | null;
  empty: ReactNode;
  hasOlder: boolean;
  loadingOlder: boolean;
  olderError?: string | null;
  onLoadOlder: () => Promise<boolean> | void;
}) {
  const log = useRef<HTMLDivElement>(null);
  const { notAnswered, resent, userIds } = notAnsweredOf(messages);
  const last = messages[messages.length - 1];
  const streamText = stream
    ? stream.segments.length +
      stream.segments.reduce((n, s) => n + (s.type === 'text' ? s.text.length : 0), 0)
    : -1;
  const stick = useStickToBottom(
    log,
    `${last?.id ?? ''}|${pending?.id ?? ''}|${streamText}|${stream ? 1 : 0}`,
  );

  // Sending a message always brings you to it, even when you had scrolled up.
  const pendingId = pending?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when a new message is sent
  useEffect(() => {
    if (pendingId) stick.toBottom();
  }, [pendingId]);

  // Keep the reader's place when earlier messages are put above them.
  const anchor = useRef<{ h: number; first: string | undefined } | null>(null);
  const first = messages[0]?.id;
  useLayoutEffect(() => {
    const el = log.current;
    const a = anchor.current;
    if (el && a && a.first !== first) {
      el.scrollTop += el.scrollHeight - a.h;
      anchor.current = null;
    }
  }, [first]);
  const loadOlder = () => {
    const el = log.current;
    if (el) anchor.current = { h: el.scrollHeight, first };
    // A failed page load must not leave a stale anchor that would jump the scroll on the next unrelated prepend.
    void Promise.resolve(onLoadOlder()).then((ok) => {
      if (ok === false) anchor.current = null;
    });
  };

  const showPending = pending && !messages.some((m) => m.data.clientMsgId === pending.id);
  const nothing = messages.length === 0 && !showPending && !stream;
  return (
    <div className="relative flex min-h-40 min-w-0 flex-1 flex-col">
      <div
        ref={log}
        role="log"
        aria-label="Conversation"
        onScroll={() => {
          stick.onScroll();
          const el = log.current;
          if (el && el.scrollTop < 120 && hasOlder && !loadingOlder) loadOlder();
        }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 py-3 max-md:px-0"
      >
        {nothing ? (
          empty
        ) : (
          <ul className="mx-auto flex w-full max-w-3xl flex-col gap-5">
            {(hasOlder || loadingOlder) && (
              <li className="flex justify-center">
                <button
                  type="button"
                  onClick={loadOlder}
                  disabled={loadingOlder}
                  data-testid="load-older"
                  className="inline-flex min-h-9 items-center gap-2 rounded-full border border-line px-3 text-xs text-muted hover:bg-sunken"
                >
                  {loadingOlder && <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />}
                  {loadingOlder ? 'Loading earlier messages…' : 'Load earlier messages'}
                </button>
              </li>
            )}
            {olderError && (
              <li role="alert" className="text-center text-xs text-danger">
                {olderError}
              </li>
            )}
            {messages.map((m) =>
              m.authorKind === 'user' ? (
                <UserBubble
                  key={m.id}
                  anchorId={m.id}
                  body={m.body}
                  at={m.createdAt}
                  queued={m.data.queued === true}
                  fromPhone={m.data.via === 'phone'}
                  failed={failedIds?.has(m.id) === true}
                  {...(notAnswered.has(m.id)
                    ? {
                        notAnswered: {
                          resent: resent.has(m.id),
                          reason: notAnsweredReason(notAnswered.get(m.id), ceoName, ceoCli),
                          onResend: onResend ? () => onResend(m) : undefined,
                          disabled: busy,
                        },
                      }
                    : {})}
                />
              ) : m.authorKind === 'system' &&
                notAnsweredMarkerOf(m.data) &&
                userIds.has(
                  (notAnsweredMarkerOf(m.data) as { messageId: string }).messageId,
                ) ? null : m.authorKind === 'system' ? (
                <li
                  key={m.id}
                  data-testid="chat-message"
                  data-author-kind="system"
                  className="text-center text-xs text-subtle"
                >
                  {m.body}
                </li>
              ) : delegationLine(m) ? (
                <RouteLine
                  key={m.id}
                  body={m.body}
                  delegation={delegationLine(m) as DelegationData}
                  result={typeof m.data.result === 'string' ? m.data.result : undefined}
                  untrusted={m.data.untrusted === true}
                />
              ) : (
                <AgentTurn
                  key={m.id}
                  name={m.authorName ?? agentName}
                  agentId={m.authorAgentId ?? agentId}
                  body={m.body}
                  segments={parseSegments(m.data)}
                  desk={parseDeskTurn(m.data)}
                  at={m.createdAt}
                  model={showModel ? answeredWith(m.data) : null}
                />
              ),
            )}
            {showPending && pending && <UserBubble body={pending.body} />}
            {stream && (
              <AgentTurn
                testId="chat-streaming"
                aria-live="polite"
                name={agentName}
                agentId={agentId}
                body=""
                segments={stream.segments}
                live={{ startedAt: stream.startedAt }}
              />
            )}
          </ul>
        )}
      </div>
      {stick.away && (
        <button
          type="button"
          onClick={() => stick.toBottom(true)}
          data-testid="jump-to-latest"
          className="absolute bottom-3 left-1/2 inline-flex min-h-10 -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-surface px-3.5 text-sm font-medium text-fg shadow-md hover:bg-sunken"
        >
          <ArrowDown aria-hidden="true" className="size-4" />
          {stick.unseen ? 'New messages' : 'Jump to latest'}
        </button>
      )}
    </div>
  );
}
