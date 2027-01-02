import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AOM_LOOSE_WORDS,
  AOM_VERBS,
  type AomContext,
  checkLooseWords,
  looseWordsEntry,
  parseArgs,
  runAom,
} from '../src/aom/aom-cli.ts';
import { BROWSER_OPS } from '../src/browser/rpc.ts';

// One table of loose words for every aom command: a word too many is refused before anything is sent.

interface Sent {
  path: string;
  method?: string;
  params?: Record<string, unknown>;
}

/** A CLI whose transport records every request; `answer` gives the RPC result (a refusal when it returns undefined). */
function cli(answer: (method: string, params: Record<string, unknown>) => unknown = () => undefined) {
  const sent: Sent[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const fetchStub: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      method?: string;
      params?: Record<string, unknown>;
    };
    sent.push({ path: new URL(String(url)).pathname, method: body.method, params: body.params });
    const result = body.method ? answer(body.method, body.params ?? {}) : undefined;
    const json =
      result === undefined ? { ok: false, accepted: false, error: 'stub refuses' } : { ok: true, result };
    return new Response(JSON.stringify(json), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const ctx: AomContext = {
    env: { AOM_IPC_URL: 'http://127.0.0.1:1', AOM_SHIFT_TOKEN: 'token' },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch: fetchStub,
    readFile: () => {
      throw new Error('ENOENT');
    },
    sleep: async () => {},
    now: () => 0,
  };
  return { run: (...argv: string[]) => runAom(argv, ctx), sent, out, err };
}

/** The command words of a table key, with `*` as a sub-command no handler knows. */
const keyWords = (key: string): string[] => key.split(' ').map((w) => (w === '*' ? 'x-sub' : w));

const bounded = Object.entries(AOM_LOOSE_WORDS).filter(
  (e): e is [string, number] => typeof e[1] === 'number',
);
const free = Object.entries(AOM_LOOSE_WORDS)
  .filter(([, v]) => v === 'free')
  .map(([k]) => k);

/** Verbs that are internal hooks or answer the same for anything: they are free and never refused. */
const NEVER_REFUSED = [
  'ceo-permission-mcp',
  'browser-mcp',
  'devops-guard',
  'skill-guard',
  'subagent-guard',
  'subagent-deadline',
  'subagent-done',
  'sudo',
];

/** What a verb list and a table disagree on: verbs without an entry, and entries of no verb. */
function tableGaps(
  verbs: readonly string[],
  table: Readonly<Record<string, unknown>>,
): { missing: string[]; unknown: string[] } {
  const tableVerbs = new Set(Object.keys(table).map((k) => k.split(' ')[0] as string));
  return {
    missing: verbs.filter((v) => !tableVerbs.has(v)),
    unknown: [...tableVerbs].filter((v) => !verbs.includes(v)),
  };
}

describe('AOM_LOOSE_WORDS: a word too many is refused', () => {
  it.each(bounded)('aom %s takes at most %i loose words', async (key, n) => {
    const words = keyWords(key);
    const command = words.join(' ');
    const given = Array.from({ length: n }, (_, i) => `w${i + 1}`);
    const t = cli();
    expect(await t.run(...words, ...given, 'extra')).toBe(1);
    expect(t.err.join('')).toContain(
      `aom ${words[0]}: aom ${command} does not take "extra": give its values with their flags (quote a text with spaces)`,
    );
    expect(t.sent).toEqual([]);
    // with n words the table lets it through (the handler may still want a flag)
    const ok = cli();
    await ok.run(...words, ...given);
    expect(ok.err.join('')).not.toContain('does not take "');
  });

  it('flags and their values are not loose words', () => {
    const p = parseArgs(['--note', 'a note', '--wait', '5'], 'question');
    expect(() => checkLooseWords('question', p)).not.toThrow();
    expect(() => checkLooseWords('question', parseArgs(['--note', 'n', 'stray'], 'question'))).toThrow(
      'aom question does not take "stray"',
    );
  });

  it('names the first surplus word and the full command path', () => {
    expect(() =>
      checkLooseWords('ceo', parseArgs(['backlog', 'update', 'B-1', 'B-2', 'B-3'], 'ceo')),
    ).toThrow('aom ceo backlog update does not take "B-2"');
    expect(() => checkLooseWords('repair', parseArgs(['status', 'R1'], 'repair'))).toThrow(
      'aom repair status does not take "R1"',
    );
    expect(() => checkLooseWords('run', parseArgs(['bogus', 'x'], 'run'))).toThrow(
      'aom run bogus does not take "x"',
    );
  });

  it('the lookup prefers the longest command path', () => {
    expect(looseWordsEntry('env', ['suites', 'propose'])).toEqual({
      command: 'env suites propose',
      used: 2,
      takes: 0,
    });
    expect(looseWordsEntry('env', ['suites'])).toEqual({ command: 'env suites', used: 1, takes: 0 });
    expect(looseWordsEntry('card', ['P-1'])).toEqual({ command: 'card', used: 0, takes: 1 });
    expect(looseWordsEntry('repair', ['undo'])).toEqual({ command: 'repair undo', used: 1, takes: 0 });
    expect(looseWordsEntry('env', ['bogus'])).toBeUndefined();
  });
});

describe('the free-text commands still take free words', () => {
  const ok = (method: string, params: Record<string, unknown>): unknown => ({
    method,
    params,
    message: 'Done.',
  });

  it('devops, devops install', async () => {
    const t = cli(ok);
    expect(await t.run('devops', 'fix', 'the', 'build', 'please')).toBe(0);
    expect(t.sent[0]?.params).toEqual({ text: 'fix the build please' });
    expect(await t.run('devops', 'install', 'pnpm', 'add', 'a', 'b', 'c')).not.toBe(1);
    expect(t.err.join('')).not.toContain('does not take');
  });

  it('test run', async () => {
    const t = cli((m) => (m === 'test.files' ? { runId: 'R-12345678' } : { runs: [] }));
    expect(await t.run('test', 'run', 'a.spec.ts', 'b.spec.ts', 'c.spec.ts', '--no-wait')).toBe(0);
    expect(t.sent[0]).toMatchObject({
      method: 'test.files',
      params: { files: ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'] },
    });
  });

  it('git push and git fetch --repo', async () => {
    const t = cli(ok);
    expect(await t.run('git', 'push', '--repo', '/w/app', 'main', 'v1', 'v2')).toBe(0);
    expect(t.sent[0]).toMatchObject({ method: 'git.push', params: { refspecs: ['main', 'v1', 'v2'] } });
    expect(await t.run('git', 'fetch', '--repo', '/w/app', 'main', 'dev')).toBe(0);
    expect(t.sent[1]).toMatchObject({ method: 'git.fetch', params: { refspecs: ['main', 'dev'] } });
  });

  it('browser fill and browser type', async () => {
    const t = cli(() => ({ text: 'ok' }));
    expect(await t.run('browser', 'fill', '#q', 'hello', 'big', 'world')).toBe(0);
    expect(t.sent[0]).toMatchObject({
      method: 'browser',
      params: { op: 'fill', selector: '#q', value: 'hello big world' },
    });
    expect(await t.run('browser', 'type', '#q', 'a', 'b', 'c')).toBe(0);
    expect(t.sent[1]).toMatchObject({
      method: 'browser',
      params: { op: 'type', selector: '#q', text: 'a b c' },
    });
  });

  it('delegate', async () => {
    const t = cli(() => ({ text: 'done' }));
    expect(await t.run('delegate', 'persona:x', 'write', 'the', 'plan', 'now')).toBe(0);
    expect(t.sent[0]).toMatchObject({
      method: 'delegate.run',
      params: { target: 'persona:x', task: 'write the plan now' },
    });
  });

  it('ledger search', async () => {
    const t = cli(() => ({ entries: [] }));
    await t.run('ledger', 'search', 'a', 'b', 'c');
    expect(t.err.join('')).not.toContain('does not take');
    expect(t.sent[0]).toMatchObject({ method: 'ledger.search', params: { query: 'a b c' } });
  });

  it('graph query', async () => {
    const t = cli(() => ({ text: 'answer' }));
    expect(await t.run('graph', 'query', 'who', 'calls', 'run')).toBe(0);
    expect(t.sent[0]).toMatchObject({ method: 'graph.query', params: { text: 'who calls run' } });
  });

  it('ceo show, search, route, diag workstation and dir add', async () => {
    const t = cli(() => ({ ok: true }));
    expect(await t.run('ceo', 'show', 'card', 'GWP', '1')).toBe(0);
    expect(t.sent[0]?.params).toMatchObject({ op: 'show', kind: 'card', ref: 'GWP 1' });
    expect(await t.run('ceo', 'search', 'cards', 'flaky', 'login', 'test')).toBe(0);
    expect(t.sent[1]?.params).toMatchObject({ op: 'search', in: 'cards', q: 'flaky login test' });
    expect(await t.run('ceo', 'route', 'who', 'fixes', 'this')).toBe(0);
    expect(t.sent[2]?.params).toMatchObject({ q: 'who fixes this' });
    expect(await t.run('ceo', 'diag', 'workstation', 'my', 'box')).toBe(0);
    expect(t.sent[3]?.params).toMatchObject({ ref: 'my box' });
    expect(await t.run('ceo', 'dir', 'add', '/a', 'b')).toBe(0);
    expect(t.sent[4]?.params).toMatchObject({ path: '/a b' });
  });

  it('every free entry is free and lets any number of words through', () => {
    for (const key of free) {
      const words = keyWords(key);
      const [verb, ...rest] = words as [string, ...string[]];
      expect(() => checkLooseWords(verb, parseArgs([...rest, 'a', 'b', 'c', 'd'], verb))).not.toThrow();
    }
    for (const verb of NEVER_REFUSED) expect(AOM_LOOSE_WORDS[verb]).toBe('free');
    expect(AOM_LOOSE_WORDS['ceo guard']).toBe('free');
  });
});

describe('the table covers every command', () => {
  it('every dispatched verb has an entry and every entry names a verb', () => {
    expect(tableGaps(AOM_VERBS, AOM_LOOSE_WORDS)).toEqual({ missing: [], unknown: [] });
  });

  it('the comparison names a verb without an entry and an entry without a verb', () => {
    expect(tableGaps([...AOM_VERBS, 'new-verb'], AOM_LOOSE_WORDS).missing).toEqual(['new-verb']);
    expect(tableGaps(AOM_VERBS, { ...AOM_LOOSE_WORDS, 'gone sub': 0 }).unknown).toEqual(['gone']);
  });

  it('the browser entries are the browser ops', () => {
    const ops = Object.keys(AOM_LOOSE_WORDS)
      .filter((k) => k.startsWith('browser '))
      .map((k) => k.slice('browser '.length));
    expect(ops.sort()).toEqual([...BROWSER_OPS].sort());
  });

  it('every sub-command word of the table is still handled in the CLI', () => {
    const src = readFileSync(new URL('../src/aom/aom-cli.ts', import.meta.url), 'utf8');
    const start = src.indexOf('export const AOM_LOOSE_WORDS');
    const end = src.indexOf('\n};\n', start);
    const rest = src.slice(0, start) + src.slice(end);
    const subs = new Set(
      Object.keys(AOM_LOOSE_WORDS)
        .flatMap((k) => k.split(' ').slice(1))
        .filter((w) => w !== '*' && !w.startsWith('x-')),
    );
    const browser = new Set<string>(BROWSER_OPS);
    // a sub-command is a quoted word (`case 'read':`) or an object key (`{ skip: 'batch_skip' }[sub]`)
    const handled = (w: string) => rest.includes(`'${w}'`) || new RegExp(`[\\s{,]${w}: `).test(rest);
    const gone = [...subs].filter((w) => !browser.has(w) && !handled(w));
    expect(gone).toEqual([]);
  });

  it('a verb with no bare or `*` entry refuses an unknown sub-command and sends nothing', async () => {
    const verbs = AOM_VERBS.filter(
      (v) =>
        !NEVER_REFUSED.includes(v) &&
        !Object.hasOwn(AOM_LOOSE_WORDS, v) &&
        !Object.hasOwn(AOM_LOOSE_WORDS, `${v} *`),
    );
    expect(verbs.length).toBeGreaterThan(20);
    for (const verb of verbs) {
      const t = cli(() => ({}));
      const code = await t.run(verb, 'x-unknown');
      expect({ verb, code, sent: t.sent.length }).toEqual({ verb, code: 1, sent: 0 });
    }
  });
});

describe('parser: values that used to fall out as loose words', () => {
  it('consult --order FIRST THEN is the flag value FIRST,THEN', () => {
    const p = parseArgs(['answer', '--order', 'P-1', 'P-2', '--text', 't'], 'consult');
    expect(p.flags.get('order')).toEqual(['P-1,P-2']);
    expect(p.positionals).toEqual(['answer']);
    expect(parseArgs(['ask', '--propose-order', 'P-1,P-2', 'x'], 'consult')).toMatchObject({
      positionals: ['ask', 'x'],
    });
    expect(
      parseArgs(['ask', '--propose-order', 'P-1', '--question', 'q'], 'consult').flags.get('propose-order'),
    ).toEqual(['P-1']);
  });

  it('ceo --decision takes a value; investigation record --decision stays a switch', () => {
    expect(parseArgs(['--decision', 'approve'], 'ceo').flags.get('decision')).toEqual(['approve']);
    expect(parseArgs(['record', '--decision'], 'investigation').flags.get('decision')).toEqual(['true']);
  });

  it('aom ceo act approve-step --decision approve sends the decision', async () => {
    const t = cli(() => ({ ok: true }));
    expect(
      await t.run(
        'ceo',
        'act',
        'approve-step',
        '--card',
        'C-1',
        '--decision',
        'approve',
        '--reason',
        'r',
        '--confidence',
        '0.9',
      ),
    ).toBe(0);
    expect(t.sent[0]?.params).toMatchObject({
      op: 'act',
      action: 'approve-step',
      params: { decision: 'approve' },
    });
  });

  it('consult answer --order FIRST THEN reports the order', async () => {
    const t = cli();
    await t.run('consult', 'answer', '--order', 'P-1', 'P-2', '--text', 'first P-1');
    expect(t.err.join('')).not.toContain('does not take');
    expect(t.sent[0]?.path).toContain('report');
  });
});

describe('aom checks rerun (GWP-879)', () => {
  it('asks the runner to drop the cached check results and prints its answer', async () => {
    const t = cli((m) =>
      m === 'checks.rerun' ? { message: 'The cached handoff check results were dropped.' } : undefined,
    );
    expect(await t.run('checks', 'rerun')).toBe(0);
    expect(t.sent).toEqual([expect.objectContaining({ method: 'checks.rerun', params: {} })]);
    expect(t.out.join('')).toBe('The cached handoff check results were dropped.\n');
  });

  it('refuses another sub-command and sends nothing', async () => {
    const t = cli(() => ({}));
    expect(await t.run('checks')).toBe(1);
    expect(t.err.join('')).toContain('usage: aom checks rerun');
    expect(t.sent).toEqual([]);
  });
});
