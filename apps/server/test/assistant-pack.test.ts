import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_ONLY_MARK,
  applyOpenSource,
  buildIndexPack,
  buildTopicChunk,
  buildTopicFiles,
  INDEX_FILE,
  packDrift,
  parseArticle,
  readArticles,
  TOPICS_DIR,
} from '../src/assistant/pack-builder.ts';
import { COST_ANSWER, publicSystemText, SYSTEM_RULES } from '../src/assistant/prompt.ts';
import {
  approxTokens,
  FORMERLY_LINE,
  fitChunk,
  loadTopics,
  parseChunk,
  relevantHelpBlock,
  selectTopics,
  stem,
  TOPIC_LIMITS,
  terms,
} from '../src/assistant/topics.ts';

const ask = (
  q: string,
  page?: string,
  history: Array<{ role: 'user' | 'assistant'; content: string }> = [],
) => selectTopics([...history, { role: 'user', content: q }], { page }).map((s) => s.chunk.slug);

describe('the assistant knowledge, split by topic', () => {
  it('says what Guildwise Cloud does not include and never names the operating company or an Unlimited plan', () => {
    const all = buildIndexPack() + Object.values(buildTopicFiles()).join('\n');
    expect(all).toContain('does not include backups');
    expect(all).not.toMatch(/creativ360/i);
    expect(all).not.toMatch(/AI coding agents/i);
    expect(all).toMatch(/organization of AI agents/i);
    expect(all).toMatch(/set up for software delivery by default/i);
    expect(all).not.toMatch(/advanced training|paid training/i);
    expect(all).toMatch(/customization and setup support/i);
    expect(all).not.toMatch(/unlimited plan/i);
    expect(all).not.toContain('from $5');
  });

  it('sends visitors only to help articles that exist: the facts name in-app articles, assistant-only topics are marked', () => {
    const index = buildIndexPack();
    const facts = index.slice(0, index.indexOf('<help_topics>'));
    const topics = readArticles();
    const inApp = new Set(topics.filter((t) => t.inApp).map((t) => t.title));
    const quotedIn = (text: string) =>
      [...text.matchAll(/"([^"]+)" help (?:article|topic)/g)].map((m) => m[1]);
    const quoted = quotedIn(facts);
    expect(quoted.length).toBeGreaterThan(0);
    for (const title of [...quoted, ...quotedIn(Object.values(buildTopicFiles()).join('\n'))])
      expect(inApp).toContain(title);
    const assistantOnly = topics.filter((t) => !t.inApp);
    expect(assistantOnly.map((t) => t.title)).toContain('Security and safety settings');
    for (const t of assistantOnly) {
      expect(facts).not.toContain(`"${t.title}"`);
      expect(index).toContain(`- ${t.title} ${ASSISTANT_ONLY_MARK}`);
    }
    for (const t of topics.filter((x) => x.inApp))
      expect(index).not.toContain(`- ${t.title} ${ASSISTANT_ONLY_MARK}`);
  });

  it('keeps the repository address out of the facts until the source is public', () => {
    expect(buildIndexPack(undefined, false)).not.toContain('github.com/exinarium/GuildwiseHQ');
    expect(buildIndexPack(undefined, true)).toContain('github.com/exinarium/GuildwiseHQ');
    expect(applyOpenSource('a{{#oss}}B{{/oss}}{{^oss}}C{{/oss}}', true)).toBe('aB');
    expect(applyOpenSource('a{{#oss}}B{{/oss}}{{^oss}}C{{/oss}}', false)).toBe('aC');
  });

  it('is up to date: regenerate it with `pnpm --filter @aom/server assistant:pack` and commit it', () => {
    expect(readFileSync(INDEX_FILE, 'utf8')).toBe(buildIndexPack());
    const built = buildTopicFiles();
    expect(readdirSync(TOPICS_DIR).sort()).toEqual(Object.keys(built).sort());
    for (const [f, text] of Object.entries(built))
      expect(readFileSync(join(TOPICS_DIR, f), 'utf8')).toBe(text);
  });

  it('is deterministic', () => {
    expect(buildIndexPack()).toBe(buildIndexPack());
    expect(buildTopicFiles()).toEqual(buildTopicFiles());
  });

  it('keeps the always-on text small: rules, facts and the topic index stay in the cacheable range but well under the old 16k pack', () => {
    const always = approxTokens(SYSTEM_RULES) + approxTokens(buildIndexPack());
    expect(approxTokens(buildIndexPack())).toBeGreaterThan(3000); // the facts are all there
    // above the model's minimum cacheable prefix, and a quarter of what the single pack cost on every request
    expect(always).toBeGreaterThan(4096);
    expect(always).toBeLessThan(6500); // the open-source facts (repository, licence, self-hosting) are part of the live pack
  });

  it('carries the curated facts and an index line for every help article, and no private company name', () => {
    const index = buildIndexPack();
    expect(index).toContain('<product_facts>');
    expect(index).toContain('## Cost (say only this)');
    expect(index).not.toMatch(/Starter|Business plan|\$149|\$19\b/);
    expect(index).not.toMatch(/Unlimited plan/i);
    expect(index).toContain('<help_topics>');
    for (const t of loadTopics()) expect(index).toContain(t.title);
    expect(index).not.toMatch(/\(Pty\) Ltd/i); // no operating company in the pack
    expect(index).not.toContain('Maintainer'); // the notes above the first section stay out
    for (const f of Object.values(buildTopicFiles())) expect(f).not.toMatch(/\(Pty\) Ltd/i);
  });

  it('keeps every chunk small enough to attach: no topic is more than a quarter of the per-request budget alone', () => {
    const sizes = loadTopics().map((t) => approxTokens(t.text));
    expect(loadTopics()).toHaveLength(46); // 1.10.0 added account-security; tools, integrations, phones-and-watches, the assistant-only security topic and private-space followed
    expect(Math.max(...sizes)).toBeLessThan(TOPIC_LIMITS.budgetTokens / 2);
    expect(sizes.reduce((a, b) => a + b, 0)).toBeGreaterThan(8000); // the whole help centre is still here, just not sent every time
  });

  it('outlines an article by its title, summary and the first paragraph of each section', () => {
    const a = parseArticle(
      'x',
      '---\ntitle: T\nsummary: S\norder: 3\n---\nIntro.\n\n## First {#f}\n\nHello **world**, see [this](/x).\n\nSecond paragraph.\n\n## Empty\n',
    );
    expect(a).toMatchObject({ title: 'T', summary: 'S', order: 3 });
    expect(a.sections).toEqual([
      { heading: 'First', text: 'Hello world, see this.' },
      { heading: 'Empty', text: '' },
    ]);
  });
});

describe('choosing the topics of a question', () => {
  it('stems plurals and endings and drops filler words', () => {
    expect(stem('workstations')).toBe('workstation');
    expect(stem('billing')).toBe('bill');
    expect(terms('How do I install it on my Workstations, please?')).toEqual(['install', 'workstation']);
  });

  it.each([
    ['How much does it cost and what plans are there?', 'pricing'],
    ['How much for 7 people?', 'pricing'],
    ['Does Cloud include backups?', 'pricing'],
    ['How do I suggest a feature?', 'open-source-and-self-hosting'],
    ['Does it work with Codex or Gemini?', 'ai-runtimes'],
    ['What can an agent do and how do I export the audit log?', 'governance'],
    ['What is the decision desk?', 'desk'],
    ['Can I run agents on a cloud VPS or Codespaces?', 'cloud-workstations'],
    ['How do I set up two-factor login?', 'two-factor'],
    ['What is the Boardroom and how do personas debate?', 'boardroom'],
    ['What does the CEO do?', 'your-ceo'],
    ['How is the weekly digest and the blog made?', 'blog-and-digest'],
    ['What do capabilities and packs mean?', 'capabilities'],
    ['How do budgets and costs work?', 'budgets-and-costs'],
  ])('puts the right article first for: %s', (q, slug) => {
    expect(ask(q)[0]).toBe(slug);
  });

  it.each([
    ['Where do I find the runner command?', 'workstations-and-installer'],
    ['Does the sandbox keep agents away from my files?', 'private-space'],
  ])('finds an article by its earlier name among the first two: %s', (q, slug) => {
    expect(ask(q).slice(0, 2)).toContain(slug);
  });

  it('matches earlier names without attaching them: the line stays out of the topic text', () => {
    const c = parseChunk('x', `### Title\nSummary.\n- Part: text.\n${FORMERLY_LINE}workstation, runner\n`);
    expect(c.formerly).toEqual(['workstation', 'runner']);
    expect(c.summary).toBe('Summary.');
    expect(c.text).not.toContain(FORMERLY_LINE);
    expect(c.text).not.toMatch(/workstation|runner/);
    const t = loadTopics().find((x) => x.slug === 'workstations-and-installer');
    expect(t?.formerly).toEqual(expect.arrayContaining(['workstation', 'runner', 'installer']));
    expect(t?.text).not.toContain(FORMERLY_LINE);
  });

  it('reads the earlier names from the article front matter into the topic file', () => {
    const a = parseArticle(
      'x',
      '---\ntitle: T\nsummary: S\nformerly: [workstation, runner]\norder: 3\n---\n## One\n\nHi.\n',
    );
    expect(a.formerly).toEqual(['workstation', 'runner']);
    expect(buildTopicChunk(a).trimEnd().split('\n').at(-1)).toBe(`${FORMERLY_LINE}workstation, runner`);
    expect(buildTopicChunk({ ...a, formerly: [] })).not.toContain(FORMERLY_LINE);
  });

  it('finds the installer article among the first two for an installer question', () => {
    expect(ask('How does the installer pair a workstation?').slice(0, 2)).toContain(
      'workstations-and-installer',
    );
  });

  it('attaches a few topics at most and keeps to the token budget', () => {
    for (const q of [
      'Tell me everything about agents, projects, boards, workstations, billing and the desk',
      'How do projects, cards, phases, testing and finalization work on the board?',
    ]) {
      const sel = selectTopics([{ role: 'user', content: q }]);
      expect(sel.length).toBeLessThanOrEqual(TOPIC_LIMITS.maxTopics);
      expect(sel.reduce((n, s) => n + approxTokens(s.text), 0)).toBeLessThanOrEqual(
        TOPIC_LIMITS.budgetTokens,
      );
      expect(sel.map((s) => s.score)).toEqual([...sel.map((s) => s.score)].sort((a, b) => b - a));
    }
    // a tight budget cuts a chunk at a line end and keeps its title
    const tight = selectTopics([{ role: 'user', content: 'How do plans and billing work?' }], {
      limits: { budgetTokens: 150 },
    });
    expect(tight[0]?.text.startsWith('### ')).toBe(true);
    expect(approxTokens(tight[0]?.text ?? '')).toBeLessThan(200);
    expect(fitChunk('### T\nsummary\n- a: one\n- b: two\n', 5)).toBe('### T\nsummary\n');
  });

  it('attaches nothing for a question with no match (the facts and the index answer, or the model says it does not know)', () => {
    expect(ask('What is the weather like in Paris?')).toEqual([]);
    expect(ask('hello')).toEqual([]);
    expect(relevantHelpBlock([])).toBeUndefined();
  });

  it('also finds the open-source article for a company asking about paying', () => {
    expect(ask('Can I use it in my company without paying?')).toContain('open-source-and-self-hosting');
  });

  it('keeps a follow-up on its topic through the earlier question, at half weight', () => {
    const history = [
      { role: 'user' as const, content: 'How does two-factor login work?' },
      { role: 'assistant' as const, content: 'You use an authenticator app.' },
    ];
    expect(ask('And what about recovery codes?', undefined, history)).toContain('two-factor');
    expect(ask('And what about invoices?')).not.toContain('desk');
  });

  it('lets the page lift a topic that already matches a little, and never invents one', () => {
    const q = [{ role: 'user' as const, content: 'What does it cost?' }];
    const lifted = selectTopics(q, { page: '/pricing' });
    expect(lifted.map((s) => s.chunk.slug)).toContain('pricing');
    expect(ask('hello', '/pricing')).toEqual([]);
  });

  it('wraps what it attached in one block', () => {
    const block = relevantHelpBlock(selectTopics([{ role: 'user', content: 'What is the decision desk?' }]));
    expect(block?.startsWith('<relevant_help>\n### Your desk')).toBe(true);
    expect(block?.endsWith('</relevant_help>')).toBe(true);
  });
});

describe('the assistant says Guildwise HQ is free and nothing else about money', () => {
  const chunks = () => loadTopics().map((t) => t.text);

  it('gives the cost answer in the system text', () => {
    expect(publicSystemText()).toContain(COST_ANSWER);
    expect(publicSystemText()).toContain('fair use');
    expect(COST_ANSWER).toMatch(/donations through Ko-fi or GitHub Sponsors help cover running costs/);
  });

  it('carries no prices, trial, tax, payment provider or commercial license in the rules, the facts or any topic', () => {
    const banned = [
      /\$\d/,
      /\bVAT\b/,
      /\btrials?\b/i,
      /commercial licen[cs]e/i,
      /Paystack/i,
      /per (additional )?member/i,
      /US dollars/i,
    ];
    for (const text of [publicSystemText(), ...chunks()])
      for (const re of banned) expect(text).not.toMatch(re);
  });

  it('names no seats, plans or billing periods in the rules or the pricing topic', () => {
    const pricing = loadTopics().find((t) => t.slug === 'pricing')?.text ?? '';
    expect(pricing).toContain('fair use');
    for (const text of [SYSTEM_RULES, pricing]) {
      expect(text).not.toMatch(/\bseats?\b/i);
      expect(text).not.toMatch(/\b(Starter|Team|Business|Unlimited|Founding) plan\b/i);
      expect(text).not.toMatch(/\bper (organization|month|year)\b/i);
    }
  });

  it('has no billing-and-plans topic any more', () => {
    expect(loadTopics().map((t) => t.slug)).not.toContain('billing-and-plans');
  });
});

describe('packDrift (the generator in check mode)', () => {
  const tree = () => {
    const root = mkdtempSync(join(process.env.AOM_TEST_TMP ?? tmpdir(), 'pack-drift-'));
    const art = join(root, 'apps/web/src/help/articles');
    mkdirSync(art, { recursive: true });
    mkdirSync(join(root, 'docs/assistant/topics'), { recursive: true });
    writeFileSync(join(root, 'docs/assistant/product-facts.md'), 'notes\n\n## Facts\n- one\n');
    writeFileSync(
      join(art, 'desk.md'),
      '---\ntitle: Desk\nsummary: The desk\norder: 1\n---\n## Items\nSome text.\n',
    );
    writeFileSync(
      join(art, 'cards.md'),
      '---\ntitle: Cards\nsummary: The cards\norder: 2\n---\n## Board\nMore text.\n',
    );
    const pack = join(root, 'apps/server/src/assistant/pack');
    mkdirSync(join(pack, 'topics'), { recursive: true });
    writeFileSync(join(pack, 'index.md'), buildIndexPack(root));
    for (const [f, t] of Object.entries(buildTopicFiles(root))) writeFileSync(join(pack, 'topics', f), t);
    return { root, pack, art };
  };

  it('the committed pack of this repository has no drift', () => {
    expect(packDrift()).toEqual([]);
  });

  it('a fresh pack has none; an article edit, a hand edit, a stray and a missing topic are named', () => {
    const { root, pack, art } = tree();
    expect(packDrift(root, pack)).toEqual([]);
    const rel = (f: string) => `apps/server/src/assistant/pack/${f}`;
    writeFileSync(
      join(art, 'desk.md'),
      '---\ntitle: Desk\nsummary: The desk\norder: 1\n---\n## Items\nChanged text.\n',
    );
    expect(packDrift(root, pack)).toEqual([{ kind: 'stale', file: rel('topics/desk.md') }]);
    writeFileSync(join(pack, 'topics/cards.md'), 'by hand\n');
    writeFileSync(join(pack, 'topics/gone.md'), 'x\n');
    rmSync(join(pack, 'index.md'));
    expect(packDrift(root, pack)).toEqual(
      [
        { kind: 'stale', file: rel('topics/cards.md') },
        { kind: 'stale', file: rel('topics/desk.md') },
        { kind: 'extra', file: rel('topics/gone.md') },
        { kind: 'missing', file: rel('index.md') },
      ].sort((a, b) => a.file.localeCompare(b.file)),
    );
    rmSync(join(pack, 'topics'), { recursive: true });
    expect(packDrift(root, pack).every((d) => d.kind === 'missing')).toBe(true);
  });
});
