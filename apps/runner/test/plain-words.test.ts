import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUNTIME_LABEL, SHIFT_LIMIT_SOURCE_LABEL } from '@aom/shared';
import { oldWordsPattern, scanFile, scopeEntryFor } from '@aom/shared/plain-words';
import type { Command } from 'commander';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { ALLOW, SCOPE } from '../../../packages/shared/src/plain-words/core-scope.ts';
import { sandboxDoctorLines } from '../src/adapters/claude-policy.ts';
import { appsList } from '../src/apps/cli.ts';
import { CHAT_ERROR_TEXT } from '../src/chat/chat.ts';
import { START_ERROR_TEXT } from '../src/chat/start-error.ts';
import { loadConfig } from '../src/config.ts';
import { UNPAIRED_MESSAGE } from '../src/connection/client.ts';
import { RunnerHost } from '../src/host.ts';
import { SETUP_PENDING_NOTE } from '../src/policy/gate.ts';
import { MAINTENANCE_DESCRIPTION } from '../src/policy/maintenance.ts';
import {
  beyondKind,
  depsBeyond,
  SETUP_BEYOND,
  STANDARD_ACCEPT_PHRASE,
  STANDARD_DESCRIPTION,
  waitsOnToolBeyond,
} from '../src/policy/trust-profile.ts';
import { involvementQuestionLines, safetyQuestionLines } from '../src/setup/trust.ts';
import { belowFloor } from '../src/update/floor.ts';
import { acceptablePin } from '../src/update/verify.ts';
import { admin, fakeSystem } from './admin/fake-system.ts';

/** Old words a person must not read in the Guildwise app's messages. */
export const OLD_WORDS = oldWordsPattern('gi');
/** "Standard" as the profile's name (case-sensitive, so plain "standard input" is not a hit). */
export const OLD_PROFILE_NAME = /\bStandard\b/g;
/** A hard-coded CEO name: the Guildwise app never knows the configured one, so it writes "your CEO". */
export const HARD_CODED_CEO = /\bAda\b/g;

/** Names that may show an old word: commands, users, files, flags, env vars and system names. Each with its reason. */
const NAMES: RegExp[] = [
  /`[^`]*`/g, // anything in backticks is a name or a command
  /\bguildwise-runner(?:-[a-z0-9<>-]+)?\b/g, // the command, the app's own user, instance users, the WSL distribution
  /\baom-runner\b|\.aom-runner\b/g, // program name and data folder
  /--[a-z][a-z0-9-]*/g, // flags (--runner-user, --wsl-distro)
  /\b[A-Z][A-Z0-9_]{2,}\b/g, // env vars (WSL_DISTRO_NAME, AOM_RUNNER_HOME)
  /(?:~|\.{0,2})?\/[\w.@/-]+/g, // paths (/usr/bin/sandbox-exec, ~/Library/…runner.plist)
  /\b[\w.-]+\.(?:md|json|plist|log|pem|service|sh)\b/g, // file names
  /\binstaller-link\b/g, // a command name (approvals installer-link)
  /Guildwise HQ runner/g, // the Windows task name
];

/** The old words a person would read in `text`, once the names are stripped. */
export function oldWordsIn(text: string): string[] {
  let t = text;
  for (const n of NAMES) t = t.replace(n, ' ');
  return [
    ...(t.match(OLD_WORDS) ?? []),
    ...(t.match(OLD_PROFILE_NAME) ?? []),
    ...(t.match(HARD_CODED_CEO) ?? []),
  ];
}

/**
 * The sentences a person reads in a source file: quoted literals with a space and a letter, outside comments, log
 * lines, imports and object keys. Bounded to the files below, which hold texts for people only.
 */
function sentencesOf(file: string): string[] {
  const src = readFileSync(join(import.meta.dirname, '..', file), 'utf8');
  const out: string[] = [];
  for (const raw of src.split('\n')) {
    const line = raw.trim();
    if (/^(\/\/|\*|\/\*|import |export type |type )/.test(line)) continue;
    if (/\blog\.(info|warn|error|debug)\(|console\.debug\(/.test(line)) continue;
    for (const m of line.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) {
      const s = m[1] ?? m[2] ?? m[3] ?? '';
      if (/\s/.test(s) && /[a-z]{3}/i.test(s)) out.push(s);
    }
  }
  return out;
}

/** Files whose quoted sentences are all for people (setup, holds, the window, doctor, preflight, readiness). */
const PEOPLE_FILES = [
  'src/policy/trust-profile.ts',
  'src/policy/env-plan.ts',
  'src/setup/trust.ts',
  'src/setup/screen.ts',
  'src/window/static/window.js',
  'src/window/api.ts',
  'src/doctor/legacy.ts',
  'src/doctor/checks/disk.ts',
  'src/preflight/fixes.ts',
  'src/health/readiness.ts',
  'src/apps/cli.ts',
  'src/apps/commands.ts',
  'src/apps/access-check.ts',
  'src/apps/broker.ts',
  'src/apps/github-app.ts',
  'src/connection/leave.ts',
  'src/update/floor.ts',
  'src/update/verify.ts',
  'src/update/apply.ts',
  'src/connection/rotate.ts',
];

/** Literals in those files that are not for people, each with its reason. */
const ALLOWED: Array<{ text: RegExp; reason: string }> = [
  {
    text: /^I accept the Standard profile$/,
    reason: 'the older typed sentence, still accepted and never shown',
  },
];

/** Literals of the admin tool that are not sentences for a person (the files it writes, system names), with the reason. */
const ADMIN_NOT_PRINTED: Array<{ text: RegExp; reason: string }> = [
  { text: /^# /, reason: 'comment lines of the files it writes (unit, sudoers, command)' },
  {
    text: /^Description=Guildwise runner/,
    reason: 'the systemd unit name shown by systemctl, a system name',
  },
  { text: /^Guildwise runner/, reason: 'the full name of the system account, a stored system value' },
  { text: /^\$\{|^-|^\(\?/, reason: 'templates of paths and patterns' },
  {
    text: /docs\/RUNNER\.md "Uninstalling a runner"/,
    reason: 'the title of a section of a developer document, shown as it is',
  },
];

/** The help text of the program and of every command and sub-command, as `--help` prints it. */
async function cliHelpTexts(): Promise<string[]> {
  // importing the program parses process.argv once: let it print the top help quietly and not exit
  const argv = process.argv;
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const errWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  process.argv = ['node', 'aom-runner', '--help'];
  try {
    const { buildProgram } = await import('../src/cli.ts');
    const out: string[] = [];
    const walk = (c: Command) => {
      out.push(c.helpInformation());
      for (const s of c.commands) walk(s);
    };
    walk(buildProgram());
    return out;
  } finally {
    process.argv = argv;
    exit.mockRestore();
    write.mockRestore();
    errWrite.mockRestore();
  }
}

describe('plain words: the helper', () => {
  it('finds a planted old word, and keeps the names', () => {
    expect(oldWordsIn('Restart the runner')).toEqual(['runner']);
    expect(oldWordsIn('not part of the Standard profile')).toEqual(['Standard profile', 'Standard']);
    expect(oldWordsIn('this workstation, outside the sandbox')).toEqual(['workstation', 'sandbox']);
    expect(oldWordsIn('Change it in Settings > Ada.')).toEqual(['Ada']);
    expect(oldWordsIn('run `guildwise-runner setup` as guildwise-runner-uat')).toEqual([]);
    expect(oldWordsIn('--runner-user dedicated, WSL_DISTRO_NAME, ~/.aom-runner/config.json')).toEqual([]);
    expect(oldWordsIn('the standard input of a tool')).toEqual([]);
  });
});

describe('plain words: what the Guildwise app shows people', () => {
  it('the Balanced profile, its sentence and its hold reasons', () => {
    const texts = [
      ...Object.values(STANDARD_DESCRIPTION),
      STANDARD_ACCEPT_PHRASE,
      ...['deploy.exec', 'recipe.write', 'devops.task', 'env.ensure'].map(
        (k) => beyondKind({ trustProfile: 'standard' }, k) ?? '',
      ),
      depsBeyond('api'),
      waitsOnToolBeyond('pnpm install (api)', ['node']),
      SETUP_BEYOND,
      SETUP_PENDING_NOTE,
      ...Object.values(MAINTENANCE_DESCRIPTION),
    ];
    expect(texts.flatMap(oldWordsIn)).toEqual([]);
  });

  it('the setup questions (the involvement words are shared with the website, which names its CEO itself)', () => {
    const words = [...safetyQuestionLines(), ...involvementQuestionLines('Acme')].flatMap(oldWordsIn);
    expect(words.filter((w) => w !== 'Ada')).toEqual([]);
  });

  it('the busy label of the shift limit', () => {
    expect(Object.values(SHIFT_LIMIT_SOURCE_LABEL).flatMap(oldWordsIn)).toEqual([]);
  });

  it('the doctor steps for native Windows (the Claude Code sandbox is the name of a Claude Code feature)', () => {
    const lines = sandboxDoctorLines({ state: 'unsandboxed', reason: 'native Windows' }, 'win32')
      .slice(1)
      .map((l) =>
        l.detail
          .replace('the Claude Code sandbox', ' ')
          .replace('"Windows: run the runner inside WSL2"', ' '),
      )
      .map((l) => l.replace(/\{ "sandbox": "best_effort"[^}]*\}/, ' ').replace('without sandbox', ' '));
    expect(lines).toHaveLength(7);
    expect(lines.flatMap(oldWordsIn)).toEqual([]);
  });

  it('the apps list, the missing settings, and the update refusals', async () => {
    const texts = [
      ...(await appsList([])),
      (() => {
        try {
          loadConfig(join(import.meta.dirname, 'no-such-dir', 'config.json'));
          return '';
        } catch (err) {
          return (err as Error).message;
        }
      })(),
      belowFloor('1.9.0', 'the Guildwise app'),
      (acceptablePin('1.0.0') as { reason: string }).reason,
    ];
    expect(texts[0]).toBe('No automated apps on this computer.');
    expect(texts[1]).toMatch(/^No Guildwise app settings at .*config\.json\. Run `.+ pair` first\.$/);
    expect(texts[2]).toBe(
      'the Guildwise app 1.9.0 is below the lowest version this computer accepts, 1.10.0: refused (the Guildwise app never goes back below version 1.10.0)',
    );
    expect(texts.flatMap(oldWordsIn)).toEqual([]);
  });

  it('the unpaired message and the start without any pairing', async () => {
    expect(UNPAIRED_MESSAGE).toMatch(
      /^this computer was unpaired in the web app: its token no longer works\. Run `.+ pair` with a new code to use this computer again\.$/,
    );
    const root = mkdtempSync(join(tmpdir(), 'plain-words-host-'));
    const start = await new RunnerHost({ root } as ConstructorParameters<typeof RunnerHost>[0])
      .start()
      .then(() => '')
      .catch((err: Error) => err.message);
    expect(start).toMatch(/^No Guildwise app settings at .*config\.json\. Run `.+ pair` first\.$/);
    expect([UNPAIRED_MESSAGE, start].flatMap(oldWordsIn)).toEqual([]);
  });

  it('the usage of the admin tool', async () => {
    const f = fakeSystem();
    expect(await admin.main(['--help'], f.sys)).toBe(0);
    const usage = f.out.join('\n');
    expect(usage).toContain('usage: sudo');
    expect(oldWordsIn(usage)).toEqual([]);
  });

  it('every sentence the admin tool prints', () => {
    const hits = sentencesOf('admin/guildwise-admin.cjs')
      .filter((s) => !ADMIN_NOT_PRINTED.some((a) => a.text.test(s)))
      .map((s) => ({ s, words: oldWordsIn(s) }))
      .filter((h) => h.words.length > 0);
    expect(hits).toEqual([]);
  });

  it('the --help of every command of the Guildwise app', async () => {
    const help = (await cliHelpTexts()).join('\n');
    expect(help).toContain('pair this computer with a server');
    expect(help.split('\n').filter((l) => oldWordsIn(l).length > 0)).toEqual([]);
  });

  it.each(PEOPLE_FILES)('every sentence in %s', (file) => {
    const hits = sentencesOf(file)
      .filter((s) => !ALLOWED.some((a) => a.text.test(s)))
      .map((s) => ({ s, words: oldWordsIn(s) }))
      .filter((h) => h.words.length > 0);
    expect(hits).toEqual([]);
  });
});

/** The files whose error and status texts reach a card, the Desk, a web page or a person's terminal. */
const MESSAGE_FILES = [
  'git/release-facts.ts',
  'git/sync-service.ts',
  'git/release-format.ts',
  'git/release-docs-prep-exec.ts',
  'vaults/manager.ts',
  'checks/agent-test-run.ts',
  'runner.ts',
  'runs/manager.ts',
  'shifts/supervisor.ts',
  'sandbox/path-limited.ts',
  'health/role-smoke.ts',
  'ceo/turn-files.ts',
  'adapters/codex.ts',
  'adapters/gemini.ts',
  'adapters/opencode.ts',
  'adapters/claude-code.ts',
  'adapters/claude-policy.ts',
  'adapters/claude-account-provision.ts',
  'adapters/harness-box.ts',
  'adapters/harness-session.ts',
  'integrations/claude-code.ts',
  'integrations/login-runtimes.ts',
  'integrations/mcp.ts',
  'integrations/jira.ts',
  'integrations/poll.ts',
  'browser/status.ts',
  'capabilities/packs.ts',
  'external/github.ts',
  'repo/access.ts',
  'repo/create.ts',
  'forge/github.ts',
  'review/pr-review-commands.ts',
  'sessions/registry.ts',
  'storage/local.ts',
  'storage/errors.ts',
  'storage/service.ts',
  'storage/vault.ts',
  'capabilities/registry.ts',
  'capabilities/pack-credentials.ts',
  'direct/store.ts',
  'direct/backend-cli.ts',
  'direct/office-key.ts',
  'secrets/targets.ts',
  'adapters/claude-main-swap.ts',
  'adapters/login-accounts.ts',
  'repo/clone.ts',
  'repo/local.ts',
  'git/empty-repo.ts',
  'git/ci-sources.ts',
  'forge/commit-status.ts',
  'delivery/exec.ts',
  'delivery/commit-probe.ts',
  'review/run.ts',
  'review/post.ts',
  'toolchain/extras.ts',
  'toolchain/registry.ts',
  'toolchain/playwright.ts',
  'transcript/fetch.ts',
  'box/bwrap.ts',
  'relay/config.ts',
  'external/outbound.ts',
  'integrations/index.ts',
  'integrations/github.ts',
  'checks/post-merge-images.ts',
  'chat/chat.ts',
  'delegate/delegate.ts',
  // what a chat turn start can throw
  'chat/start-error.ts',
  'adapters/start-failure.ts',
  'sandbox/sandbox.ts',
  'adapters/sandbox-placeholders.ts',
  'ceo/conversation-dir.ts',
  'ceo/profile.ts',
  'toolchain/ensure-lock.ts',
  'read-repos.ts',
  'vaults/context.ts',
].map((f) => `apps/runner/src/${f}`);

const REPO = join(import.meta.dirname, '../../..');

describe('plain words: the message texts of the Guildwise app', () => {
  it('every message file is in the scope of the plain-words check', () => {
    expect(MESSAGE_FILES.filter((rel) => !scopeEntryFor(rel, SCOPE))).toEqual([]);
  });

  it.each(MESSAGE_FILES)('%s has no old word outside the allow-list', (rel) => {
    const { findings } = scanFile(ts, rel, readFileSync(join(REPO, rel), 'utf8'), SCOPE, ALLOW);
    expect(findings.map((f) => `${f.line}: ${f.hit.old} in "${f.text.trim()}"`)).toEqual([]);
  });

  it('an old word put back into a message is found', () => {
    const rel = 'apps/runner/src/vaults/manager.ts';
    const code = readFileSync(join(REPO, rel), 'utf8');
    expect(code).toContain('is not configured on this computer');
    const back = code.replace('is not configured on this computer', 'is not configured on this workstation');
    const { findings } = scanFile(ts, rel, back, SCOPE, ALLOW);
    expect(findings.map((f) => f.hit.old)).toContain('workstation');
  });

  it.each([
    [
      'chat/chat.ts',
      'working folder is not on this computer',
      'working folder is not on this workstation',
      'workstation',
    ],
    [
      'chat/chat.ts',
      'The Claude sign-in on this computer',
      'The Claude login on this workstation',
      'workstation',
    ],
    ['chat/chat.ts', 'which it never may; the Guildwise app', 'which it never may; the runner', 'runner'],
    [
      'chat/start-error.ts',
      'on the computer that runs this conversation, so the agent could not answer',
      'on the workstation, so the agent could not answer',
      'workstation',
    ],
    ['chat/start-error.ts', 'The private space that keeps', 'The sandbox that keeps', 'sandbox'],
    [
      'delegate/delegate.ts',
      'the Claude usage limit on this computer',
      'the Claude usage limit on this workstation',
      'workstation',
    ],
  ])('an old word put back into a text a person reads in %s is found ("%s")', (file, now, old, word) => {
    const rel = `apps/runner/src/${file}`;
    const code = readFileSync(join(REPO, rel), 'utf8');
    expect(code).toContain(now);
    const { findings } = scanFile(ts, rel, code.replace(now, old), SCOPE, ALLOW);
    expect(findings.map((f) => f.hit.old)).toContain(word);
  });

  it('the chat errors a person reads hold no old word, no runtime and no machine', () => {
    const texts = [
      CHAT_ERROR_TEXT.signInExpired,
      CHAT_ERROR_TEXT.usageLimit('18:00 (UTC)'),
      ...(['chat', 'ceo', 'session'] as const).flatMap((use) =>
        ['claude-code', 'codex', 'some-new-engine'].map((r) => CHAT_ERROR_TEXT.notAvailable(r, use)),
      ),
      CHAT_ERROR_TEXT.personaNotFound('Ghost'),
      CHAT_ERROR_TEXT.cardFolderNotHere,
      CHAT_ERROR_TEXT.cardFolderRefused,
      CHAT_ERROR_TEXT.exited('codex', 1),
    ];
    expect(texts.flatMap(oldWordsIn)).toEqual([]);
    expect(texts.filter((t) => /\b(?:runtimes?|machines?|workstations?)\b/i.test(t))).toEqual([]);
    expect(CHAT_ERROR_TEXT.notAvailable('claude-code', 'chat')).toBe(
      'Claude Code is not available for chat on this computer',
    );
    expect(CHAT_ERROR_TEXT.notAvailable('codex', 'ceo')).toBe(
      "Codex is not available for the CEO's full-power turns on this computer",
    );
    expect(CHAT_ERROR_TEXT.notAvailable('codex', 'session')).toBe(
      'Codex is not available for Discovery and Boardroom sessions on this computer',
    );
    expect(CHAT_ERROR_TEXT.personaNotFound('Ghost')).toBe('persona "Ghost" was not found on this computer');
    expect(CHAT_ERROR_TEXT.usageLimit('18:00 (UTC)')).toMatch(
      /^The Claude usage limit on this computer has been reached\. .*18:00 \(UTC\)/,
    );
    expect(CHAT_ERROR_TEXT.exited('codex', 1)).toBe('Codex exited with code 1');
    const signIn = CHAT_ERROR_TEXT.signInExpired;
    expect(signIn).toMatch(/^The Claude sign-in on this computer has expired\./);
    expect(signIn).toContain('Settings > AI accounts');
    expect(signIn).toContain('on that computer');
    expect(signIn.indexOf('Settings')).toBeLessThan(signIn.indexOf('/login'));
  });

  it('the refusal of a full-power turn in a card folder names no path', () => {
    const text = CHAT_ERROR_TEXT.cardFolderRefused;
    expect(text).toBe(
      "a full-power turn never works in a card's folder; ask the card's own agents, or read it from elsewhere",
    );
    expect(text).not.toMatch(/[/\\~]/);
    expect(text).toContain("never works in a card's folder");
  });

  it('the texts a person reads when a chat turn start throws hold no old word, path, error code or stack', () => {
    const tools = [...Object.keys(RUNTIME_LABEL), 'some-new-engine'];
    const texts = Object.values(START_ERROR_TEXT).flatMap((t) =>
      typeof t === 'function' ? tools.map((r) => t(RUNTIME_LABEL[r] ?? r)) : [t],
    );
    expect(texts.length).toBeGreaterThan(5);
    expect(texts.flatMap(oldWordsIn)).toEqual([]);
    expect(texts.filter((t) => /\b(?:runtimes?|machines?|workstations?|worktrees?)\b/i.test(t))).toEqual([]);
    expect(texts.filter((t) => /\\|\bE[A-Z]{3,}\b|\n\s+at /.test(t))).toEqual([]);
    // no file path (the Settings place is written with ">")
    expect(texts.filter((t) => /\//.test(t))).toEqual([]);
  });

  it('each allow-list entry of these files has a reason and is still needed', () => {
    for (const [i, a] of ALLOW.entries()) {
      if (!MESSAGE_FILES.includes(a.file)) continue;
      expect(a.reason.trim(), a.text).not.toBe('');
      const { usedAllow } = scanFile(ts, a.file, readFileSync(join(REPO, a.file), 'utf8'), SCOPE, ALLOW);
      expect(usedAllow, a.text).toContain(i);
    }
  });
});
