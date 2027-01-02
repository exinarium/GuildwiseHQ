import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RUNNER_CLI_VERBS } from '../src/cli-verbs.ts';

/**
 * Every runner command a person is told to type must work as shown. On a computer with a dedicated runner user the
 * program is in that user's ~/.local/bin, off the person's PATH and off sudo's secure_path, so:
 *
 * - Rule 1 (everywhere): never `sudo [-u <user>] [-H] [--] guildwise-runner...` with a bare program name.
 * - Rule 2 (product strings of the runner, the admin tool, the server, the installer and the web app): never a
 *   hand-written `guildwise-runner <verb>` command; such texts come from the one builder (`cliHint()` in the runner,
 *   `runnerCommandText()` on the server and the web, `runner_cmd` in the installer, `runnerCmd` in the admin tool).
 *   Generic docs and help articles may show the short form, with the explanation of the full one.
 *
 * A hit that is not a command a person types (a process call, a log of the program's own name) is allowed with a
 * `runner-command-text: <reason>` comment on the line before it.
 */

const ROOT = resolve(__dirname, '../../..');

const RULE1 = /sudo\s+(?:-u\s+\S+\s+)?(?:-H\s+)?(?:--\s+)?guildwise-runner(?:-[a-z0-9-]+)?(?=[\s`'"<)\\]|$)/;
const RULE2 = new RegExp(
  `(?<![\\w/.$-])guildwise-runner(?:-[a-z0-9-]+)? +(?:${RUNNER_CLI_VERBS.map((v) => v.replace(/-/g, '\\-')).join('|')})(?![\\w-])`,
);
const ALLOW = /runner-command-text:/;

const RULE1_EXCLUDE = [
  /^docs\/investigations\//,
  /^docs\/benchmarks\//,
  /(^|\/)CHANGELOG\.md$/,
  /(^|\/)test\//,
  /(^|\/)e2e\//,
  /\.test\.[cm]?[jt]sx?$/,
];
const RULE1_ROOTS = /^(apps|packages|docs|scripts)\/|^README/;
const TEXT_EXT = /\.(?:[cm]?[jt]sx?|sh|ps1|md|html|json)$/;

const RULE2_ROOTS =
  /^(apps\/runner\/src|apps\/runner\/admin|apps\/server\/src|apps\/web\/src|packages\/shared\/src)\//;
const RULE2_EXCLUDE = [
  /^apps\/server\/src\/assistant\/pack\//,
  /^apps\/server\/src\/installer\/templates\/windows\.ps1$/,
  /^apps\/web\/src\/help\//,
  /^apps\/web\/src\/whats-new\//,
  /(^|\/)test\//,
  /\.test\.[cm]?[jt]sx?$/,
  // the builders
  /^apps\/runner\/src\/policy\/local-command\.ts$/,
  /^apps\/runner\/src\/setup\/short-command\.ts$/,
  /^apps\/runner\/src\/cli-verbs\.ts$/,
  /^packages\/shared\/src\/security\/runner-command\.ts$/,
];
const RULE2_EXT = /\.(?:[cm]?[jt]sx?|sh|html)$/;

export interface Hit {
  file: string;
  line: number;
  rule: 1 | 2;
  text: string;
}

/** A code comment line (never shown to a person). */
function isComment(line: string, file: string): boolean {
  const t = line.trim();
  if (file.endsWith('.sh')) return t.startsWith('#');
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('{/*');
}

/** Scans one file's text. Exported for the planted-string check. */
export function scanText(file: string, text: string): Hit[] {
  const hits: Hit[] = [];
  const rule1 = RULE1_ROOTS.test(file) && !RULE1_EXCLUDE.some((r) => r.test(file));
  const rule2 = RULE2_ROOTS.test(file) && RULE2_EXT.test(file) && !RULE2_EXCLUDE.some((r) => r.test(file));
  if (!rule1 && !rule2) return hits;
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (i > 0 && ALLOW.test(lines[i - 1] ?? '')) return;
    if (rule1 && RULE1.test(line)) hits.push({ file, line: i + 1, rule: 1, text: line.trim() });
    else if (rule2 && !isComment(line, file) && RULE2.test(line))
      hits.push({ file, line: i + 1, rule: 2, text: line.trim() });
  });
  return hits;
}

function trackedFiles(): string[] {
  return execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n')
    .filter((f) => f && TEXT_EXT.test(f) && (RULE1_ROOTS.test(f) || RULE2_ROOTS.test(f)));
}

export function scanRepository(): Hit[] {
  const hits: Hit[] = [];
  for (const f of trackedFiles()) {
    let text: string;
    try {
      text = readFileSync(join(ROOT, f), 'utf8');
    } catch {
      continue;
    }
    hits.push(...scanText(f, text));
  }
  return hits;
}

describe('runner command texts', () => {
  it('no text shows a runner command that does not work as shown', () => {
    const hits = scanRepository();
    const msg = hits
      .map(
        (h) =>
          `${h.file}:${h.line}: ${h.rule === 1 ? 'sudo with a bare program name' : 'hand-written runner command'}: ${h.text}`,
      )
      .join('\n');
    expect(
      msg,
      'use cliHint() (runner), runnerCommandText() (server, web), runner_cmd (installer) or runnerCmd (admin tool)',
    ).toBe('');
  }, 60_000);

  it('fails on a planted broken text', () => {
    expect(
      scanText(
        'apps/web/src/pages/Planted.tsx',
        "const t = 'Run `guildwise-runner passkey trust` on the computer';",
      ),
    ).toHaveLength(1);
    expect(
      scanText(
        'docs/PLANTED.md',
        'Run `sudo -u guildwise-runner-uat -H guildwise-runner approvals passkey add`.',
      ),
    ).toEqual([expect.objectContaining({ rule: 1 })]);
    expect(
      scanText('apps/server/src/installer/templates/common.sh', '  say "Run guildwise-runner doctor"'),
    ).toHaveLength(1);
    // shared words reach the web pages and the runner too (the safety sheet's terminal line)
    expect(
      scanText(
        'packages/shared/src/safety.ts',
        "  readOnly: 'Change it in the terminal: guildwise-runner setup',",
      ),
    ).toEqual([expect.objectContaining({ rule: 2 })]);
    // the preflight fix hints are scanned too
    expect(
      scanText('packages/shared/src/preflight/fixes.ts', "  'x': 'run guildwise-runner doctor',"),
    ).toEqual([expect.objectContaining({ rule: 2 })]);
  });

  it('knows every top-level command the runner registers, so a new verb cannot slip past the guard', () => {
    const sources = [
      'apps/runner/src/cli.ts',
      'apps/runner/src/policy/cli.ts',
      'apps/runner/src/window/cli.ts',
      'apps/runner/src/setup/command.ts',
    ];
    const registered = new Set<string>();
    for (const f of sources) {
      const text = readFileSync(join(ROOT, f), 'utf8');
      for (const m of text.matchAll(/\bprogram\s*\.command\(\s*'([a-z][a-z-]*)/g))
        registered.add(m[1] as string);
    }
    expect(registered.size).toBeGreaterThan(30);
    expect([...RUNNER_CLI_VERBS].sort()).toEqual([...registered].sort());
  });

  it('flags the verbs added to the list (maintenance, signing, deploy, backend, org-folder and others)', () => {
    for (const verb of [
      'maintenance list',
      'signing add-key',
      'deploy pin-commit off',
      'formatter pin',
      'backend set gateway',
      'org-folder set',
      'updates allow-unsigned',
    ])
      expect(
        scanText('apps/runner/src/x.ts', `const t = 'run guildwise-runner ${verb}';`),
        verb,
      ).toHaveLength(1);
  });

  it('does not flag working forms, comments or the runner user name', () => {
    expect(
      scanText(
        'docs/OK.md',
        'Run `sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner setup` or `guildwise-runner setup`.',
      ),
    ).toEqual([]);
    expect(scanText('apps/runner/src/x.ts', '// guildwise-runner setup writes the policy')).toEqual([]);
    expect(
      scanText('apps/runner/src/x.ts', "const t = 'runs as guildwise-runner and keeps its files';"),
    ).toEqual([]);
    expect(scanText('apps/runner/src/x.ts', 'const t = `${cliHint("setup")}`;')).toEqual([]);
    expect(
      scanText(
        'apps/runner/src/x.ts',
        "// runner-command-text: the program's own usage line\nconst t = 'guildwise-runner setup';",
      ),
    ).toEqual([]);
  });
});
