import { BASE_URL, MAILPIT_API, PORT } from './env.ts';

interface MailSummary {
  ID: string;
  To: { Address: string }[];
  Subject: string;
  Created: string;
}

/** True when the text links to another concurrent run's server (a local port that is not ours) and not to ours. */
export function isOtherRunsMail(text: string): boolean {
  if (text.includes(BASE_URL)) return false;
  for (const m of text.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)/g))
    if (Number(m[1]) !== PORT) return true;
  return false;
}

/** Waits for a message to `to` in the (shared) Mailpit and returns its text body. */
export async function waitForMail(
  to: string,
  timeoutMs = 15_000,
): Promise<{ subject: string; text: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${MAILPIT_API}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}&limit=5`);
    const body = (await res.json()) as { messages?: MailSummary[] };
    for (const msg of body.messages ?? []) {
      const full = (await (await fetch(`${MAILPIT_API}/api/v1/message/${msg.ID}`)).json()) as {
        Text: string;
      };
      if (!isOtherRunsMail(full.Text)) return { subject: msg.Subject, text: full.Text };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`no mail for ${to} within ${timeoutMs} ms`);
}

export async function deleteMailFor(to: string): Promise<void> {
  await fetch(`${MAILPIT_API}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`, { method: 'DELETE' });
}

/** Waits for a message to `to` whose subject matches `subject`, and returns its subject and text body. */
export async function waitForMailMatching(
  to: string,
  subject: RegExp,
  timeoutMs = 20_000,
): Promise<{ subject: string; text: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${MAILPIT_API}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}&limit=50`);
    const body = (await res.json()) as { messages?: MailSummary[] };
    for (const msg of (body.messages ?? []).filter((m) => subject.test(m.Subject))) {
      const full = (await (await fetch(`${MAILPIT_API}/api/v1/message/${msg.ID}`)).json()) as {
        Text: string;
      };
      if (!isOtherRunsMail(full.Text)) return { subject: msg.Subject, text: full.Text };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`no mail for ${to} matching ${subject} within ${timeoutMs} ms`);
}
