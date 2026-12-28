import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { renderBash, renderPowerShell } from '../src/installer/render.ts';

// Every line a person reads while setup runs uses the plain words: computer, the Guildwise app, private space, setup.
// Commands, flags, file names, paths and the names guildwise-runner / aom-runner stay as they are.

const base = {
  serverUrl: 'https://hq.example.com',
  pairingCode: 'ABCD-EFGH',
  sessionToken: 'tok_0123456789abcdefghij',
  workstationName: 'Desk',
  release: { version: '1.2.3', sha256: 'f'.repeat(64) },
  generatedAt: new Date('2026-10-07T08:00:00Z'),
  expiresAt: new Date('2026-10-07T08:30:00Z'),
};
const win = {
  ...base,
  scriptUrl: 'https://hq.example.com/install/t/install.ps1',
  linuxScriptUrl: 'https://hq.example.com/install/t/install-linux-wsl.sh',
};

const OLD_WORDS =
  /\b(workstations?|runners?|installers?|sandbox(es|ed)?|dedicated user|distros?|ceo agent)\b/i;

/** Texts that keep an old word on purpose, each with its reason. */
const ALLOWED: Array<[text: string, why: string]> = [
  ['No installer open?', 'a label on the approvals page of the Guildwise app, quoted as it is shown there'],
  ['Homebrew is the standard installer', "Homebrew's own installer, not ours"],
  ['The Homebrew installer did not finish', "Homebrew's own installer, not ours"],
  ['Command Line Tools installer', "Apple's own installer window"],
  ['their installer window has opened', "Apple's own installer window"],
  ['Enable integration with my default WSL distro', 'a Docker Desktop setting, quoted by its label'],
];

/** The person-facing output calls of the bash scripts; `report` only from its detail on (the step is a key). */
const BASH_CALL =
  /^\s*(?:.*?(?:;|\|\||&&|then|else|\{)\s*)?(say|note|good|warn|step|step_ok|step_warn|die|ask_yn|ask_typed_yes|ask_text|ask_secret)\s+"/;
const PS_CALL =
  /\b(Write-Host|Write-Info|Write-Good|Write-Warn|Start-Step|Complete-Step|Stop-Install|Stop-Office|Request-Restart|Read-Host|Format-WslFailure|Show-NeedsYou)\b/;

/** What remains of a text once commands, flags, variables, paths, URLs and shown names are taken out. */
function words(text: string): string {
  return text
    .replace(/`[^`]*`/g, ' ')
    .replace(/\$\([^)]*\)/g, ' ')
    .replace(/\$\{[^}]*\}/g, ' ')
    .replace(/\$[A-Za-z_:][A-Za-z0-9_:.]*/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(^|\s)--?[a-z][\w-]*/g, ' ')
    .replace(/\S*[/\\]\S*/g, ' ')
    .replace(/<installer>/g, ' ')
    .replace(/\b(guildwise-runner|aom-runner|old-runner\.tgz|install[\w-]*\.(sh|ps1))\S*/g, ' ')
    .replace(/\b(Later|later|Run|run|use|Use|To do: run):?\s+guildwise-\S+.*$/g, ' ');
}

function quoted(line: string, quote: '"' | "'"): string[] {
  const out: string[] = [];
  const re = quote === '"' ? /"((?:[^"\\]|\\.)*)"/g : /'((?:[^']|'')*)'/g;
  for (const m of line.matchAll(re)) out.push(m[1] ?? '');
  return out;
}

function offenders(lines: string[], pick: (line: string) => string[]): string[] {
  const bad: string[] = [];
  for (const line of lines) {
    if (/^\s*#/.test(line)) continue;
    for (const text of pick(line)) {
      if (ALLOWED.some(([a]) => text.includes(a))) continue;
      if (OLD_WORDS.test(words(text))) bad.push(text);
      if (/\bStandard\b/.test(text) && /\bStrict\b/.test(text)) bad.push(text);
    }
  }
  return bad;
}

const bashTexts = (line: string): string[] => {
  if (BASH_CALL.test(line)) return quoted(line, '"');
  const r = /\breport\s+"[^"]*"\s+\w+\s+(.*)$/.exec(line);
  return r ? quoted(r[1] ?? '', '"') : [];
};
const psTexts = (line: string): string[] =>
  PS_CALL.test(line) && !/^\s*function\s/.test(line) ? [...quoted(line, '"'), ...quoted(line, "'")] : [];

describe('setup output uses the plain words', () => {
  it.each(['linux', 'macos'] as const)('the %s script', (os) => {
    const sh = renderBash(os, base);
    expect(offenders(sh.split('\n'), bashTexts)).toEqual([]);
  });

  it('the Windows script', () => {
    const ps = renderPowerShell(win);
    expect(offenders(ps.split(/\r?\n/), psTexts)).toEqual([]);
  });

  it('the banner people read before they run it', () => {
    const sh = renderBash('linux', base);
    expect(sh.split('\n')[1]).toBe(
      '# Guildwise HQ setup for Linux: makes this computer ready for your team and installs the Guildwise app.',
    );
    expect(renderPowerShell(win).split(/\r?\n/)[0]).toContain('Guildwise HQ setup for Windows');
  });

  it('the help says setup, and the flags stay as they are', () => {
    const sh = renderBash('linux', base);
    expect(sh).toContain("printf '%s setup. Usage: install.sh [options]");
    expect(sh).toContain('--runner-user dedicated|current');
    expect(sh).toContain('--new-workstation');
  });

  it('the check itself finds an old word', () => {
    expect(offenders(['  die "The runner stopped." "Run the installer again."'], bashTexts)).toHaveLength(2);
    expect(offenders(["  Write-Info 'Set up this workstation'"], psTexts)).toHaveLength(1);
    expect(offenders(['  note "Standard or Strict?"'], bashTexts)).toHaveLength(1);
    expect(offenders(['  say "Run: guildwise-runner setup --runner-user dedicated"'], bashTexts)).toEqual([]);
  });

  it('keeps the Windows script ASCII only', () => {
    expect([...renderPowerShell(win)].every((c) => c.charCodeAt(0) < 128)).toBe(true);
  });
});

describe('the desktop app still gets its step keys', () => {
  const sh = renderBash('linux', base);
  const fn = sh.slice(
    sh.indexOf('app_step_key() {'),
    sh.indexOf('\n}\n', sh.indexOf('app_step_key() {')) + 3,
  );
  const key = (title: string) =>
    spawnSync('bash', ['-c', `${fn}\napp_step_key "$1"`, 'x', title], { encoding: 'utf8' }).stdout;

  it.each([
    ['Looking for an older Guildwise app', 'user'],
    ['Private space', 'user'],
    ['Downloading the Guildwise app', 'download'],
    ['Installing the Guildwise app', 'download'],
    ['Starting the Guildwise app and checking everything', 'service'],
    ['Pairing with Guildwise HQ', 'pair'],
    ['Checking this computer', 'system'],
  ])('%s -> %s', (title, k) => {
    expect(key(title)).toBe(k);
  });

  it('every step title in the scripts that maps to a key still has one', () => {
    for (const os of ['linux', 'macos'] as const) {
      const titles = [...renderBash(os, base).matchAll(/^\s*step "([^"$]+)"/gm)].map((m) => m[1] as string);
      expect(titles).toContain('Private space');
      expect(titles).toContain('Downloading the Guildwise app');
      for (const t of titles.filter((t) => /Guildwise app|Private space/.test(t))) expect(key(t)).not.toBe(t);
    }
  });
});
