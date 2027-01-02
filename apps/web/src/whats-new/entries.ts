import { type MeResponse, withCeoName } from '@aom/shared';
import { type Block, type Inline, parseBlocks } from '../help/markdown.ts';

export type Audience = 'all' | 'owner' | 'admin' | 'superadmin';

export interface WhatsNewEntry {
  /** The file name without `.md`: stable, and what the server remembers as "seen". */
  id: string;
  title: string;
  /** `YYYY-MM-DD`. */
  date: string;
  audience: Audience;
  /** Deep link to a help article, `/help/<slug>` or `/help/<slug>#anchor`. */
  help?: string;
  /** The release (`1.2.0`) this entry belongs to, when it is pinned to one: used by the public release page, not by the popup. */
  release?: string;
  /** The video (its slug) the entry is about: the app offers the entry only while that video is shown. */
  video?: string;
  blocks: Block[];
  /** Plain body, for tests. */
  body: string;
}

const AUDIENCES: readonly Audience[] = ['all', 'owner', 'admin', 'superadmin'];

/** Reads one entry file: a small frontmatter (title, date, audience, help, release, video) and a markdown body. */
export function parseEntry(id: string, src: string): WhatsNewEntry {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
  const raw: Record<string, string> = {};
  for (const line of (m?.[1] ?? '').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    // a trailing "# comment" after the value is allowed (the README shows the format that way)
    raw[line.slice(0, i).trim()] = line
      .slice(i + 1)
      .replace(/\s+#\s.*$/, '')
      .trim();
  }
  const body = (m ? src.slice(m[0].length) : src).trim();
  const audience = AUDIENCES.find((a) => a === raw.audience) ?? 'all';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw.date ?? '') ? (raw.date as string) : '1970-01-01';
  return {
    id,
    title: raw.title || id,
    date,
    audience,
    ...(raw.help?.startsWith('/help/') ? { help: raw.help } : {}),
    ...(raw.release && /^\d+\.\d+\.\d+$/.test(raw.release) ? { release: raw.release } : {}),
    ...(raw.video && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(raw.video) ? { video: raw.video } : {}),
    blocks: parseBlocks(body),
    body,
  };
}

const nameInline = (c: Inline[], name: string): Inline[] =>
  c.map((x) => {
    if (x.t === 'text') return { t: 'text', v: withCeoName(x.v, name) };
    if (x.t === 'code') return x; // a command or file name stays as it is
    return { ...x, c: nameInline(x.c, name) };
  });

/**
 * The entry's blocks with "Ada" replaced by the organization's CEO name, at render time only: the files (and `body`) say
 * Ada, the default name, and the public release page shows them as they are. Code stays untouched.
 */
export function withCeoNameInBlocks(blocks: Block[], name: string): Block[] {
  return blocks.map((b): Block => {
    switch (b.t) {
      case 'h':
        return { ...b, text: withCeoName(b.text, name) };
      case 'p':
      case 'quote':
        return { ...b, c: nameInline(b.c, name) };
      case 'ul':
      case 'ol':
        return { ...b, items: b.items.map((i) => nameInline(i, name)) };
      case 'table':
        return {
          ...b,
          head: b.head.map((h) => nameInline(h, name)),
          rows: b.rows.map((r) => r.map((cell) => nameInline(cell, name))),
        };
      default:
        return b;
    }
  });
}

// Bundled at build time, like the help articles: no request leaves the app.
const FILES = import.meta.glob('./entries/*.md', { query: '?raw', import: 'default', eager: true }) as Record<
  string,
  string
>;

/** Newest first; entries of the same day by file name, so the order is stable. */
export const sortEntries = (list: WhatsNewEntry[]): WhatsNewEntry[] =>
  [...list].sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));

export const ENTRIES: WhatsNewEntry[] = sortEntries(
  Object.entries(FILES)
    .map(([path, src]) => ({ id: /([^/]+)\.md$/.exec(path)?.[1] ?? path, src }))
    .filter((f) => !/readme/i.test(f.id))
    .map((f) => parseEntry(f.id, f.src)),
);

/** Does this entry concern the user: by role in the current organization; platform entries only for platform users. */
export function matchesAudience(e: WhatsNewEntry, me: MeResponse): boolean {
  const platform = me.account?.kind === 'super_admin';
  const role = me.activeOrg?.role;
  switch (e.audience) {
    case 'all':
      return true;
    case 'superadmin':
      return platform;
    case 'owner':
      return !platform && role === 'owner';
    case 'admin':
      return !platform && (role === 'owner' || role === 'admin');
  }
}

/** The entries for this user (all of them, seen or not), newest first. */
export function entriesFor(me: MeResponse, all: WhatsNewEntry[] = ENTRIES): WhatsNewEntry[] {
  return all.filter((e) => matchesAudience(e, me));
}

/**
 * What the popup shows: entries for the user that they have not seen. Entries dated before the account was created
 * count as seen: a new user gets the tour and the setup checklist instead of a list of things they never knew without.
 */
export function unseenFor(me: MeResponse, all: WhatsNewEntry[] = ENTRIES): WhatsNewEntry[] {
  const seen = new Set(me.user.whatsNewSeen ?? []);
  const created = me.user.createdAt.slice(0, 10);
  return entriesFor(me, all).filter((e) => !seen.has(e.id) && e.date >= created);
}
