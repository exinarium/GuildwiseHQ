import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { BUILTIN_ROLES, type DevopsShift, renderDevopsPrompt } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { AOM_LOOSE_WORDS, AOM_VERBS, USAGE } from '../src/aom/aom-cli.ts';

// Every `aom <verb> [<sub>]` named in an agent instruction (roles, prompts, docs/RUNNER.md, aom's own usage) is a
// command the CLI knows: an instruction never sends an agent to "not available in this version".

const ROOT = join(import.meta.dirname, '..', '..', '..');

// `aom <verb> [<sub>]` named in a text. A hyphen after aom (aom-env, aom-runner) is another program.
const MENTION = /(?<![\w/.-])aom ([a-z][a-z0-9-]*)(?: ([a-z][a-z0-9-]*))?/g;
/** Prose words after "aom", never commands (each is asserted not to be a verb). */
export const PROSE: ReadonlySet<string> = new Set(['command', 'commands', 'cli', 'shim', 'verb', 'verbs']);

/** The verbs instructions may name: every verb `runAom` dispatches, plus `help`, which it answers itself. */
const VERB_NAMES: ReadonlySet<string> = new Set([...AOM_VERBS, 'help']);

/**
 * The sub-verbs of a verb whose sub-commands form a closed set: the table has `verb sub` keys and neither a bare `verb`
 * (it takes a positional of its own) nor `verb *` (any word). Null when the second word is not checked.
 */
export function subsOf(verb: string): ReadonlySet<string> | null {
  const keys = Object.keys(AOM_LOOSE_WORDS);
  if (keys.includes(verb) || keys.includes(`${verb} *`)) return null;
  const subs = keys.filter((k) => k.startsWith(`${verb} `)).map((k) => k.split(' ')[1] as string);
  return subs.length ? new Set(subs) : null;
}

/** The `aom` commands in a text that the CLI does not know, as `line N: aom <verb> [<sub>]`. */
export function unknownAomCommands(
  text: string,
  verbs: ReadonlySet<string> = VERB_NAMES,
  subs: (verb: string) => ReadonlySet<string> | null = subsOf,
): string[] {
  const t = text.replace(/\\`/g, '`');
  const found: string[] = [];
  t.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(MENTION)) {
      const [, verb, sub] = m as unknown as [string, string, string | undefined];
      if (PROSE.has(verb)) continue;
      if (!verbs.has(verb)) {
        found.push(`line ${i + 1}: aom ${verb}${sub ? ` ${sub}` : ''}`);
        continue;
      }
      const known = subs(verb);
      if (sub && known && !known.has(sub)) found.push(`line ${i + 1}: aom ${verb} ${sub}`);
    }
  });
  return found;
}

function files(dir: string, keep: (path: string) => boolean): string[] {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) return [];
  if (statSync(abs).isFile()) return [abs];
  return (readdirSync(abs, { recursive: true }) as string[])
    .map((f) => join(abs, f))
    .filter((f) => statSync(f).isFile() && keep(f));
}

const SOURCE_FILES = [
  ...files('packages/shared/src/prompt', (f) => f.endsWith('.ts')),
  ...files('packages/shared/src/roles', (f) => f.endsWith('.ts')),
  ...files('packages/shared/src/devops', (f) => f.endsWith('.ts')),
  ...files('packages/shared/src/hygiene/index.ts', () => true),
  ...files('docs/RUNNER.md', () => true),
];

const plain: DevopsShift = {
  requestId: '0190a1b2-0000-7000-8000-000000000001',
  threadId: '0190a1b2-0000-7000-8000-000000000001',
  summary: 'Start the app',
  requestedBy: { kind: 'agent', id: '0190a1b2-0000-7000-8000-000000000002', name: 'Ada' },
  workstationName: 'Desk',
  access: { allowInstall: false, allowDocker: false, allowedPaths: [], sudo: false },
  history: [],
};
const hygienePrompt = renderDevopsPrompt({ ...plain, hygiene: { trigger: 'manual', repos: [] } });

describe('the extractor', () => {
  it('flags a command the CLI does not have', () => {
    expect(unknownAomCommands('Run `aom hygiene run` now.')).toEqual(['line 1: aom hygiene run']);
    expect(unknownAomCommands('ok\naom frobnicate --x 1')).toEqual(['line 2: aom frobnicate']);
  });
  it('flags an unknown sub-verb of a verb with a closed set of sub-verbs', () => {
    expect(subsOf('ledger')).not.toBeNull();
    expect(unknownAomCommands('`aom ledger bogus`')).toEqual(['line 1: aom ledger bogus']);
    expect(unknownAomCommands('`aom ledger search "x"`')).toEqual([]);
  });
  it('does not check the second word of a verb that takes its own positional or any sub-command', () => {
    expect(subsOf('card')).toBeNull();
    expect(unknownAomCommands('`aom card gwp-1`')).toEqual([]);
  });
  it('passes real commands, prose and other programs', () => {
    expect(
      unknownAomCommands('`aom devops-done --summary "x"`, `aom ledger search "x"`, `aom help`'),
    ).toEqual([]);
    expect(unknownAomCommands('this agent may run only the aom command in the shell')).toEqual([]);
    expect(unknownAomCommands('aom-env --timeout 5 -- x; aom-runner doctor')).toEqual([]);
  });
  it('the prose words are not verbs', () => {
    expect([...PROSE].filter((w) => VERB_NAMES.has(w))).toEqual([]);
  });
});

describe('agent instructions name only real aom commands', () => {
  it('every built-in role', () => {
    const bad = BUILTIN_ROLES.flatMap((r) =>
      unknownAomCommands([r.instructions, ...r.coreRules].join('\n')).map((u) => `${r.key}: ${u}`),
    );
    expect(bad).toEqual([]);
    expect(BUILTIN_ROLES.length).toBeGreaterThan(5);
  });
  it('the DevOps prompt of a plain, a scan and a repository hygiene request', () => {
    for (const p of [
      renderDevopsPrompt(plain),
      renderDevopsPrompt({ ...plain, scanKind: 'run_scan' }),
      hygienePrompt,
    ])
      expect(unknownAomCommands(p)).toEqual([]);
    expect(hygienePrompt).toContain('The runner does the tidy-up on its own');
    expect(hygienePrompt).not.toContain('aom hygiene');
  });
  it('the source of the shared prompts, roles and DevOps texts, and docs/RUNNER.md', () => {
    expect(SOURCE_FILES.some((f) => f.endsWith('RUNNER.md'))).toBe(true);
    expect(SOURCE_FILES.length).toBeGreaterThan(10);
    const bad = SOURCE_FILES.flatMap((f) =>
      unknownAomCommands(readFileSync(f, 'utf8')).map((u) => `${relative(ROOT, f)} ${u}`),
    );
    expect(bad).toEqual([]);
  });
  it("aom's own usage", () => {
    expect(unknownAomCommands(USAGE)).toEqual([]);
  });
});
