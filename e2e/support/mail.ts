import { BASE_URL, MAIL_TAG, MAILPIT_API, PORT } from './env.ts';
import { withWaitBudget } from './wait-budget.ts';

/**
 * Mail of a run. Concurrent runs share one Mailpit, so every helper here acts only on this run's messages:
 *
 * - An address with the run tag (`runEmail('member')` = `member+<tag>@e2e.test`): address scope. Only messages whose
 *   `To` is exactly that address are this run's.
 * - An `@e2e.test` address without the run tag: refused. It is shared between runs; use `runEmail(...)`.
 * - Any other address (display addresses such as `@demo.local` that guide screenshots and videos show): origin scope.
 *   A message is this run's only when its text links to this run's `BASE_URL` (with a port boundary). Messages without
 *   such a link are never returned and never deleted.
 *
 * Rules: never call `DELETE /api/v1/search`, and never call `DELETE /api/v1/messages` without IDs (Mailpit then deletes
 * ALL messages). Specs never call the Mailpit API directly; they use these helpers.
 */

interface MailSummary {
  ID: string;
  To: { Address: string }[] | null;
  Subject: string;
}

export interface MailRun {
  /** Mailpit API base, e.g. http://127.0.0.1:8025. */
  api: string;
  /** The run's mail tag (lower case). */
  tag: string;
  /** The run's server origin, e.g. http://localhost:4321. */
  baseUrl: string;
  port: number;
  fetch?: typeof fetch;
}

export interface Mail {
  subject: string;
  text: string;
}

export interface MailDetail extends Mail {
  html: string;
  fromName: string;
  fromAddress: string;
  replyTo: string[];
  raw: string;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when `text` links to `baseUrl` itself (not to a longer port such as :43210 for :4321). */
function linksTo(text: string, baseUrl: string): boolean {
  return new RegExp(`${escapeRe(baseUrl)}(?![0-9])`).test(text);
}

/** GWP-166 rule: the text links to another local server port and not to ours. */
function otherRunsMail(text: string, baseUrl: string, port: number): boolean {
  if (linksTo(text, baseUrl)) return false;
  for (const m of text.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)(?![0-9])/g))
    if (Number(m[1]) !== port) return true;
  return false;
}

const SEARCH_PAGE = 200;

export function mailbox(run: MailRun) {
  const f = run.fetch ?? fetch;
  const tag = run.tag.toLowerCase();

  function scope(to: string): { address: string; mode: 'address' | 'origin' } {
    const address = to.trim().toLowerCase();
    const local = address.split('@')[0] ?? '';
    if (local.endsWith(`+${tag}`)) return { address, mode: 'address' };
    if (address.endsWith('@e2e.test'))
      throw new Error(`${to} is shared between runs: use runEmail('${local.replace(/\+.*$/, '')}')`);
    return { address, mode: 'origin' };
  }

  async function json<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await f(url, init);
    if (!res.ok) throw new Error(`Mailpit ${init?.method ?? 'GET'} ${url}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async function textOf(id: string): Promise<string> {
    return (await json<{ Text: string }>(`${run.api}/api/v1/message/${encodeURIComponent(id)}`)).Text ?? '';
  }

  /** This run's messages to `to`, newest first, each with its text. */
  async function messages(to: string): Promise<{ id: string; subject: string; text: string }[]> {
    const { address, mode } = scope(to);
    const query = encodeURIComponent(`to:${address}`);
    const found: MailSummary[] = [];
    for (let start = 0; ; start += SEARCH_PAGE) {
      const body = await json<{ messages?: MailSummary[]; messages_count?: number }>(
        `${run.api}/api/v1/search?query=${query}&start=${start}&limit=${SEARCH_PAGE}`,
      );
      const page = body.messages ?? [];
      found.push(...page);
      if (page.length < SEARCH_PAGE) break;
    }
    const out: { id: string; subject: string; text: string }[] = [];
    for (const m of found) {
      // Mailpit's to: is a substring match; keep only messages to exactly this address
      if (!(m.To ?? []).some((t) => t.Address.trim().toLowerCase() === address)) continue;
      const text = await textOf(m.ID);
      if (mode === 'origin' && !linksTo(text, run.baseUrl)) continue;
      out.push({ id: m.ID, subject: m.Subject, text });
    }
    return out;
  }

  async function waitFor(to: string, subject: RegExp | undefined, timeoutMs: number): Promise<Mail> {
    scope(to); // refuse a shared address at once, not after the timeout
    return withWaitBudget(timeoutMs, async () => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        for (const m of await messages(to))
          if ((!subject || subject.test(m.subject)) && !otherRunsMail(m.text, run.baseUrl, run.port))
            return { subject: m.subject, text: m.text };
        if (Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error(`no mail for ${to}${subject ? ` matching ${subject}` : ''} within ${timeoutMs} ms`);
    });
  }

  return {
    /** Waits for a message to `to` of this run and returns its subject and text body. */
    waitForMail(to: string, timeoutMs = 15_000): Promise<Mail> {
      return waitFor(to, undefined, timeoutMs);
    },
    /** Waits for a message to `to` of this run whose subject matches `subject`. */
    waitForMailMatching(to: string, subject: RegExp, timeoutMs = 20_000): Promise<Mail> {
      return waitFor(to, subject, timeoutMs);
    },
    /** This run's messages to `to` right now (no waiting), newest first; for "nothing was mailed" checks. */
    async runMail(to: string): Promise<Mail[]> {
      return (await messages(to))
        .filter((m) => !otherRunsMail(m.text, run.baseUrl, run.port))
        .map((m) => ({ subject: m.subject, text: m.text }));
    },
    /** This run's messages to `to` with sender, Reply-To, raw headers and HTML part (no waiting), newest first. */
    async runMailDetail(to: string): Promise<MailDetail[]> {
      const out: MailDetail[] = [];
      for (const m of await messages(to)) {
        if (otherRunsMail(m.text, run.baseUrl, run.port)) continue;
        const d = await json<{
          From?: { Name: string; Address: string };
          ReplyTo?: { Name: string; Address: string }[];
          HTML?: string;
          Text?: string;
        }>(`${run.api}/api/v1/message/${encodeURIComponent(m.id)}`);
        const raw = await f(`${run.api}/api/v1/message/${encodeURIComponent(m.id)}/raw`);
        out.push({
          subject: m.subject,
          text: d.Text ?? m.text,
          html: d.HTML ?? '',
          fromName: d.From?.Name ?? '',
          fromAddress: d.From?.Address ?? '',
          replyTo: (d.ReplyTo ?? []).map((r) => r.Address),
          raw: raw.ok ? await raw.text() : '',
        });
      }
      return out;
    },
    /** Deletes this run's messages to `to`, by their IDs. Never touches another run's mail. */
    async deleteMailFor(to: string): Promise<void> {
      const ids = (await messages(to)).map((m) => m.id);
      if (ids.length === 0) return; // an empty IDs list makes Mailpit delete ALL messages
      const res = await f(`${run.api}/api/v1/messages`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ IDs: ids }),
      });
      if (!res.ok) throw new Error(`Mailpit DELETE messages: HTTP ${res.status}`);
    },
  };
}

const own = mailbox({ api: MAILPIT_API, tag: MAIL_TAG, baseUrl: BASE_URL, port: PORT });
export const { waitForMail, waitForMailMatching, runMail, runMailDetail, deleteMailFor } = own;

/** True when the text links to another concurrent run's server (a local port that is not ours) and not to ours. */
export function isOtherRunsMail(text: string): boolean {
  return otherRunsMail(text, BASE_URL, PORT);
}
