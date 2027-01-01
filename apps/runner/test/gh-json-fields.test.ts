import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { GH_CLI_PIN } from '@aom/shared';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { GH_JSON_FIELDS, ghJsonFieldCheckSh, ghJsonFieldError } from './gh-json-fields.ts';

const SRC = join(import.meta.dirname, '..', 'src');

/** Files whose `'--json'` literals are not gh calls (codex, claude, aom, option lists), each with its reason. */
const NOT_GH: Record<string, string> = {
  'adapters/codex.ts': 'codex exec --json',
  'adapters/claude-auth.ts': 'claude auth status --json',
  'adapters/mock-agent.ts': 'aom card --json',
  'adapters/mock-desk-chat.ts': 'aom ceo desk ... --json',
  'integrations/ai-found.ts': 'claude auth status --json',
  'integrations/claude-code.ts': 'claude auth status --json',
  'devops/guard.ts': 'option lists of other tools',
};

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return tsFiles(p);
    return p.endsWith('.ts') && !p.endsWith('.d.ts') ? [p] : [];
  });
}

interface JsonCall {
  where: string;
  command: string;
  fields: string;
}

/** Every array literal with a `'--json'` element in the runner's sources: gh calls, and the others (with their file). */
function scan(): { gh: JsonCall[]; unclassified: string[] } {
  const gh: JsonCall[] = [];
  const unclassified: string[] = [];
  for (const file of tsFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes("'--json'")) continue;
    const rel = relative(SRC, file).split('\\').join('/');
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const consts = new Map<string, string>();
    const collect = (n: ts.Node) => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        ts.isStringLiteralLike(n.initializer) &&
        ts.isVariableDeclarationList(n.parent) &&
        n.parent.flags & ts.NodeFlags.Const
      )
        consts.set(n.name.text, n.initializer.text);
      ts.forEachChild(n, collect);
    };
    collect(sf);
    const visit = (n: ts.Node) => {
      if (ts.isArrayLiteralExpression(n)) {
        const els = n.elements;
        const i = els.findIndex((e) => ts.isStringLiteralLike(e) && e.text === '--json');
        if (i >= 0) {
          const line = sf.getLineAndCharacterOfPosition(els[i]?.getStart() ?? 0).line + 1;
          const where = `${rel}:${line}`;
          const words = els.slice(0, 2).map((e) => (ts.isStringLiteralLike(e) ? e.text : '?'));
          const command = words.join(' ');
          const next = els[i + 1];
          if (GH_JSON_FIELDS.commands[command]) {
            const fields =
              next && ts.isStringLiteralLike(next)
                ? next.text
                : next && ts.isIdentifier(next)
                  ? consts.get(next.text)
                  : undefined;
            gh.push({ where, command, fields: fields ?? `<unresolved ${next?.getText() ?? 'nothing'}>` });
          } else if (!NOT_GH[rel]) unclassified.push(`${where} ${command}`);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { gh, unclassified };
}

describe('gh --json fields of the runner', () => {
  it('the field lists are those of the pinned gh', () => {
    expect(GH_JSON_FIELDS.version).toBe(GH_CLI_PIN.version);
    expect(GH_JSON_FIELDS.commands['repo view']).not.toContain('databaseId');
  });

  it('every gh --json call in apps/runner/src asks only for fields the pinned gh has', () => {
    const { gh, unclassified } = scan();
    // a --json array that is neither a known gh command nor in NOT_GH: add its field list, or classify the file
    expect(unclassified).toEqual([]);
    // a broken scanner must not pass with nothing found
    expect(gh.length).toBeGreaterThanOrEqual(18);
    for (const c of [
      'repo view',
      'repo list',
      'pr view',
      'pr list',
      'issue view',
      'issue list',
      'release view',
    ])
      expect(gh.map((x) => x.command)).toContain(c);
    const bad = gh.flatMap((c) =>
      c.fields
        .split(',')
        .filter((f) => !(GH_JSON_FIELDS.commands[c.command] ?? []).includes(f))
        .map((f) => `${c.where} ${c.command} ${f}`),
    );
    expect(bad).toEqual([]);
  });

  it('the fake gh refuses a field the pinned gh does not have, in its words and with exit 1', () => {
    const args = ['repo', 'view', 'a/b', '--json', 'url,databaseId'];
    const r = ghJsonFieldError(args);
    expect(r).toMatchObject({ exitCode: 1 });
    expect(r?.stderr).toMatch(/^Unknown JSON field: "databaseId"\nAvailable fields:\n {2}archivedAt\n/);
    expect(ghJsonFieldError(['repo', 'view', 'a/b', '--json', 'url,sshUrl,nameWithOwner'])).toBeNull();
    expect(ghJsonFieldError(['api', 'repos/a/b', '--jq', '.id'])).toBeNull();
    expect(ghJsonFieldError(['gist', 'list', '--json', 'id'])?.exitCode).toBe(1);

    const sh = `${ghJsonFieldCheckSh()}echo ok\n`;
    let err = '';
    let code = 0;
    try {
      execFileSync('/bin/sh', ['-c', sh, 'gh', ...args], { encoding: 'utf8', stdio: 'pipe' });
    } catch (e) {
      const x = e as { status: number; stderr: string };
      code = x.status;
      err = x.stderr;
    }
    expect(code).toBe(1);
    expect(err).toBe(r?.stderr);
    const ok = (a: string[]) =>
      execFileSync('/bin/sh', ['-c', sh, 'gh', ...a], { encoding: 'utf8', stdio: 'pipe' }).trim();
    expect(ok(['repo', 'view', 'a/b', '--json', 'url,sshUrl,isEmpty,owner'])).toBe('ok');
    expect(ok(['pr', 'view', '1', '--repo', 'a/b', '--json', 'headRefOid,baseRefOid'])).toBe('ok');
    expect(ok(['api', 'user', '--jq', '.login'])).toBe('ok');
  });
});
