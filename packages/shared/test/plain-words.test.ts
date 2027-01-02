import { existsSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ALLOW, SCOPE } from '../src/plain-words/core-scope.ts';
import {
  blankTextExceptions,
  findOldWords,
  htmlTexts,
  humanTexts,
  markdownTexts,
  oldWordsPattern,
  PLAIN_WORDS,
  powerShellTexts,
  shellTexts,
  TEXT_EXCEPTIONS,
  visibleMarkdown,
} from '../src/plain-words/index.ts';

const ROOT = join(import.meta.dirname, '../../..');

/** Every old word found in a source, as `line:old`. */
function hits(fileName: string, code: string, rules: Parameters<typeof humanTexts>[3] = {}): string[] {
  return humanTexts(ts, fileName, code, rules).flatMap((t) =>
    findOldWords(t.text, { kind: t.kind, file: fileName }).map((h) => `${t.line}:${h.old}`),
  );
}

describe('humanTexts with findOldWords (TS, TSX, JS)', () => {
  it('finds JSX text and string literals, not a command box or an identifier', () => {
    const src = [
      "import { workstationApi } from './workstation-api';",
      'export function Card() {',
      "  const label = 'Pick a workstation for this team';",
      '  const runner = workstationApi.runner;',
      '  return (',
      '    <div>',
      '      <p>Add a workstation to start</p>',
      '      <code>guildwise-runner sandbox</code>',
      '      <span>{label}</span>',
      '    </div>',
      '  );',
      '}',
    ].join('\n');
    expect(hits('apps/web/src/Card.tsx', src)).toEqual(['3:workstation', '7:workstation']);
  });

  it('reports line and column of the text', () => {
    const [t] = humanTexts(ts, 'a.tsx', 'const x = 1;\nconst y = <b>\n  Open the runner\n</b>;');
    expect(t).toMatchObject({ line: 3, column: 3, text: 'Open the runner', kind: 'prose' });
  });

  it('skips code contexts', () => {
    const src = [
      "import x from 'workstation';",
      "export * from './runner.ts';",
      "const lazy = import('./sandbox.ts');",
      "const r = require('installer');",
      "const u = new URL('/settings/workstations', base);",
      "if (kind === 'Workstation offline') go();",
      "type K = 'Runner stopped' | 'runner';",
      "const o = { formerly: ['Workstation'], aliases: ['Agents'], keywords: ['runner'], className: 'Runner box' };",
      "const el = <a data-testid='Runner card' className='Sandbox x' href='/runners'>x</a>;",
      "const t = m['Workstation name'];",
      "switch (s) { case 'Runner offline': break; }",
      "const c = <LocalCommand command='guildwise-runner doctor' />;",
      'const d = <LocalCommand>Run the runner</LocalCommand>;',
      "const label = 'Standard';",
      "const note = 'Install `aom-runner` first';",
      "const q = 'SELECT id FROM workstations WHERE runner_id = $1';",
      'const e = sql`EXISTS (SELECT 1 FROM workstations w WHERE w.id = ${id})`;',
      'const f = `workstation_id IN (SELECT id FROM workstations WHERE org_id = ${org})`;',
      "const g = 'CREATE TEMP TABLE runner_x (id int)';",
      'const h = `LEFT JOIN workstations w ON w.id = s.workstation_id`;',
      "reply.header('content-security-policy', \"sandbox; default-src 'none'\");",
      "const n = 'Run guildwise-runner).';",
      "const k = 'workstation';",
      "if (text.includes('Runner stopped')) go();",
      "log.warn('Runner went away');",
    ].join('\n');
    expect(hits('apps/server/src/push/x.tsx', src)).toEqual([]);
  });

  it('console output is a log in browser code and a text for people elsewhere', () => {
    const src = "console.log('The runner is up');";
    expect(hits('apps/web/src/x.ts', src, { browser: true })).toEqual([]);
    expect(hits('apps/runner/src/setup/x.ts', src, { browser: false })).toEqual(['1:runner']);
  });

  it('template literals: text parts are checked, expressions are code', () => {
    const src = 'const m = `Your ${workstation.name} workstation is ${runner ? "up" : "down"}`;';
    expect(hits('apps/web/src/x.ts', src)).toEqual(['1:workstation']);
  });

  it('only: texts outside the named functions are not scanned', () => {
    const src = [
      "const agentNote = 'tell the runner';",
      'class Runner {',
      "  releasePrepare() { return 'The runner could not prepare'; }",
      "  other() { return 'runner text for agents'; }",
      '}',
      "function forPeople() { return 'The installer failed'; }",
    ].join('\n');
    expect(hits('x.ts', src, { only: ['Runner.releasePrepare', 'forPeople'] })).toEqual([
      '3:runner',
      '6:installer',
    ]);
  });

  it('a JSX attribute for people is checked, a data attribute is not', () => {
    expect(hits('x.tsx', "<input aria-label='Workstation name' data-x='Workstation name' />")).toEqual([
      '1:workstation',
    ]);
  });
});

describe('the other file types', () => {
  it('Markdown: frontmatter title and body, not code, links or other keys', () => {
    const md = [
      '---',
      'title: Set up a workstation',
      'formerly: [workstation, runner]',
      '---',
      '',
      'Open the [settings](/help/runner) and run `guildwise-runner doctor`.',
      '```sh',
      'guildwise-runner sandbox',
      '```',
      '<!-- the old installer -->',
      'The runner starts.',
    ].join('\n');
    expect(visibleMarkdown(md).split('\n')).toHaveLength(md.split('\n').length);
    const found = markdownTexts(md).flatMap((t) => findOldWords(t.text).map((h) => `${t.line}:${h.old}`));
    expect(found).toEqual(['2:workstation', '11:runner']);
  });

  it('shell: output helpers, report only from its detail', () => {
    const sh = [
      '# the runner comment',
      'note "The runner is ready"',
      'report "installer" start "linux"',
      'report "x" ok "runner connected"',
      'say "Using ${INSTALLER_DIR}"',
      'local runner="x"',
      'warn "sandbox"',
    ].join('\n');
    const found = shellTexts(sh).flatMap((t) =>
      findOldWords(t.text, { kind: 'literal' }).map((h) => `${t.line}:${h.old}`),
    );
    expect(found).toEqual(['2:runner', '4:runner']);
  });

  it('PowerShell: output helpers, Send-Report only from its detail', () => {
    const ps = [
      "Write-Host 'The runner is ready'",
      "Send-Report 'installer' 'start'",
      "Send-Report 'x' 'ok' 'workstation linked'",
      '$runner = "The runner"',
      'Write-Info "Folder $env:RUNNER_HOME"',
    ].join('\n');
    const found = powerShellTexts(ps).flatMap((t) => findOldWords(t.text).map((h) => `${t.line}:${h.old}`));
    expect(found).toEqual(['1:runner', '3:workstation']);
  });

  it('HTML: text and title attributes, not scripts, code or comments', () => {
    const html = [
      '<title>Guildwise app</title>',
      '<button title="Stop the runner">Stop</button>',
      '<script>const runner = "The runner";</script>',
      '<code>guildwise-runner</code><pre>runner</pre>',
      '<!-- the runner -->',
      '<p>Your workstation is linked</p>',
    ].join('\n');
    const found = htmlTexts(html).flatMap((t) => findOldWords(t.text).map((h) => `${t.line}:${h.old}`));
    expect(found).toEqual(['2:runner', '6:workstation']);
  });
});

describe('findOldWords', () => {
  const cases: Array<[string, string]> = [
    ['Add a workstation', 'workstation'],
    ['The runner stopped', 'runner'],
    ['Download the installer', 'installer'],
    ['Runs in a sandbox', 'sandbox'],
    ['A dedicated user runs it', 'dedicated user'],
    ['Commands run in the harness box', 'box'],
    ['Pick a distro', 'distro'],
    ['Ask the CEO agent', 'CEO agent'],
    ['The Standard profile asks less', 'Standard profile'],
    ['Switch back to Standard', 'Standard'],
    ['Agents', 'Agents'],
  ];
  it.each(cases)('%s -> %s', (text, old) => {
    const found = findOldWords(text);
    expect(found.map((h) => h.old)).toEqual([old]);
    expect(found[0]?.use).toBe(PLAIN_WORDS.find((w) => w.old === old)?.use);
  });

  it('every word has a case', () => {
    expect(PLAIN_WORDS.map((w) => w.old)).toEqual(cases.map(([, old]) => old));
  });

  it.each(TEXT_EXCEPTIONS.map((e) => [e.example, e.reason]))('exception: %s', (example) => {
    expect(findOldWords(example)).toEqual([]);
  });

  it('the Guildwise runner name passes only when quoted; in prose it is flagged', () => {
    for (const t of [
      'restart the Guildwise runner',
      'The Guildwise runner is offline',
      'Open Task Scheduler and find Guildwise HQ runner',
    ])
      expect(findOldWords(t), t).toHaveLength(1);
    for (const t of [
      'adds a start-up task named "Guildwise HQ runner"',
      'find “Guildwise HQ runner” in Task Scheduler',
    ])
      expect(findOldWords(t), t).toEqual([]);
  });

  it('blankTextExceptions blanks only the exceptions and keeps offsets', () => {
    const text = 'Claude Code sandboxing is not the sandbox';
    const out = blankTextExceptions(text);
    expect(out).toHaveLength(text.length);
    expect(out).not.toMatch(/sandboxing/);
    expect(out.endsWith('the sandbox')).toBe(true);
  });

  it('installer and distro point to setup and Linux version', () => {
    expect(findOldWords('Run the installer again')[0]?.use).toMatch(/^setup/);
    expect(findOldWords('Your distro is too old')[0]?.use).toBe('Linux version');
  });

  it('box: only the box agents work in, never a part of a page', () => {
    for (const t of ["the runner's harness box cannot start", 'the sealed test box', "an agent's box"])
      expect(
        findOldWords(t).map((h) => h.old),
        t,
      ).toContain('box');
    for (const t of [
      'Type in the message box',
      'Paste it into the copy-paste box',
      'Use the search box',
      'Set a time box of two hours',
      'Shown in a code box',
      'Drawn as boxes and arrows',
      'Tick the box above',
      'DevOps works inside the safety box',
    ])
      expect(findOldWords(t), t).toEqual([]);
  });

  it("a runtime's own sandbox, named as the product names it, passes", () => {
    for (const t of [
      'the Claude Code sandbox blocks this command',
      'the Codex sandbox is off',
      'the Gemini CLI sandbox',
      'the opencode sandbox',
    ])
      expect(findOldWords(t), t).toEqual([]);
    expect(findOldWords('the sandbox could not start')).toHaveLength(1);
  });

  it('a single agent and a count of agents are not the group', () => {
    expect(findOldWords('3 agents are working')).toEqual([]);
    expect(findOldWords('Ask an agent')).toEqual([]);
  });

  it('a lone lowercase literal is a code value; a capitalised one is a label', () => {
    expect(findOldWords('runner', { kind: 'literal' })).toEqual([]);
    expect(findOldWords('Runner', { kind: 'literal' })).toHaveLength(1);
    expect(findOldWords('Standard', { kind: 'literal', file: 'apps/web/src/x.ts' })).toEqual([]);
    expect(findOldWords('Standard', { kind: 'literal', file: 'apps/runner/src/setup/x.ts' })).toHaveLength(1);
  });

  it('code tokens are blanked: backticks, paths, flags, kebab-case, dotted names', () => {
    for (const t of [
      'Run `guildwise-runner doctor`',
      'Open ~/.aom-runner/config.json',
      'Use --runner-dir',
      'Start guildwise-runner.',
      'Start x.sandbox now',
      'Set ${dir}.sandbox to off',
      'Read docs/runner.md',
    ]) {
      expect(findOldWords(t), t).toEqual([]);
    }
  });

  it('gives the index and is safe to call again (no shared regex state)', () => {
    expect(findOldWords('Open the runner')[0]).toMatchObject({ index: 9, match: 'runner' });
    expect(findOldWords('Open the runner')[0]).toMatchObject({ index: 9, match: 'runner' });
  });

  it('oldWordsPattern matches every old word', () => {
    for (const [text] of cases) expect(oldWordsPattern().test(text), text).toBe(true);
    expect(oldWordsPattern().test('Add a computer')).toBe(false);
  });
});

describe('the scope and allow-list of this repository', () => {
  it('a short allow-list, each entry with a reason', () => {
    // 8 for the rest of the repository, 8 for the texts only agents read in the chat and delegate code of the Guildwise app,
    // 2 for a hold tag and a log line in the files a chat turn start reaches
    expect(ALLOW.length).toBeLessThanOrEqual(18);
    for (const a of ALLOW) {
      expect(a.reason.trim(), a.file).not.toBe('');
      expect(existsSync(join(ROOT, a.file)), a.file).toBe(true);
    }
  });

  it('every scope path exists, and the shared package is never scanned whole', () => {
    for (const e of SCOPE.include) {
      const path = typeof e === 'string' ? e : e.path;
      expect(existsSync(join(ROOT, path)), path).toBe(true);
      expect(path).not.toMatch(/^packages\/shared(\/src)?$/);
      expect(path).not.toMatch(/^docs\b/);
    }
  });
});
