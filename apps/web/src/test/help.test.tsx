import { blankTextExceptions, oldWordsPattern } from '@aom/shared/plain-words';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, matchPath, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HelpHint } from '../components/help/HelpHint.tsx';
import { PageHelpPanel } from '../components/help/PageHelpPanel.tsx';
import { TourProvider } from '../components/tour/Tour.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { ARTICLES, articleBySlug, buildArticle, RESERVED_SLUGS, searchHelp } from '../help/articles.ts';
import { GLOSSARY } from '../help/glossary.ts';
import { type Block, type Inline, parseBlocks, parseFrontmatter, parseInline } from '../help/markdown.ts';
import { PAGE_HELP } from '../help/page-help-content.ts';
import { NO_PAGE_HELP, PAGE_HELP_ALIAS, pageHelpFor } from '../help/pageHelp.ts';
import { tourSteps } from '../lib/tour.ts';
import { Help } from '../pages/Help.tsx';
import { routes } from '../router.tsx';

/** `slug` or `slug#anchor` resolves to a real article (and section). */
function resolves(ref: string): boolean {
  const [slug, anchor] = ref.split('#');
  const a = articleBySlug(slug ?? '');
  if (!a) return false;
  return !anchor || a.headings.some((h) => h.id === anchor);
}

const flatten = (rs: Array<{ path?: string; children?: unknown[] }>): string[] =>
  rs.flatMap((r) => [...(r.path ? [r.path] : []), ...flatten((r.children ?? []) as typeof rs)]);

describe('the markdown reader', () => {
  it('reads front matter, headings with anchors, lists, quotes, code and inline marks', () => {
    const { meta, body } = parseFrontmatter(
      '---\ntitle: T\nsummary: S\nkeywords: [a, b c]\norder: 4\n---\nIntro **bold** and `code`.\n\n## One {#uno}\n- x\n- y\n\n1. a\n2. b\n\n> Note: hi\n\n```\nraw\n```\n\n### Sub\n',
    );
    expect(meta).toEqual({ title: 'T', summary: 'S', keywords: ['a', 'b c'], formerly: [], order: 4 });
    const blocks = parseBlocks(body);
    expect(blocks.map((b) => b.t)).toEqual(['p', 'h', 'ul', 'ol', 'quote', 'code', 'h']);
    expect(blocks[1]).toMatchObject({ id: 'uno', level: 2 });
    expect(blocks[6]).toMatchObject({ id: 'sub', level: 3 });
    expect(parseInline('see [the guide](/help/agents#focus) *now*')).toEqual([
      { t: 'text', v: 'see ' },
      { t: 'link', href: '/help/agents#focus', c: [{ t: 'text', v: 'the guide' }] },
      { t: 'text', v: ' ' },
      { t: 'em', c: [{ t: 'text', v: 'now' }] },
    ]);
  });
});

describe('the help articles', () => {
  it('cover every feature area, with a title, a summary and sections', () => {
    const slugs = ARTICLES.map((a) => a.slug);
    for (const s of [
      'getting-started',
      'organizations-and-roles',
      'two-factor',
      'agents',
      'phases',
      'interests',
      'automations-and-integrations',
      'budgets-and-costs',
      'org-chart-and-design',
      'workstations-and-installer',
      'install-troubleshooting',
      'devops-and-hygiene',
      'ba-reporter',
      'project-conversion',
      'writing-to-us',
    ])
      expect(slugs).toContain(s);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const a of ARTICLES) {
      expect(RESERVED_SLUGS).not.toContain(a.slug);
      expect(a.title.length, a.slug).toBeGreaterThan(3);
      expect(a.summary.length, a.slug).toBeGreaterThan(10);
      expect(a.summary.length, a.slug).toBeLessThanOrEqual(160);
      expect(a.sections.length, a.slug).toBeGreaterThanOrEqual(2);
      const ids = a.headings.map((h) => h.id);
      expect(new Set(ids).size, a.slug).toBe(ids.length);
    }
  });

  it('every link in an article, the glossary, the page help and the tour leads somewhere that exists', () => {
    const appPaths = flatten(routes as never);
    const bad: string[] = [];
    const check = (ref: string, from: string) => {
      if (RESERVED_SLUGS.includes(ref)) return;
      if (!resolves(ref)) bad.push(`${from}: ${ref}`);
    };
    const walk = (c: ReturnType<typeof parseInline>, from: string) => {
      for (const n of c) {
        if (n.t === 'link') {
          const m = /^\/help\/([^#]+(?:#.+)?)$/.exec(n.href);
          if (m) check(m[1] as string, from);
          else if (n.href.startsWith('/')) {
            const path = n.href.split(/[?#]/)[0] as string;
            if (!appPaths.some((p) => matchPath({ path: p, end: true }, path)))
              bad.push(`${from}: ${n.href}`);
          }
        }
        if ('c' in n) walk(n.c, from);
      }
    };
    for (const a of ARTICLES)
      for (const b of a.blocks) {
        if (b.t === 'p' || b.t === 'quote') walk(b.c, a.slug);
        if (b.t === 'ul' || b.t === 'ol') for (const it of b.items) walk(it, a.slug);
      }
    for (const g of GLOSSARY) if (g.article) check(g.article, `glossary ${g.term}`);
    for (const [route, h] of Object.entries(PAGE_HELP)) if (h.article) check(h.article, `page help ${route}`);
    for (const role of ['manager', 'member', 'guest', 'platform'] as const)
      for (const s of tourSteps(role, new Set())) if (s.more) check(s.more, `tour ${role} ${s.id}`);
    expect(bad).toEqual([]);
  });

  it('no help article or What is new entry sends the reader to an Ask DevOps button in the top bar', () => {
    const files = import.meta.glob(['../help/articles/*.md', '../whats-new/entries/*.md'], {
      query: '?raw',
      import: 'default',
      eager: true,
    });
    expect(Object.keys(files).length).toBeGreaterThan(10);
    for (const [file, src] of Object.entries(files))
      expect(String(src), file).not.toMatch(/Ask DevOps.{0,40}top bar/);
  });

  it('every ? hint in the app points at an existing article section', () => {
    const files = import.meta.glob('../components/**/*.tsx', {
      query: '?raw',
      import: 'default',
      eager: true,
    });
    const found: string[] = [];
    for (const [file, src] of Object.entries(files))
      for (const m of String(src).matchAll(/<HelpHint\s+article="([^"]+)"/g)) {
        found.push(m[1] as string);
        expect(resolves(m[1] as string), `${file}: ${m[1]}`).toBe(true);
      }
    // phase follow-ups, interest run/delivery and the quiet cap, budgets, allow-lists and focus, schedule triggers and actions, conversion, 2FA
    for (const need of [
      'phases#followups',
      'interests#run-and-delivery',
      'interests#quiet-cap',
      'budgets-and-costs#override',
      'agents#allow-lists',
      'agents#focus',
      'automations-and-integrations#triggers',
      'automations-and-integrations#actions',
      'project-conversion#converting',
      'two-factor#enforcement',
    ])
      expect(found, need).toContain(need);
  });

  it('the glossary has the terms of the app', () => {
    const terms = GLOSSARY.map((g) => g.term.toLowerCase());
    for (const t of [
      'card',
      'stage',
      'shift',
      'handoff',
      'desk',
      'ledger',
      'vault',
      'phase',
      'follow-up',
      'interest',
      'delivery',
      'taste',
      'devops engineer',
      'ba',
      'computer',
      'guildwise app',
      'private space',
      'team',
      'ada',
      'balanced and strict',
      'allow-list',
      'focus',
      'budget',
      'guest',
    ])
      expect(terms, t).toContain(t);
  });
});

describe('searching the help', () => {
  it('finds a section by its words, best match first, and a glossary term', () => {
    expect(
      searchHelp('allow-list')
        .slice(0, 5)
        .map((h) => h.to),
    ).toContain('/help/agents#allow-lists');
    expect(searchHelp('quiet cap').some((h) => h.to === '/help/interests#quiet-cap')).toBe(true);
    expect(searchHelp('override budget').some((h) => h.to === '/help/budgets-and-costs#override')).toBe(true);
    expect(searchHelp('two-factor enforcement')[0]?.to).toMatch(/^\/help\/two-factor/);
    expect(searchHelp('ledger').some((h) => h.kind === 'glossary' && h.title === 'Ledger')).toBe(true);
    expect(searchHelp('pairing code expired')[0]?.to).toMatch(/install-troubleshooting/);
  });

  it('needs every word, ignores case and accents, and finds nothing for nonsense', () => {
    expect(searchHelp('ALLOW-LIST').length).toBeGreaterThan(0);
    expect(searchHelp('zzzqqxx')).toEqual([]);
    expect(searchHelp('   ')).toEqual([]);
    expect(searchHelp('allow-list zzzqqxx')).toEqual([]);
  });

  it('works on any article text', () => {
    const a = buildArticle(
      't',
      '---\ntitle: Zebra care\nsummary: Feeding\nkeywords: [stripes]\norder: 1\n---\nIntro\n\n## Hay {#hay}\nGive lucerne daily.\n',
    );
    expect(searchHelp('lucerne', [a])[0]?.to).toBe('/help/t#hay');
    expect(searchHelp('stripes', [a])[0]?.title).toBe('Zebra care');
  });
});

describe('what is on this page', () => {
  it('has help for every route of the app (redirects and public pages aside)', () => {
    const all = flatten(routes as never);
    const missing = all.filter((p) => !NO_PAGE_HELP.includes(p) && !PAGE_HELP[p] && !PAGE_HELP_ALIAS[p]);
    expect(missing).toEqual([]);
    for (const p of NO_PAGE_HELP) expect(all, `${p} is not a route`).toContain(p);
    // no help for a route that is gone
    for (const k of Object.keys(PAGE_HELP)) expect(all.concat('/platform/help'), k).toContain(k);
    for (const [k, h] of Object.entries(PAGE_HELP)) {
      expect(h.title.length, k).toBeGreaterThan(2);
      expect(h.intro.length, k).toBeGreaterThan(20);
      expect(h.controls.length, k).toBeGreaterThanOrEqual(1);
      for (const c of h.controls) {
        expect(c.name.length, k).toBeGreaterThan(0);
        expect(c.text.length, `${k} ${c.name}`).toBeGreaterThan(10);
      }
      expect(h.article, k).toBeTruthy();
    }
  });

  it('finds the right page for a real address', () => {
    expect(pageHelpFor('/p/TOY/board')?.pattern).toBe('/p/:projectKey/board');
    expect(pageHelpFor('/cards/TOY-7')?.pattern).toBe('/cards/:ref');
    expect(pageHelpFor('/cards/new')?.pattern).toBe('/cards/new');
    expect(pageHelpFor('/platform/orgs/1')?.pattern).toBe('/platform/orgs/:id');
  });

  it('explains the Settings overview on /settings and the personal items on /settings/account', () => {
    expect(pageHelpFor('/settings')?.help.title).toBe('Is everything working?');
    const computers = pageHelpFor('/settings/computers');
    expect(computers?.pattern).toBe('/settings/computers');
    expect(computers?.help.article).toBe('workstations-and-installer#uninstalling');
    expect(resolves(computers?.help.article ?? '')).toBe(true);
    expect(computers?.help.controls.map((c) => c.name)).toContain('Remove Guildwise from this computer');
    const tools = pageHelpFor('/settings/tools');
    expect(tools?.pattern).toBe('/settings/tools');
    expect(tools?.help.title).toBe('Tools');
    const account = pageHelpFor('/settings/account');
    expect(account?.pattern).toBe('/settings/account');
    expect(account?.help.controls.map((c) => c.name)).toContain('Two-factor login');
  });
});

// ---------------------------------------------------------------- screens

const json = (b: unknown) =>
  new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
const U = '0192f3a0-0000-7000-8000-000000000001';
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/auth/me')
        return json({
          user: {
            id: U,
            email: 'me@example.test',
            displayName: 'Me',
            status: 'active',
            createdAt: '2026-01-01T00:00:00.000Z',
            lastLoginAt: null,
            tour: { status: 'dismissed', step: 4 },
          },
          isAdmin: true,
          visibleProjectIds: [],
          features: { mockUi: false },
        });
      if (url === '/api/support/tickets') return json({ tickets: [] });
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const wrap = (ui: React.ReactNode, path: string) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <TourProvider navIds={new Set(['board'])} mobile={false}>
            {ui}
          </TourProvider>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );

describe('the Help centre', () => {
  it('lists the articles and the glossary and searches as you type', async () => {
    const user = userEvent.setup();
    wrap(<Help />, '/help');
    const list = await screen.findByTestId('help-article-list');
    expect(within(list).getAllByRole('link').length).toBe(ARTICLES.length + 2); // the articles, the blog and the glossary
    await user.type(screen.getByTestId('help-search'), 'allow-list');
    const results = await screen.findByTestId('help-results');
    expect(
      within(results)
        .getAllByTestId('help-result')
        .map((r) => r.getAttribute('href')),
    ).toContain('/help/agents#allow-lists');
    await user.clear(screen.getByTestId('help-search'));
    await user.type(screen.getByTestId('help-search'), 'qqzzxx');
    expect(await screen.findByText(/Nothing found/)).toBeInTheDocument();
  });

  it('shows an article with its anchors and the glossary page', async () => {
    wrap(<Help />, '/help/agents#focus');
    expect(await screen.findByTestId('help-article-title')).toHaveTextContent(
      articleBySlug('agents')?.title ?? '',
    );
    expect(document.getElementById('focus')).not.toBeNull();
  });

  it('has an Uninstalling section with the command per system, what stays and the app removal', () => {
    const a = articleBySlug('workstations-and-installer');
    const ids = a?.headings.map((h) => h.id) ?? [];
    expect(ids).toContain('uninstalling');
    expect(ids).toContain('uninstall-app');
    // the section sits between Unpairing and Retiring a workstation
    expect(ids.indexOf('unpairing')).toBeLessThan(ids.indexOf('uninstalling'));
    expect(ids.indexOf('uninstalling')).toBeLessThan(ids.indexOf('retiring'));
    const text = (a?.sections ?? [])
      .filter((s) => s.id === 'uninstalling' || s.id === 'uninstall-app')
      .map((s) => s.text)
      .join('\n');
    for (const want of [
      'sudo /usr/local/lib/guildwise/guildwise-admin uninstall',
      'sudo /usr/local/lib/guildwise/uat/guildwise-admin --instance uat uninstall',
      'uninstall --user',
      'wsl -d guildwise-runner -u root -- /usr/local/lib/guildwise/guildwise-admin uninstall',
      '--dry-run',
      'UNINSTALL',
      'LOSE WORK',
      'Docker Desktop',
      'Claude Code',
      'not pushed',
      'could not be reached',
      'Retire',
      'Guildwise HQ runner',
      'wsl --unregister guildwise-runner',
      'Applications',
      'Installed apps',
      'sudo apt remove guildwise',
      'sudo dnf remove guildwise',
    ])
      expect(text, want).toContain(want);
    // since the uninstall tells Guildwise, retiring by hand is only for an offline computer or an older server
    expect(text).toContain('The computer leaves Guildwise by itself.');
    expect(text).toContain('only needed when the computer was offline');
    expect(text).toContain('the server is older');
    expect(text).not.toContain('cannot tell Guildwise');
  });

  it('names the 2.0 path to the Computers page, not the old sidebar group', () => {
    const md = (articleBySlug('workstations-and-installer')?.sections ?? []).map((s) => s.text).join('\n');
    expect(md).not.toContain('sidebar: Organization');
    expect(md).toContain('Go to Settings > Computers and click Add a computer');
  });

  it('gives restart commands for both kinds of install in troubleshooting and cloud computers', () => {
    const text = (slug: string) => (articleBySlug(slug)?.sections ?? []).map((s) => s.text).join('\n');
    const t = text('troubleshooting');
    expect(t).toContain('sudo systemctl restart guildwise-runner');
    expect(t).toContain('sudo launchctl kickstart -k system/com.guildwisehq.runner');
    expect(t).toContain('systemctl --user restart aom-runner');
    expect(t).toContain('launchctl kickstart -k gui/$(id -u)/com.guildwisehq.runner');
    expect(t).not.toContain('logging out and in again');
    const c = text('cloud-workstations');
    expect(c).toContain('sudo systemctl restart guildwise-runner');
    expect(c).toContain('if the Guildwise app runs in your own account');
  });

  it('renders the Uninstalling section at its anchor', async () => {
    wrap(<Help />, '/help/workstations-and-installer#uninstalling');
    await screen.findByTestId('help-article-title');
    const section = document.getElementById('uninstalling');
    expect(section).not.toBeNull();
    expect(section).toHaveTextContent('Uninstalling');
    expect(document.getElementById('uninstall-app')).not.toBeNull();
    expect(screen.getAllByText(/--instance uat uninstall/).length).toBeGreaterThan(0);
  });

  it('shows the glossary', async () => {
    wrap(<Help />, '/help/glossary');
    const g = await screen.findByTestId('help-glossary');
    expect(within(g).getByText('Allow-list')).toBeInTheDocument();
  });

  it('names the earlier word of a renamed glossary term once', async () => {
    wrap(<Help />, '/help/glossary');
    const g = await screen.findByTestId('help-glossary');
    const formerly = within(g)
      .getAllByTestId('glossary-formerly')
      .map((e) => e.textContent);
    expect(formerly).toContain('earlier called workstation');
    expect(formerly).toContain('earlier called sandbox, dedicated user or distro');
    expect(formerly).toContain('earlier called runner or installer');
    expect(within(g).getByText('Computer')).toBeInTheDocument();
    expect(within(g).getByText('Private space')).toBeInTheDocument();
  });

  it('says so for an article that does not exist', async () => {
    wrap(<Help />, '/help/nope');
    expect(await screen.findByText('That article does not exist')).toBeInTheDocument();
  });

  it('offers to replay or resume the tour', async () => {
    wrap(<Help />, '/help');
    expect(await screen.findByTestId('help-replay-tour')).toHaveTextContent('Replay the tour');
  });
});

describe('the page help panel and the ? hints', () => {
  it('explains the controls of the page behind it, with a link to the article', async () => {
    wrap(
      <Routes>
        <Route path="/desk" element={<PageHelpPanel open onOpenChange={() => undefined} />} />
      </Routes>,
      '/desk',
    );
    const panel = await screen.findByTestId('page-help');
    expect(within(panel).getByRole('heading', { name: PAGE_HELP['/desk']?.title })).toBeInTheDocument();
    expect(within(panel).getByTestId('page-help-controls').children.length).toBe(
      PAGE_HELP['/desk']?.controls.length,
    );
    expect(within(panel).getByTestId('page-help-article')).toHaveAttribute(
      'href',
      `/help/${PAGE_HELP['/desk']?.article}`,
    );
  });

  it('links the Computers page help to the Uninstalling section', async () => {
    wrap(
      <Routes>
        <Route path="/settings/computers" element={<PageHelpPanel open onOpenChange={() => undefined} />} />
      </Routes>,
      '/settings/computers',
    );
    const panel = await screen.findByTestId('page-help');
    expect(within(panel).getByRole('heading', { name: 'Computers' })).toBeInTheDocument();
    expect(within(panel).getByTestId('page-help-article')).toHaveAttribute(
      'href',
      '/help/workstations-and-installer#uninstalling',
    );
  });

  it('a hint opens a short explanation with a link to the article', async () => {
    const user = userEvent.setup();
    wrap(
      <HelpHint article="phases#followups" label="About follow-ups">
        Follow-ups run after a phase.
      </HelpHint>,
      '/projects',
    );
    await user.click(screen.getByRole('button', { name: 'About follow-ups' }));
    expect(await screen.findByText('Follow-ups run after a phase.')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('help-hint-link')).toHaveAttribute('href', '/help/phases#followups'),
    );
  });
});

describe('Help while the version-1 videos are hidden', () => {
  it('shows no player, no video-only section, no table of contents entry and no search hit for them', async () => {
    const user = userEvent.setup();
    wrap(<Help />, '/help/getting-started');
    await screen.findByTestId('help-article-title');
    expect(screen.queryByTestId('getting-started-video')).toBeNull();
    expect(document.querySelector('video')).toBeNull();
    expect(document.querySelector('[data-testid$="-player"]')).toBeNull();
    for (const id of ['overview-video', 'training-video', 'videos'])
      expect(document.getElementById(id)).toBeNull();
    expect(screen.queryByText(/Watch the video/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'The training video' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Videos' })).toBeNull();
    // the sections after them are still there, and the tour section no longer promises the video
    expect(document.getElementById('your-settings')).not.toBeNull();
    // the heading's own link and its entry in "In this article"
    expect(screen.getAllByRole('link', { name: 'Your settings' })).toHaveLength(2);
    expect(document.getElementById('the-tour')?.parentElement?.textContent).not.toMatch(/video/i);
    expect(screen.getByTestId('help-article-body')).not.toHaveTextContent(/getting-started video/i);
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith('/videos/manifest.json', expect.anything());

    await user.type(screen.getByTestId('help-search'), 'training video');
    const results = await screen.findByTestId('help-results');
    const hrefs = within(results)
      .queryAllByTestId('help-result')
      .map((r) => r.getAttribute('href'));
    expect(hrefs.some((h) => /#(training-video|overview-video|videos)$/.test(h ?? ''))).toBe(false);
  });

  it('the Help home has no getting-started video and its page help has no video entry', async () => {
    wrap(<Help />, '/help');
    await screen.findByTestId('help-article-list');
    expect(screen.queryByTestId('getting-started-video')).toBeNull();
    wrap(<PageHelpPanel open onOpenChange={() => {}} />, '/help');
    const controls = await screen.findByTestId('page-help-controls');
    expect(controls).not.toHaveTextContent('Getting started video');
    expect(controls).toHaveTextContent('Tour replay');
    expect(controls).not.toHaveTextContent(/video/i);
  });
});

describe('plain words in the help', () => {
  const OLD = oldWordsPattern();
  /** The visible words of inline text: code spans and link targets are names, not words. */
  const words = (cs: Inline[]): string =>
    cs.map((c) => (c.t === 'text' ? c.v : c.t === 'code' ? '' : words(c.c))).join('');
  const blockWords = (b: Block): string[] => {
    switch (b.t) {
      case 'h':
        return [b.text.replace(/`[^`]+`/g, '')];
      case 'p':
      case 'quote':
        return [words(b.c)];
      case 'ul':
      case 'ol':
        return b.items.map(words);
      case 'table':
        return [...b.head.map(words), ...b.rows.flat().map(words)];
      default:
        return [];
    }
  };

  /** Every text a person reads in Help, with where it comes from. */
  const visibleTexts = (): [string, string][] => {
    const out: [string, string][] = [];
    for (const a of ARTICLES) {
      out.push([`${a.slug} title`, a.title], [`${a.slug} summary`, a.summary]);
      for (const b of a.blocks) for (const t of blockWords(b)) out.push([a.slug, t]);
    }
    for (const [route, h] of Object.entries(PAGE_HELP)) {
      out.push([`${route} title`, h.title], [`${route} intro`, h.intro]);
      for (const c of h.controls ?? [])
        out.push([`${route} ${c.name}`, c.name], [`${route} ${c.name}`, c.text]);
      for (const tip of h.tips ?? []) out.push([`${route} tip`, tip]);
    }
    for (const g of GLOSSARY) {
      out.push([`glossary ${g.term}`, g.term], [`glossary ${g.term}`, g.definition]);
      for (const k of g.aka ?? []) out.push([`glossary ${g.term} aka`, k]);
    }
    return out;
  };

  it('no article, page help or glossary text uses an old word outside code, links and search data', () => {
    const found: string[] = [];
    for (const [where, text] of visibleTexts()) {
      const m = OLD.exec(blankTextExceptions(text.replace(/\S*(guildwise|aom)-runner\S*/g, '')));
      if (m) found.push(`${where}: ${text.slice(Math.max(0, m.index - 40), m.index + 40)}`);
      if (/\bAgents page\b/.test(text)) found.push(`${where}: ${text.slice(0, 120)}`);
    }
    for (const [route, h] of Object.entries(PAGE_HELP))
      if (/^(Agents|Runners)$/.test(h.title)) found.push(`${route}: page title ${h.title}`);
    expect(found).toEqual([]);
  });

  it('leaves no garbled sentence behind where an old word was swapped for a new one', () => {
    const GARBLED = [
      /\b([a-z]{3,})\s+\1\b/, // a word twice in a row, such as "private private space" (a label like **Only me** may follow "only")
      /Guildwise HQ Guildwise app/,
      /\bcomputer is a computer\b/i,
      /\bkeeps its computer\b/i,
      /\bcheck private space\b/i,
      /\bcan be private space only\b/i,
      /private-space-only/i,
      /\bnon-Linux Guildwise apps?\b/i,
      /\bas a private space for testing\b/i,
      /\bnamed Guildwise app\b/i,
      /\b(With|use|and|working:) terminal setup\b/,
      /\brun setup command\b/,
      /\bReinstalling a Guildwise app\b/,
      /\bSimulated computer\b/, // the stored name is "Simulated workstation"; say "the simulated computer"
      /\bDevOps engineer's private space\b/i, // DevOps works outside the private space
      /\bclears its private space\b/i,
    ];
    const found: string[] = [];
    for (const [where, text] of visibleTexts())
      for (const re of GARBLED) {
        const m = re.exec(text);
        if (m) found.push(`${where}: ${text.slice(Math.max(0, m.index - 30), m.index + 50)}`);
      }
    expect(found).toEqual([]);
  });

  it('does not show the old profile name Standard, not even as a code span (the terminal says Balanced)', () => {
    const spans = (cs: Inline[]): string[] =>
      cs.flatMap((c) => (c.t === 'code' ? [c.v] : c.t === 'text' ? [] : spans(c.c)));
    const found: string[] = [];
    for (const a of ARTICLES)
      for (const b of a.blocks) {
        const inl =
          b.t === 'p' || b.t === 'quote'
            ? [b.c]
            : b.t === 'ul' || b.t === 'ol'
              ? b.items
              : b.t === 'table'
                ? [...b.head, ...b.rows.flat()]
                : [];
        for (const v of inl.flatMap(spans)) if (/\bStandard\b/.test(v)) found.push(`${a.slug}: ${v}`);
        if (b.t === 'h' && /`[^`]*\bStandard\b[^`]*`/.test(b.text)) found.push(`${a.slug}: ${b.text}`);
      }
    expect(found).toEqual([]);
    const text = (articleBySlug('private-space')?.blocks ?? []).flatMap(blockWords).join(' ');
    expect(text).toContain('terminal setup offers the same two choices.');
  });

  it('names the Windows start-up task by its real name, as a code span', () => {
    const blocks = articleBySlug('workstations-and-installer')?.blocks ?? [];
    const setup = blocks.find((b) => b.t === 'p' && words(b.c).includes('names its start-up task'));
    expect(setup?.t === 'p' && setup.c).toContainEqual({ t: 'code', v: 'Guildwise HQ runner' });
  });

  it('each new word has one glossary entry that names its old words, and no old word is named twice', () => {
    const byTerm = Object.fromEntries(GLOSSARY.map((g) => [g.term, g]));
    for (const t of ['Computer', 'Guildwise app', 'Private space', 'Team', 'Ada', 'Balanced and Strict'])
      expect(byTerm[t]?.formerly?.length, t).toBeGreaterThan(0);
    const old = GLOSSARY.flatMap((g) => (g.formerly ?? []).map((w) => w.toLowerCase()));
    expect(new Set(old).size).toBe(old.length);
  });

  const top = (q: string, n = 3) =>
    searchHelp(q)
      .slice(0, n)
      .map((h) => h.to);
  it.each([
    ['workstation', '/help/workstations-and-installer'],
    ['workstations', '/help/workstations-and-installer'],
    ['runner', '/help/workstations-and-installer'],
    ['installer', '/help/workstations-and-installer'],
    ['sandbox', '/help/private-space'],
    ['distro', '/help/private-space'],
    ['dedicated user', '/help/private-space'],
    ['Standard profile', '/help/private-space'],
    ['agents', '/help/agents'],
    ['CEO agent', '/help/your-ceo'],
  ])('searching %s finds %s among the first three', (q, to) => {
    expect(top(q)).toContain(to);
  });

  it('reads the earlier names from the front matter and ranks them above an equal keyword', () => {
    const a = buildArticle(
      'new-name',
      '---\ntitle: New name\nsummary: S\nformerly: [oldword]\norder: 2\n---\nIntro\n',
    );
    const b = buildArticle(
      'other',
      '---\ntitle: Another\nsummary: S\nkeywords: [oldword]\norder: 1\n---\nIntro\n',
    );
    expect(a.formerly).toEqual(['oldword']);
    expect(searchHelp('oldword', [b, a])[0]?.to).toBe('/help/new-name');
  });
});
