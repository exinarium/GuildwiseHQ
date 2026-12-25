import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AOM_VERBS, type AomContext, checkLooseWords, parseArgs, runAom } from '../src/aom/aom-cli.ts';

// Every aom command shown to agents (role instructions, prompts, skills, docs, help, the CEO brief, aom's own usage) is
// accepted by the parser and the loose-word table: none gives a usage error.

const ROOT = join(import.meta.dirname, '..', '..', '..');

/** Shown in the docs but not a verb of this version, with the reason. */
const NOT_VERBS: Record<string, string> = {
  hygiene:
    'documented (DevOps prompt, docs/RUNNER.md) but no verb exists in this version: a separate follow-up',
};

function files(dir: string, keep: (path: string) => boolean): string[] {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) return [];
  if (statSync(abs).isFile()) return [abs];
  return (readdirSync(abs, { recursive: true }) as string[])
    .map((f) => join(abs, f))
    .filter((f) => statSync(f).isFile() && keep(f));
}

const SOURCES = [
  ...files('packages/shared/src/prompt', (f) => f.endsWith('.ts')),
  ...files('packages/shared/test/__snapshots__', () => true),
  ...files('packages/capabilities/skills', (f) => f.endsWith('SKILL.md')),
  ...files('docs/RUNNER.md', () => true),
  ...files('apps/web/src/help/articles', (f) => f.endsWith('.md')),
  ...files('apps/server/src/ceo/brief.ts', () => true),
];

/** The `aom ...` spans and the lines that start with `aom ` of a text. */
export function extractExamples(text: string): string[] {
  const t = text.replace(/\\`/g, '`').replace(/\\'/g, "'").replace(/\\n/g, '\n');
  const found: string[] = [];
  for (const m of t.matchAll(/`(aom [^`\n]+)`/g)) found.push(m[1] as string);
  for (const line of t.split('\n')) {
    const l = line.replace(/^[\s>*\-$]+/, '').replace(/^\d+\.\s+/, '');
    if (l.startsWith('aom ') && !l.includes('`')) found.push(l);
  }
  return found;
}

/** Applies a rewrite until the text no longer changes. */
const fix = (s: string, re: RegExp, to: string): string => {
  let prev: string;
  let cur = s;
  do {
    prev = cur;
    cur = cur.replace(re, to);
  } while (cur !== prev);
  return cur;
};

/** The minimal and the maximal form of an example (the optional groups left out, or the flag ones kept). */
export function normalise(example: string): string[] {
  // a template value is one word
  let s = example.replace(/\$\{[^}]*\}/g, 'X');
  // a comment, a description column, another form after a wide `|`, a line continuation
  s = s.split(' # ')[0] as string;
  s = s.split(/\s{2,}(?=[A-Za-z(|])/)[0] as string;
  s = s.replace(/\\\s*$/, '').trim();
  // every placeholder is one word
  s = s.replace(/<[^<>]*>/g, 'X');
  s = s.replace(/"[^"]*"/g, 'X');
  // a flag followed by `...` (any value): the value is one word
  s = s.replace(/(--[\w-]+) (?:\.\.\.|…)(?=\s|\]|$)/g, '$1 X');
  // `--a X|--b Y`: the first alternative
  s = s.replace(/\|--[\w-]+(?: [^\s\-[\]|][^\s\]]*)?/g, '');
  // `--<param> <value>`: a flag named by a placeholder stands for the action's own flags
  s = s.replace(/--X(?: [^\s\-[\]][^\s\]]*)?/g, '');
  // (a | b) is its first alternative
  s = fix(s, /\(([^()|]*?)\s*\|[^()]*\)/, '$1');
  s = s.replace(/\(([^()]*)\)/g, '$1');
  // the optional groups, innermost first: left out (minimal), or kept when they hold flags or values (maximal)
  let maximal = s;
  for (let prev = ''; prev !== maximal; ) {
    prev = maximal;
    maximal = maximal.replace(/\[([^[\]]*)\]/, (_m, inner: string) =>
      /^\s*(--|X)/.test(inner) ? inner : '',
    );
  }
  const forms = [fix(s, /\[[^[\]]*\]/, ''), maximal];
  return [
    ...new Set(
      forms.map((f) =>
        (f.split(/ \| /)[0] as string)
          .split(/\s+/)
          .filter((w) => w && w !== '...' && w !== '…')
          .map((w) => w.replace(/(\.\.\.|…)$/, '').replace(/^([^|]+)\|.*$/, '$1'))
          .filter(Boolean)
          .join(' '),
      ),
    ),
  ];
}

/** A quote-aware split of a command line. */
function words(line: string): string[] {
  return [...line.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? (m[3] as string));
}

/** Null when the parser and the table accept the example, else why not. */
export function refusal(example: string): string | null {
  const [, verb, ...rest] = words(example);
  if (verb === undefined) return null;
  try {
    let p: ReturnType<typeof parseArgs>;
    try {
      p = parseArgs(rest, verb);
    } catch (err) {
      // prose that names a flag without its value (`aom run fail --reason`)
      if (!(err instanceof Error) || !err.message.endsWith('needs a value')) throw err;
      p = parseArgs([...rest, 'X'], verb);
    }
    checkLooseWords(verb, p);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function usageTexts(): Promise<string[]> {
  const out: string[] = [];
  const ctx: AomContext = {
    env: {},
    io: { out: (s) => out.push(s), err: (s) => out.push(s) },
    fetch: async () => new Response('{}'),
    readFile: () => '',
  };
  await runAom(['help'], ctx);
  await runAom(['ceo'], { ...ctx, env: { AOM_IPC_URL: 'http://127.0.0.1:1', AOM_SHIFT_TOKEN: 't' } });
  return out;
}

describe('every aom example shown to agents is accepted', () => {
  it('the normaliser turns documented forms into command lines', () => {
    expect(
      normalise('aom question --text "<q>" [--option "<a>"]... [--recommend <n>] --doing "<d>"'),
    ).toEqual([
      'aom question --text X --doing X',
      'aom question --text X --option X --recommend X --doing X',
    ]);
    expect(normalise('aom review approve|changes --note "<t>"  ends the shift')).toEqual([
      'aom review approve --note X',
    ]);
    expect(normalise("aom card update <REF> --json '<json>' | --file <f>")).toEqual([
      "aom card update X --json 'X'",
    ]);
    expect(refusal('aom question --text X stray')).toContain('aom question does not take "stray"');
    expect(refusal('aom run fail --reason')).toBeNull();
  });

  it('all examples from the instructions, prompts, snapshots, skills, docs, help, CEO brief and aom usage', async () => {
    expect(SOURCES.length).toBeGreaterThan(40);
    const texts: Array<[string, string]> = [
      ...SOURCES.map((f): [string, string] => [relative(ROOT, f), readFileSync(f, 'utf8')]),
      ...(await usageTexts()).map((t): [string, string] => ['aom help / ceo usage', t]),
    ];
    const failures: string[] = [];
    const unknownVerbs: string[] = [];
    let checked = 0;
    const seen = new Set<string>();
    for (const [file, text] of texts) {
      for (const example of extractExamples(text)) {
        for (const form of normalise(example)) {
          const verb = words(form)[1];
          if (!verb || !/^[a-z][a-z0-9-]*$/.test(verb) || NOT_VERBS[verb]) continue;
          if (!AOM_VERBS.includes(verb)) {
            unknownVerbs.push(`${file}: ${example}`);
            continue;
          }
          if (seen.has(form)) continue;
          seen.add(form);
          checked++;
          const why = refusal(form);
          if (why) failures.push(`${file}: ${example}\n    as: ${form}\n    -> ${why}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(200);
    expect(failures.join('\n')).toBe('');
    expect(unknownVerbs.join('\n')).toBe('');
  });
});
