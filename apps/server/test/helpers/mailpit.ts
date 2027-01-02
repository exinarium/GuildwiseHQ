// Mailpit is shared with other projects: always filter by recipient (use unique addresses per test).
const API = process.env.MAILPIT_API ?? 'http://127.0.0.1:8025/api/v1';

export interface MailpitMessage {
  ID: string;
  Subject: string;
  To: Array<{ Address: string }>;
  Created: string;
}

export async function messagesTo(email: string): Promise<MailpitMessage[]> {
  const res = await fetch(`${API}/search?query=${encodeURIComponent(`to:${email}`)}`);
  const body = (await res.json()) as { messages?: MailpitMessage[] };
  return (body.messages ?? []).filter((m) =>
    m.To.some((t) => t.Address.toLowerCase() === email.toLowerCase()),
  );
}

export async function waitForMessages(email: string, count = 1, timeoutMs = 5000): Promise<MailpitMessage[]> {
  const start = Date.now();
  for (;;) {
    const msgs = await messagesTo(email);
    if (msgs.length >= count) return msgs;
    if (Date.now() - start > Math.max(timeoutMs, 30_000))
      throw new Error(`timed out waiting for ${count} mail(s) to ${email}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function messageText(id: string): Promise<string> {
  const res = await fetch(`${API}/message/${id}`);
  const body = (await res.json()) as { Text: string };
  return body.Text;
}

/** The subject of the new-workstation notice (`newWorkstationMail`). */
export const NEW_WORKSTATION_SUBJECT = 'A new computer was added to your account';

/** Every mail except new-workstation notices: the mails an invitation link can be in. */
const isInvitationMail = (m: MailpitMessage) => m.Subject !== NEW_WORKSTATION_SUBJECT;

/** The mails to `email` that can hold an invitation (new-workstation notices left out). */
export async function invitationMailsTo(email: string): Promise<MailpitMessage[]> {
  return (await messagesTo(email)).filter(isInvitationMail);
}

/** How many invitation mails `email` has received, new-workstation notices not counted (`before` for `latestInviteToken`). */
export async function invitationCount(email: string): Promise<number> {
  return (await invitationMailsTo(email)).length;
}

/** The invitation token from the newest invitation mail to `email`, once at least `count` invitation mails arrived. */
export async function latestInviteToken(email: string, origin: string, count = 1): Promise<string> {
  const link = new RegExp(`${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/invite/([A-Za-z0-9_-]+)`);
  const start = Date.now();
  let text = '';
  for (;;) {
    // every pairing mails the account too (release-readiness O3): that notice is never the invitation, and it may
    // arrive before or after it, so it counts neither toward `count` nor as the newest mail
    const msgs = await invitationMailsTo(email);
    if (msgs.length >= count) {
      // by time, not by string: Mailpit drops trailing zeros in the fraction ('.5Z' is older than '.51Z')
      const newest = [...msgs].sort((a, b) => Date.parse(b.Created) - Date.parse(a.Created))[0];
      text = newest ? await messageText(newest.ID) : '';
      const m = link.exec(text);
      if (m) return m[1] as string;
    }
    if (Date.now() - start > 30_000)
      throw new Error(`no invite link in ${count} invitation mail(s) to ${email}: ${text}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The Reply-To addresses of a stored message. */
export async function replyToOf(id: string): Promise<string[]> {
  const res = await fetch(`${API}/message/${id}`);
  const body = (await res.json()) as { ReplyTo?: Array<{ Address: string }> };
  return (body.ReplyTo ?? []).map((a) => a.Address);
}
