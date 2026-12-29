import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAIN_ACCOUNT, ORG_ACCOUNT, SETUP_SCAN_CAPABILITY } from '@aom/shared';
import { oldWordsPattern, scanFile, scopeEntryFor } from '@aom/shared/plain-words';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ALLOW, SCOPE } from '../../../packages/shared/src/plain-words/core-scope.ts';
import { orderEligibility } from '../src/ceo/orders.ts';
import { claudeAccountLoginText, claudeAccountUsageText } from '../src/commands/claude-account-notices.ts';
import { blockedText } from '../src/commands/devops.ts';
import { overloadedAlertBody, overloadedAlertTitle } from '../src/commands/handoff-checks.ts';
import { assignmentBody } from '../src/commands/pack-holders.ts';
import {
  type ProviderAccountProblem,
  providerAccountLoginText,
  providerAccountUsageText,
} from '../src/commands/provider-account-notices.ts';
import { scanBlockedReason } from '../src/commands/setup-proposals.ts';
import {
  claudeAuthText,
  claudeUsageText,
  lowDiskText,
  windowErrorText,
} from '../src/commands/workstation-notices.ts';

// The desk notices the server raises use the plain words: computer, the Guildwise app, Team. A command shown in
// backticks keeps its own name (for example `guildwise-runner accounts add work` or `<runner command> ...`).

const OLD_WORDS = new RegExp(`${oldWordsPattern().source}|\\byour ceo\\b`, 'i');
/** The notice without the commands it shows: those are names a person types, not words. */
const words = (n: { title: string; body: string }) => `${n.title}\n${n.body}`.replace(/`[^`]*`/g, '`…`');
const projects = [{ key: 'TOY', fallback: false }];
const cli = { cli: 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner' };

const SRC = join(import.meta.dirname, '../src');
const ROOT = join(import.meta.dirname, '../../..');
/**
 * Texts written for agents (packs, the gateways, the CEO's own tools) are not for people; a data migration ran once
 * in the past and raises nothing new.
 */
const AGENT_FACING =
  /^(assistant|runner-gateway|public-api|browser-gateway|data-migrations)\/|^ceo\/(gateway|diagnostics|actions)/;

/** How far the brackets of a piece of code are open (strings included: their brackets come in pairs too). */
const depth = (code: string) => (code.match(/[([{]/g) ?? []).length - (code.match(/[)\]}]/g) ?? []).length;
/**
 * A value that starts on `line` and goes on over the next lines (an array, a ternary, a concatenation): read up to
 * the line where its brackets are closed and it ends (a comma, a semicolon or the closing bracket of its object).
 */
const valueFrom = (lines: string[], i: number, first: string): string => {
  let value = first;
  for (let j = i + 1; j < lines.length && j < i + 80; j++) {
    const d = depth(value);
    if (d <= 0 && /[,;]\s*$/.test(value)) break;
    if (d < 0) break;
    value += `\n${lines[j]}`;
  }
  return value;
};
/** The body of the function `name` declared in this file (a `function` or an arrow function), or ''. */
const helperBody = (lines: string[], name: string): string => {
  const start = lines.findIndex((l) =>
    new RegExp(`^(export )?(async )?(function ${name}\\b|const ${name}\\b.*=)`).test(l),
  );
  if (start < 0) return '';
  let body = lines[start] ?? '';
  for (let j = start + 1; j < lines.length && j < start + 120; j++) {
    if (/^[}\])]/.test(lines[j] ?? '') || (/[;}]\s*$/.test(body) && depth(body) <= 0)) break;
    body += `\n${lines[j]}`;
  }
  return body;
};
/** The text without the commands it shows in escaped backticks and without its interpolations. */
const clean = (v: string) => {
  let s = v.replace(/\\`[^`\\]*\\`/g, '…');
  for (let k = 0; k < 4; k++) s = s.replace(/\$\{[^{}]*\}/g, '…');
  return s;
};

/** Where the message is: the code comes first in badRequest/conflict/gone/unprocessable, second in notFound. */
const MESSAGE_ARG: Record<string, number> = {
  badRequest: 1,
  conflict: 1,
  gone: 1,
  unprocessable: 1,
  forbidden: 0,
  unauthorized: 0,
  notFound: 0,
  HttpError: 2,
};
/**
 * Not in OLD_WORDS: the CEO named as a person, Agents as a page and a hard-coded CEO name (the role CEO stays). The
 * settings page is still labelled "Ada" in the web, so "Settings > Ada" names that label, not the CEO.
 */
const CEO_AND_TEAM =
  /\b(the|your|The|Your) CEO\b|\bCEO agent\b|\b(under|on|in|the) Agents\b|(?<!Settings > )\bAda\b/;
const hasOldWord = (t: string) => OLD_WORDS.test(t) || CEO_AND_TEAM.test(t);
/** Names a person types or reads as they are: a program, a user or folder name, a flag and a file name. */
const NAMES = /[\w.]*-runner[\w.-]*|\brunner-[\w-]+|--[\w-]+|\b[\w-]+\.(tgz|sh|ps1|json|md)\b/g;

/** The arguments of the call whose `(` is at `open`, split at the top-level commas (strings and templates skipped). */
function callArgs(src: string, open: number): { args: string[]; end: number } {
  const args: string[] = [];
  let level = 0;
  let start = open + 1;
  // the stack of open templates: each entry is the `${` depth inside it
  const templates: number[] = [];
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    const inTemplate = templates.length > 0 && templates[templates.length - 1] === 0;
    if (inTemplate) {
      if (c === '\\') i++;
      else if (c === '`') templates.pop();
      else if (c === '$' && src[i + 1] === '{') {
        templates[templates.length - 1] = 1;
        i++;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
      continue;
    }
    if (c === '`') {
      templates.push(0);
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    const top = templates.length - 1;
    if (c === '{' && top >= 0) templates[top] = (templates[top] ?? 0) + 1;
    if (c === '}' && top >= 0 && (templates[top] ?? 0) > 0) {
      templates[top] = (templates[top] ?? 0) - 1;
      // the `}` that closes `${` goes back into the template; an inner one closes its own bracket below
      if (templates[top] === 0) continue;
    }
    if (c === '(' || c === '[' || c === '{') level++;
    else if (c === ')' || c === ']' || c === '}') {
      level--;
      if (level === 0) {
        args.push(src.slice(start, i).trim());
        return { args, end: i };
      }
    } else if (c === ',' && level === 1) {
      args.push(src.slice(start, i).trim());
      start = i + 1;
    }
  }
  return { args, end: src.length };
}

/** The words of an argument: its quoted parts, without interpolations, commands, names, flags and file names. */
function wordsOf(arg: string): string {
  const quoted = clean(arg).match(/`[^`]*`|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g) ?? [];
  return quoted
    .map((q) =>
      q
        .slice(1, -1)
        .replace(/`[^`]*`/g, '…')
        .replace(NAMES, '…'),
    )
    .join(' ')
    .trim();
}

/**
 * The message text of every error helper call in `src` (`badRequest`, `conflict`, `forbidden`, `new HttpError`, …),
 * read at the message's position. An UPPER_CASE constant or a `name(...)` call is looked up with `resolve`.
 */
function errorMessages(
  src: string,
  resolve: (name: string) => string | undefined,
): Array<{ line: number; text: string }> {
  const out: Array<{ line: number; text: string }> = [];
  for (const m of src.matchAll(
    /(?<![.\w])(new\s+HttpError|badRequest|conflict|gone|unprocessable|forbidden|unauthorized|notFound)\(/g,
  )) {
    const helper = (m[1] ?? '').replace(/^new\s+/, '');
    const open = (m.index ?? 0) + m[0].length - 1;
    const arg = callArgs(src, open).args[MESSAGE_ARG[helper] ?? 0] ?? '';
    let text = wordsOf(arg);
    const name = /^([A-Za-z_]\w*)\s*(\(|$)/.exec(arg);
    if (!text && name?.[1]) text = wordsOf(resolve(name[1]) ?? '');
    if (text) out.push({ line: src.slice(0, m.index).split('\n').length, text });
  }
  return out;
}

/** The value of `const NAME =` or the body of the helper `name` in this file, else an exported constant elsewhere. */
const exported = new Map<string, string>();
function resolverFor(src: string) {
  const lines = src.split('\n');
  return (name: string): string | undefined => {
    const i = lines.findIndex((l) => new RegExp(`^(export )?const ${name}\\b[^=]*=`).test(l));
    if (i >= 0) return valueFrom(lines, i, (lines[i] ?? '').replace(/^[^=]*=/, ''));
    const body = helperBody(lines, name);
    if (body) return body;
    if (!/^[A-Z][A-Z0-9_]+$/.test(name)) return undefined;
    if (exported.size === 0)
      for (const dir of [SRC, join(ROOT, 'packages/shared/src')])
        for (const f of readdirSync(dir, { recursive: true }) as string[]) {
          if (!f.endsWith('.ts')) continue;
          const ls = readFileSync(join(dir, f), 'utf8').split('\n');
          ls.forEach((l, k) => {
            const c = /^export const ([A-Z][A-Z0-9_]+)\b[^=]*=(.*)$/.exec(l);
            if (c?.[1]) exported.set(c[1], valueFrom(ls, k, c[2] ?? ''));
          });
        }
    return exported.get(name);
  };
}

describe('desk notices use the plain words', () => {
  it('the Claude login and usage notices of a computer', () => {
    const auth = claudeAuthText('laptop');
    expect(auth.body).toContain('Your team cannot work on laptop until Claude Code is signed in again');
    expect(auth.body).toContain("save the token in the Guildwise app's settings");
    expect(words(auth)).not.toMatch(OLD_WORDS);
    expect(words(claudeUsageText('laptop', '14:00 UTC'))).not.toMatch(OLD_WORDS);
  });

  it('the low disk notice keeps its title and names the Guildwise app in the body', () => {
    const n = lowDiskText('laptop', {
      freeBytes: 5e9,
      path: '/home/me/.aom-runner',
      warnBytes: 10e9,
      stopBytes: 3e9,
      resumeBytes: 6e9,
      warnClearBytes: 12e9,
      breakdown: null,
    } as never);
    // the end-to-end test looks for this title word for word
    expect(n.title).toMatch(/^Low disk space on laptop: /);
    expect(n.body).toContain("on the drive that holds the Guildwise app's data");
    expect(n.body).toContain('the Guildwise app deletes nothing itself');
    // the folder path is shown as it is
    expect(words({ title: n.title, body: n.body.replace('/home/me/.aom-runner', '') })).not.toMatch(
      OLD_WORDS,
    );
  });

  it('the approvals page notice keeps the command and no old word around it', () => {
    const n = windowErrorText('laptop', 'port 4100 is in use', cli);
    expect(n.body).toContain(`\`${cli.cli} approvals port <new port>\``);
    expect(words(n)).not.toMatch(OLD_WORDS);
  });

  it.each(['old_runner', 'needs_owner', 'failed', 'expired', 'none', 'awaiting_login'] as const)(
    'the Claude account notice (%s)',
    (problem) => {
      const n = claudeAccountLoginText('laptop', 'work', problem, {
        local: cli,
        fallback: false,
        projects: ['TOY'],
      });
      expect(words(n)).not.toMatch(OLD_WORDS);
    },
  );

  it('an old Guildwise app is named as such, with the version to update to', () => {
    const n = claudeAccountLoginText('laptop', 'work', 'old_runner', { fallback: false, projects: ['TOY'] });
    expect(n.title).toBe('Update the Guildwise app on laptop to use Claude account work');
    expect(n.body).toContain(
      'the Guildwise app on laptop is too old to use accounts: update it to 0.1.33 or later',
    );
    expect(
      claudeAccountLoginText('laptop', 'work', 'failed', { fallback: false, projects: ['TOY'] }).body,
    ).toMatch(/^The Guildwise app could not create the account\./);
    expect(words(claudeAccountUsageText('laptop', 'work', '14:00 UTC', projects))).not.toMatch(OLD_WORDS);
  });

  const problems: ProviderAccountProblem[] = ['expired', 'none', 'missing', 'no_key', 'old_runner'];
  it.each(
    problems.flatMap((p) => [
      ['codex', 'work', p],
      ['openai', ORG_ACCOUNT, p],
      ['anthropic', MAIN_ACCOUNT, p],
    ]),
  )('the %s %s account notice (%s)', (scope, account, problem) => {
    const n = providerAccountLoginText('laptop', scope, account, problem as ProviderAccountProblem, projects);
    expect(words(n)).not.toMatch(OLD_WORDS);
  });

  it('the provider notices name the Guildwise app and the computer', () => {
    expect(providerAccountLoginText('laptop', 'codex', 'work', 'old_runner', projects).body).toContain(
      'the Guildwise app on laptop is too old to have accounts for it: update it to 0.1.58 or later',
    );
    expect(providerAccountLoginText('laptop', 'codex', 'work', 'missing', projects).body).toContain(
      'that creates its folder on the computer',
    );
    expect(words(providerAccountUsageText('laptop', 'codex', 'work', '14:00 UTC', projects))).not.toMatch(
      OLD_WORDS,
    );
  });
});

describe('error messages the web shows use the plain words', () => {
  /** Shown by the Guildwise app on the /api/runner routes, not by the web: each stays, with the reason. */
  const KEPT: Array<[file: string, text: string, why: string]> = [
    ['routes/card-attachments.ts', 'this workstation was unpaired', 'runnerOf(): the runner token check'],
  ];
  /** The /api/runner routes of the installer file start here; the browser download above stays in scope. */
  const RUNNER_ROUTES_FROM = /\/\/ The legacy update paths/;

  it('the error scan reads the message argument, not the code, and leaves commands alone', () => {
    const src = [
      "throw conflict('workstation_offline', 'this workstation is offline');",
      "throw forbidden('only the owner of that workstation can answer');",
      "throw notFound('agent not found', 'workstation_not_found');",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text being scanned
      "throw badRequest('x', `run \\`guildwise-runner approve\\` on ${ws.name}`);",
      "throw conflict('builtin_agent', 'pause the CEO on the CEO page');",
      "throw conflict('ada_off', 'Ada is not switched on');",
      "throw conflict('runner_too_old', POST_AS);",
      "throw new HttpError(409, 'runner_x', `the runner ${v ? 'is' : 'was'} old`, { runner: 1 });",
      "throw badRequest('x', 'set acknowledgeUnsandboxed or copy aom-runner-1.2.tgz to --runner-home');",
    ].join('\n');
    const found = errorMessages(src, (n) => (n === 'POST_AS' ? "'update the runner'" : undefined))
      .filter((m) => hasOldWord(m.text))
      .map((m) => m.line);
    expect(found).toEqual([1, 2, 5, 6, 7, 8]);
  });

  it('no error message the server returns to a person names a workstation, the runner, a sandbox or the CEO', () => {
    const all = (readdirSync(SRC, { recursive: true }) as string[]).filter(
      (f) => f.endsWith('.ts') && !AGENT_FACING.test(f) && f !== 'errors.ts',
    );
    const found: string[] = [];
    for (const f of all) {
      let src = readFileSync(join(SRC, f), 'utf8');
      if (f === 'routes/installer.ts') {
        const cut = src.search(RUNNER_ROUTES_FROM);
        if (cut > 0) src = src.slice(0, cut);
      }
      for (const m of errorMessages(src, resolverFor(src))) {
        if (!hasOldWord(m.text)) continue;
        if (KEPT.some(([file, text]) => file === f && m.text.includes(text))) continue;
        found.push(`${f}:${m.line}: ${m.text.slice(0, 160)}`);
      }
    }
    expect(found).toEqual([]);
  });

  it('the scan refusals, returned first and thrown later as conflict(why.code, why.message), name the Guildwise app', () => {
    const w = { name: 'laptop', connected: true, capabilities: [], has_devops: true, clones: 1 };
    const old = scanBlockedReason(w as never);
    expect(old).toEqual({
      code: 'scan_not_supported',
      message: 'Guildwise on laptop is too old for scans: update the Guildwise app on that computer',
    });
    const reasons = [
      old,
      scanBlockedReason({ ...w, capabilities: [SETUP_SCAN_CAPABILITY] } as never, 'deploy'),
      scanBlockedReason({ ...w, connected: false } as never),
      scanBlockedReason({ ...w, capabilities: [SETUP_SCAN_CAPABILITY], has_devops: false } as never),
      scanBlockedReason({ ...w, capabilities: [SETUP_SCAN_CAPABILITY], clones: 0 } as never),
    ];
    expect(reasons.every((r) => r !== null)).toBe(true);
    expect(reasons.map((r) => r?.message).filter((m) => m && hasOldWord(m))).toEqual([]);
  });

  it('the deploy refusals deployWorkstation returns as ws.error (thrown with a 409) name the computer', () => {
    const src = readFileSync(join(SRC, 'delivery/runs.ts'), 'utf8');
    const start = src.indexOf('export async function deployWorkstation(');
    const body = src.slice(start, src.indexOf('\n}\n', start));
    const errors = [...body.matchAll(/error: ([`'][^`']*[`'])/g)].map((m) => clean(m[1] ?? ''));
    expect(errors).toContain("'the computer that holds the local vault is gone'");
    expect(errors).toContain("'no computer of the project can deploy'");
    expect(body).toContain('error: NOT_SERVING');
    const notServing = resolverFor(src)('NOT_SERVING') ?? '';
    expect(notServing).toContain('on the Computers page');
    expect([...errors, notServing].filter(hasOldWord)).toEqual([]);
  });

  /**
   * Every literal of a source file but its comments, the SQL, the module names and the error codes (one word, no
   * space): for texts that reach the web through a variable, which the error scan cannot follow.
   */
  const sentenceLiterals = (file: string) => {
    const code = readFileSync(join(SRC, file), 'utf8')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\/?\*)/.test(l))
      .join('\n');
    return [...code.matchAll(/`(?:[^`\\]|\\.)*`|'[^'\n]*'/g)]
      .map((m) => clean(m[0]))
      .filter((t) => / /.test(t) && !/^.\s*(SELECT|WHERE|AND|ORDER|INSERT|UPDATE|WITH)\b/.test(t));
  };

  it('the signing refusals (thrown with a 409 by a deploy and by a server move) name signed releases of the Guildwise app', () => {
    const texts = sentenceLiterals('delivery/signing-gate.ts');
    expect(texts.some((t) => t.includes('takes only a signed release of the Guildwise app'))).toBe(true);
    expect(texts.some((t) => t.includes('set the same signing key for the Guildwise app on'))).toBe(true);
    expect(texts.filter(hasOldWord)).toEqual([]);
  });

  it('the commit read reasons of the CI gate (thrown as commit_unresolved with a 409) name the Guildwise app', () => {
    const texts = sentenceLiterals('delivery/ci-gate.ts');
    expect(texts).toContain("'the Guildwise app must be updated to read the submodules of this version'");
    expect(texts.filter(hasOldWord)).toEqual([]);
  });

  it('the release proposal refusals (thrown as conflict(code, text)) name the computer and the Guildwise app', () => {
    const texts = sentenceLiterals('release/manual.ts');
    expect(texts).toContain(
      "'The computer that has this repository needs a newer Guildwise app. Update the Guildwise app on it and try again.'",
    );
    expect(texts).toContain(
      "'No computer has this repository yet. Wait for the clone to finish, then try again.'",
    );
    expect(texts.filter(hasOldWord)).toEqual([]);
  });

  it('an order the CEO created is refused (409 not_eligible) with the configured CEO name', async () => {
    const db = (name: string | null) => ({
      query: async (sql: string) => ({
        rows: /FROM events/.test(sql)
          ? [{ '?column?': 1 }]
          : /ceo_settings/.test(sql) && name
            ? [{ name }]
            : [],
      }),
    });
    const entry = {
      id: 'e1',
      org_id: 'o1',
      scope: 'standing_order',
      created_by_kind: 'user',
      created_by_id: 'u1',
    };
    const named = await orderEligibility(db('Grace') as never, entry, 'u1');
    expect(named).toMatchObject({ eligible: false });
    expect(named.reason).toBe('Grace created this order: approve it on the desk first, then mark it');
    const unnamed = await orderEligibility(db(null) as never, entry, 'u1');
    expect(unnamed.reason).toMatch(/^Ada created this order/);
    expect(hasOldWord(named.reason ?? '')).toBe(false);
  });

  /** Every source file of the web-facing modules (the CEO gateway answers agents, so it is not listed). */
  const files = ['commands', 'routes', 'delivery', 'platform-team', 'cloud'].flatMap((d) =>
    (readdirSync(join(SRC, d), { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts'))
      .map((f) => join(d, f)),
  );

  it('a missing computer is "computer not found"; the error code stays workstation_not_found', () => {
    const old = files.filter((f) =>
      /notFound\('workstation not found/.test(readFileSync(join(SRC, f), 'utf8')),
    );
    expect(old).toEqual([]);
    expect(readFileSync(join(SRC, 'commands/workstation-retire.ts'), 'utf8')).toContain(
      "notFound('computer not found in this organization', 'workstation_not_found')",
    );
  });
});

describe('every desk and push notice the server raises uses the plain words', () => {
  /** A file that raises a notice for a person. */
  const RAISES = /\b(DeskItemCreated|raiseOrCoalesce|notifyUsers|notifyOwner)\b/;

  /**
   * The literal text of each `title` / `body` / `doing` of a notice (a property or the variable it is made from), and of
   * the local `...Text`, `...Title` and `...Body` helpers they call, without interpolations and the commands they show.
   */
  const literals = (src: string): string[] => {
    const lines = src.split('\n');
    const out: string[] = [];
    const helpers = new Set<string>();
    lines.forEach((line, i) => {
      const m = /^\s*(?:(?:const|let)\s+)?(title|body|doing)\s*(?::\s*\w+(?:\[\])?\s*)?[:=]\s*(.*)$/.exec(
        line,
      );
      if (!m) return;
      const value = valueFrom(lines, i, m[2] ?? '');
      for (const h of value.matchAll(/\b([a-z]\w*(?:Text|Title|Body))\(/g)) if (h[1]) helpers.add(h[1]);
      if (/[`'"]/.test(value)) out.push(value);
    });
    for (const h of helpers) {
      const body = helperBody(lines, h);
      if (body) out.push(body);
    }
    return out;
  };

  it('no title or body literal names a workstation, the runner, the installer, a sandbox or "your CEO"', () => {
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter(
      (f) => f.endsWith('.ts') && !AGENT_FACING.test(f),
    );
    const found: string[] = [];
    for (const f of files) {
      const src = readFileSync(join(SRC, f), 'utf8');
      if (!RAISES.test(src)) continue;
      for (const v of literals(src)) {
        const text = clean(v);
        // only the quoted parts: identifiers such as ws.runner_version or workstationName are code, not words
        const quoted = (text.match(/`[^`]*`|'[^'\n]*'|"[^"\n]*"/g) ?? []).join(' ');
        if (OLD_WORDS.test(quoted)) found.push(`${f}: ${v.trim().slice(0, 120)}`);
      }
    }
    expect(found).toEqual([]);
  });

  it('the scan catches an old word and leaves commands and interpolations alone', () => {
    const src = [
      "  title: 'Approvals page could not start on a workstation',",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text being scanned
      '  body: `Run \\`guildwise-runner approvals port\\` on ${workstation} (${ws.runner_version}).`,',
    ].join('\n');
    const [title, body] = literals(src).map(clean);
    expect(title).toMatch(OLD_WORDS);
    expect(body).not.toMatch(OLD_WORDS);
  });

  it('the scan reads every line of a body array and the helpers a notice is made with', () => {
    const src = [
      'const offerText = (name: string) =>',
      '  `${name} wants to put a pack on your workstation.`;',
      'function doingText(x: string): string {',
      "  return x ? 'The runner could not start it.' : 'Nothing to do.';",
      '}',
      '      body: [',
      "        'First line is fine.',",
      "        'The second line names the runner.',",
      "      ].join('\\n'),",
      '      title: offerText(pack.name),',
      '  const doing = doingText(q);',
    ].join('\n');
    const found = literals(src)
      .map(clean)
      .filter((v) => OLD_WORDS.test(v));
    expect(found.some((v) => v.includes('The second line names the runner.'))).toBe(true);
    expect(found.some((v) => v.includes('on your workstation'))).toBe(true);
    expect(found.some((v) => v.includes('The runner could not start it.'))).toBe(true);
  });
});

describe('the reason texts a notice or an e-mail is made with use the plain words', () => {
  /**
   * Files whose texts end up in a desk notice, a push text, an e-mail or the daily report, although they are made away
   * from the notice: a reason (why the CEO cannot run, why a test environment was skipped), a fallback error, a label.
   */
  const REASON_FILES = [
    'apps/server/src/ceo/state.ts',
    'apps/server/src/ceo/gate.ts',
    'apps/server/src/ceo/shift.ts',
    'apps/server/src/ceo/pass.ts',
    'apps/server/src/ceo/detectors.ts',
    'apps/server/src/ceo/operator-devops.ts',
    'apps/server/src/ceo/actions11.ts',
    'apps/server/src/ceo/delegation.ts',
    'apps/server/src/ceo/design-hold.ts',
    'apps/server/src/ceo/signals.ts',
    'apps/server/src/dispatcher/reaper.ts',
    'apps/server/src/dispatcher/regression-loop.ts',
    'apps/server/src/commands/testing.ts',
    'apps/server/src/commands/test-environments.ts',
    'apps/server/src/commands/commit-as.ts',
    'apps/server/src/commands/runs.ts',
    'apps/server/src/commands/merge-check-queue.ts',
    'apps/server/src/commands/post-merge-suites.ts',
    'apps/server/src/commands/housekeeping.ts',
    'apps/server/src/commands/workstation-setup.ts',
    'apps/server/src/commands/post-as.ts',
    'apps/server/src/commands/schedule-actions.ts',
    'apps/server/src/commands/devops-park.ts',
    'apps/server/src/release/ship.ts',
    'apps/server/src/release/publish.ts',
    'apps/server/src/release/ship-stuck.ts',
    'apps/server/src/delivery/submodule-pin.ts',
    'apps/server/src/cloud/tick.ts',
    'apps/server/src/cloud/bootstrap.ts',
    'apps/server/src/platform-team/detectors.ts',
    'apps/server/src/platform-team/intake.ts',
    'apps/server/src/queries/workability.ts',
    'apps/server/src/consultations/chain.ts',
    'apps/server/src/sessions/offer.ts',
    'packages/shared/src/runs/types.ts',
    'packages/shared/src/repo/sign-off.ts',
    'packages/shared/src/repo/commit-identity.ts',
    'packages/shared/src/reporter/index.ts',
    'packages/shared/src/ceo/devops-follow.ts',
    'packages/shared/src/security/local-steps.ts',
    'packages/shared/src/forms/offline.ts',
    'packages/shared/src/protocol/disk.ts',
    'packages/shared/src/desk/choices.ts',
  ];
  /** Code, not words: comments, log lines for developers and the error answers of the API (a card of their own). */
  const NOT_WORDS =
    /^\s*(\/\/|\/?\*)|\b(log|logger)\.(trace|debug|info|warn|error)\(|\b(conflict|badRequest|notFound|forbidden|unauthorized|HttpError)\(/;
  const SQL = /\b(SELECT|UPDATE|INSERT INTO|DELETE FROM|WHERE|JOIN)\b|\|\|/;
  /** A log line or an API error answer over several lines, read as one. */
  const CALLS =
    /\b(?:(?:log|logger)\.(?:trace|debug|info|warn|error)|conflict|badRequest|notFound|forbidden|unauthorized|HttpError)\([^;]*?\)\s*[;,)]/gs;
  /**
   * Literals that are code, not words: the runner's own refusal text the server matches (devops-park GRANT_TEXT), the
   * process pattern pgrep looks for, and a note written to an agent about its own command.
   */
  const CODE = [
    "'DevOps is not granted to this agent on this workstation'",
    "'aom-runner.* up'",
    'is a unit suite: the runner runs it and reports the result itself',
  ];
  /** The quoted prose of each line: no SQL, no identifier or path, no interpolation and no command in backticks. */
  const prose = (src: string): string[] => {
    const out: string[] = [];
    for (const line of src.replace(CALLS, '').split('\n')) {
      if (CODE.some((c) => line.includes(c))) continue;
      if (NOT_WORDS.test(line)) continue;
      for (const m of line.matchAll(/`(?:[^`\\]|\\.)*`|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g)) {
        let s = m[0].replace(/\\`[^`\\]*\\`/g, '…');
        for (let k = 0; k < 4; k++) s = s.replace(/\$?\{[^{}]*\}/g, '…');
        if (!/\s/.test(s.slice(1, -1).trim()) || SQL.test(s)) continue;
        out.push(s);
      }
    }
    return out;
  };

  it('no reason, fallback or label text in those files names a workstation, the runner, a sandbox or the CEO agent', () => {
    const found: string[] = [];
    for (const f of REASON_FILES)
      for (const s of prose(readFileSync(join(ROOT, f), 'utf8')))
        if (OLD_WORDS.test(s)) found.push(`${f}: ${s.slice(0, 140)}`);
    expect(found).toEqual([]);
  });

  it('the reason scan catches an old word in a reason and leaves SQL, logs, comments and commands alone', () => {
    const src = [
      "  if (!ws) return { ok: false, reason: 'the CEO has no workstation' };",
      "  const r = await one(db, 'SELECT name FROM workstations WHERE id=$1', [id]);",
      "  ctx.log.warn({ id }, 'the runner did not accept the shift');",
      '  // the runner says so',
      "  if (!x) throw conflict('no_workstation', 'this workstation is gone');",
      '  const hint = `Run \\`guildwise-runner doctor\\` on this computer.`;',
    ].join('\n');
    expect(prose(src).filter((s) => OLD_WORDS.test(s))).toEqual(["'the CEO has no workstation'"]);
  });
});

describe('the notices made by helpers use the plain words', () => {
  it('a DevOps request blocked by a switch names the computer and the Guildwise app', () => {
    const ask = { command: 'docker run --rm alpine true', alwaysOffered: true };
    const texts = [
      blockedText('allowDocker', 'laptop', 'Anvil', null, { ...ask, onceOffered: false }),
      blockedText('allowInstall', 'laptop', 'Anvil', 'apt-get install jq', ask),
      blockedText('allowInstall', 'laptop', 'Anvil', 'apt-get install jq', { ...ask, alwaysOffered: false }),
      blockedText('allowedPaths', 'laptop', 'Anvil', null, { ...ask, grantFolder: '/srv/data' }),
      blockedText('allowInstall', 'laptop', 'Anvil', 'apt-get install jq'),
      blockedText('allowDocker', 'laptop', 'Anvil', null),
    ];
    for (const t of texts)
      expect(words({ title: t.title, body: t.body.replace(ask.command, '') })).not.toMatch(OLD_WORDS);
    expect(texts[0]?.body).toContain("through the Guildwise app's gatekeeper");
    expect(texts[1]?.body).toContain('is off for this computer, so the Guildwise app stopped it.');
    expect(texts[4]?.body).toContain('Turn it on: Computers page, laptop, DevOps engineer');
  });

  it('the overloaded handoff check notice names the computer', () => {
    const c = { name: 'unit', status: 'timeout', summary: '', kind: 'check' } as never;
    expect(overloadedAlertTitle('devbox')).toBe('Computer "devbox" was overloaded during handoff checks');
    const body = overloadedAlertBody(c, 'TOY-1');
    expect(body).toContain('an environment problem on the computer');
    expect(body).not.toMatch(OLD_WORDS);
  });

  it('the pack offer names your computer', () => {
    const pack = {
      name: 'acme',
      source: 'git',
      url: 'https://example.com/acme.git',
      credential_kind: 'ssh',
    } as never;
    for (const b of [
      assignmentBody(pack, 'Olga'),
      assignmentBody(pack, undefined, 'The playbook needs it.'),
    ]) {
      expect(b.replace('https://example.com/acme.git', '')).not.toMatch(OLD_WORDS);
      expect(b).toContain('this computer');
    }
  });
});

/** Server files whose status, run history and Desk texts people read. */
const STATUS_FILES = [
  'commands/agent-test-runs.ts',
  'commands/integrations.ts',
  'commands/storage-connections.ts',
  'commands/pack-hire.ts',
  'commands/pack-holders.ts',
  'commands/pack-authoring.ts',
  'commands/provider-keys.ts',
  'commands/org-provider-keys.ts',
  'commands/pr-replays.ts',
  'commands/pr-size-check.ts',
  'commands/pr-size-status.ts',
  'commands/pr-review-runs.ts',
  'commands/schedule-triggers.ts',
  'commands/forges.ts',
  'commands/release-pr.ts',
  'commands/suite-jobs.ts',
  'commands/devops-retire.ts',
  'commands/devops-refusal.ts',
  'commands/devops-follow.ts',
  'commands/devops-cancel.ts',
  'commands/phase-followups.ts',
  'commands/repo-create.ts',
  'commands/update-check.ts',
  'commands/stack.ts',
  'commands/org-folders.ts',
  'commands/agent-mentions.ts',
  'commands/drafts.ts',
  'commands/outbox.ts',
  'commands/finalize.ts',
  'commands/sharing.ts',
  'commands/workstations.ts',
  'commands/dependency-decisions.ts',
  'commands/passkeys.ts',
  'storage-relay/hub.ts',
  'storage-relay/direct.ts',
  'delivery/ci-runs.ts',
  'delivery/ci-checks.ts',
  'delivery/recipes.ts',
  'delivery/commit-probe.ts',
  'delivery/runs.ts',
  'delivery/setup.ts',
  'release/signing.ts',
  'queries/misc.ts',
  'queries/provider-accounts.ts',
  'queries/ceo.ts',
  'provider-keys/caps.ts',
  'provider-keys/live-usage.ts',
  'chat/ceo-turns.ts',
  'chat/relay.ts',
  'dispatcher/shift-wait.ts',
  'dispatcher/devops.ts',
  'dispatcher/bottleneck.ts',
  'projections/journey-waits.ts',
  'projections/platform-audit.ts',
  'governance/offboarding.ts',
].map((f) => `apps/server/src/${f}`);

const REPO = join(import.meta.dirname, '../../..');

describe('server texts people read (status, run history, desk)', () => {
  it('every file is in the scope of the plain-words check', () => {
    expect(STATUS_FILES.filter((rel) => !scopeEntryFor(rel, SCOPE))).toEqual([]);
  });

  it.each(STATUS_FILES)('%s has no old word outside the allow-list', (rel) => {
    const { findings } = scanFile(ts, rel, readFileSync(join(REPO, rel), 'utf8'), SCOPE, ALLOW);
    expect(findings.map((f) => `${f.line}: ${f.hit.old} in "${f.text.trim()}"`)).toEqual([]);
  });

  it('an old word put back into a status text is found', () => {
    const rel = 'apps/server/src/commands/repo-create.ts';
    const code = readFileSync(join(REPO, rel), 'utf8');
    expect(code).toContain('start the Guildwise app on their computer');
    const back = code.replace('start the Guildwise app on their computer', 'start their runner');
    expect(scanFile(ts, rel, back, SCOPE, ALLOW).findings.map((f) => f.hit.old)).toContain('runner');
  });
});
