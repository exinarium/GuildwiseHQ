import type { ChatDto, ThreadMessageDto } from '@aom/shared';
import { Callout } from '../ui.tsx';

type KeyOfChat = NonNullable<ChatDto['apiKey']>;

const STATE: Record<KeyOfChat['status'], string> = {
  active: '',
  revoked: ', which is revoked',
  expired: ', which has expired',
};

/** The top of an API key's chat with Ada: which key holds it (its name only, never a prefix or secret). */
export function KeyChatBanner({ apiKey }: { apiKey: KeyOfChat }) {
  return (
    <Callout tone={apiKey.status === 'active' ? 'info' : 'warning'} role="note" data-testid="key-chat-banner">
      This chat belongs to the API key "{apiKey.name}"{STATE[apiKey.status]}. The key holds it: replies are
      sent only through the API.
    </Callout>
  );
}

/** The key messages Ada gave up on, as the system messages that record it name them. */
export function keyFailedMessageIds(messages: ThreadMessageDto[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const m of messages) {
    if (m.authorKind !== 'system') continue;
    const failed = (m.data as { keyMessagesFailed?: { messageIds?: unknown } }).keyMessagesFailed;
    if (Array.isArray(failed?.messageIds)) for (const id of failed.messageIds) ids.add(String(id));
  }
  return ids;
}
