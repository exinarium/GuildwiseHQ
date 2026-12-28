import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAIN_ACCOUNT, ORG_ACCOUNT } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { claudeAccountLoginText, claudeAccountUsageText } from '../src/commands/claude-account-notices.ts';
import {
  type ProviderAccountProblem,
  providerAccountLoginText,
  providerAccountUsageText,
} from '../src/commands/provider-account-notices.ts';
import {
  claudeAuthText,
  claudeUsageText,
  lowDiskText,
  windowErrorText,
} from '../src/commands/workstation-notices.ts';

// The desk notices the server raises use the plain words: computer, the Guildwise app, Team. A command shown in
// backticks keeps its own name (for example `guildwise-runner accounts add work` or `<runner command> ...`).

const OLD_WORDS =
  /\b(workstations?|runners?|installers?|sandbox(es|ed)?|dedicated user|distros?|ceo agent|your ceo)\b/i;
/** The notice without the commands it shows: those are names a person types, not words. */
const words = (n: { title: string; body: string }) => `${n.title}\n${n.body}`.replace(/`[^`]*`/g, '`…`');
const projects = [{ key: 'TOY', fallback: false }];
const cli = { cli: 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner' };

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
  const SRC = join(import.meta.dirname, '../src');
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
  const SRC = join(import.meta.dirname, '../src');
  /**
   * Texts written for agents (packs, the gateways, the CEO's own tools) are not for people; a data migration ran once
   * in the past and raises nothing new.
   */
  const AGENT_FACING =
    /^(assistant|runner-gateway|public-api|browser-gateway|data-migrations)\/|^ceo\/(gateway|diagnostics|actions)/;
  /** A file that raises a notice for a person. */
  const RAISES = /\b(DeskItemCreated|raiseOrCoalesce|notifyUsers|notifyOwner)\b/;
  /** Kept as they are: an end-to-end test looks for this exact title. */
  const KEPT = ['waits for a workstation`'];

  /** The literal text of each `title:` / `body:` property, without interpolations and the commands it shows. */
  const literals = (src: string): string[] => {
    const lines = src.split('\n');
    const out: string[] = [];
    lines.forEach((line, i) => {
      const m = /^\s*(title|body):\s*(.*)$/.exec(line);
      if (!m) return;
      // a value that starts on the next lines (a ternary or a concatenation) is read up to its end
      let value = m[2] ?? '';
      for (let j = i + 1; j < lines.length && !/,\s*$/.test(value); j++) value += `\n${lines[j]}`;
      if (!/[`'"]/.test(value)) return;
      out.push(value);
    });
    return out;
  };
  const clean = (v: string) => {
    let s = v.replace(/\\`[^`\\]*\\`/g, '…');
    for (let k = 0; k < 4; k++) s = s.replace(/\$\{[^{}]*\}/g, '…');
    return s;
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
        if (KEPT.some((k) => v.includes(k))) continue;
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
});
