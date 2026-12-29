import { describe, expect, it } from 'vitest';
import { HelloLocalSchema } from '../src/protocol/security.ts';
import {
  RUNNER_COMMAND_HELP,
  RUNNER_COMMAND_PLACEHOLDER,
  runnerCliPrefix,
  runnerCommandForms,
  runnerCommandHint,
  runnerCommandText,
  runnerInstallOf,
  SHORT_CLI_RE,
  unknownRunnerHint,
} from '../src/security/index.ts';

const FULL = 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner';
const FULL_UAT = 'sudo -u guildwise-runner-uat -H /var/guildwise-runner-uat/.local/bin/guildwise-runner';

describe('runnerCliPrefix', () => {
  it('prefers the short command, then the full form', () => {
    expect(runnerCliPrefix({ cli: FULL, shortCli: 'guildwise-runner' })).toBe('guildwise-runner');
    expect(runnerCliPrefix({ cli: FULL_UAT, shortCli: 'guildwise-runner-uat' })).toBe('guildwise-runner-uat');
    expect(runnerCliPrefix({ cli: FULL_UAT, shortCli: null })).toBe(FULL_UAT);
    expect(runnerCliPrefix({ cli: FULL })).toBe(FULL);
  });

  it('is null when nothing that works is known', () => {
    expect(runnerCliPrefix(null)).toBeNull();
    expect(runnerCliPrefix(undefined)).toBeNull();
    expect(runnerCliPrefix({})).toBeNull();
    // the bare fallback of an older runner never works for a dedicated user
    expect(runnerCliPrefix({ cli: 'guildwise-runner' })).toBeNull();
    expect(runnerCliPrefix({ cli: 'sudo -u guildwise-runner -H guildwise-runner' })).toBeNull();
    expect(runnerCliPrefix({ cli: 'rm -rf /' })).toBeNull();
    expect(runnerCliPrefix({ shortCli: 'guildwise-runner; rm -rf /' })).toBeNull();
  });

  it('keeps two runners on one computer apart', () => {
    const a = { cli: FULL, shortCli: 'guildwise-runner' };
    const b = { cli: FULL_UAT, shortCli: 'guildwise-runner-uat' };
    expect(runnerCommandText(a, 'passkey trust').text).toBe('guildwise-runner passkey trust');
    expect(runnerCommandText(b, 'passkey trust').text).toBe('guildwise-runner-uat passkey trust');
  });
});

describe('runnerCommandText', () => {
  it('builds the known command', () => {
    expect(runnerCommandText({ cli: FULL_UAT }, 'approvals passkey add')).toEqual({
      text: `${FULL_UAT} approvals passkey add`,
      known: true,
    });
  });

  it('shows a placeholder, never a bare program name, when unknown', () => {
    const r = runnerCommandText(null, 'doctor');
    expect(r).toEqual({ text: `${RUNNER_COMMAND_PLACEHOLDER} doctor`, known: false });
    expect(RUNNER_COMMAND_HELP).toMatch(/sudo -u <its user> -H <its home>\/\.local\/bin\/guildwise-runner/);
  });

  it('refuses a subcommand with shell characters', () => {
    expect(() => runnerCommandText(null, 'doctor; rm -rf /')).toThrow();
    expect(() => runnerCommandText(null, 'doctor $(id)')).toThrow();
  });
});

describe('hello.local.shortCli', () => {
  it('is additive: a bad value is dropped, not the hello', () => {
    expect(HelloLocalSchema.parse({ cli: FULL, shortCli: 'guildwise-runner-uat' }).shortCli).toBe(
      'guildwise-runner-uat',
    );
    const bad = HelloLocalSchema.parse({ cli: FULL, shortCli: 'sudo rm' });
    expect(bad.cli).toBe(FULL);
    expect(bad.shortCli).toBeUndefined();
    expect(HelloLocalSchema.parse({ cli: FULL }).shortCli).toBeUndefined();
  });

  it('matches the runner user names', () => {
    for (const n of ['guildwise-runner', 'guildwise-runner-uat', 'guildwise-runner-a1'])
      expect(SHORT_CLI_RE.test(n), n).toBe(true);
    for (const n of ['guildwise-runner-', 'root', 'guildwise-runner-Uat'])
      expect(SHORT_CLI_RE.test(n), n).toBe(false);
  });
});

describe('runnerCommandHint', () => {
  it('is the command of that computer when it is known', () => {
    expect(runnerCommandHint({ cli: FULL_UAT, shortCli: 'guildwise-runner-uat' }, 'doctor')).toBe(
      'guildwise-runner-uat doctor',
    );
    expect(runnerCommandHint({ cli: FULL_UAT }, 'passkey trust')).toBe(`${FULL_UAT} passkey trust`);
  });

  it('is the placeholder with the help line when it is not', () => {
    expect(runnerCommandHint(null, 'doctor')).toBe(
      `${RUNNER_COMMAND_PLACEHOLDER} doctor (${RUNNER_COMMAND_HELP})`,
    );
    expect(runnerCommandHint({ cli: 'guildwise-runner' }, 'doctor')).toBe(
      `${RUNNER_COMMAND_PLACEHOLDER} doctor (${RUNNER_COMMAND_HELP})`,
    );
    expect(unknownRunnerHint('jira-connect')).toBe(
      `${RUNNER_COMMAND_PLACEHOLDER} jira-connect (${RUNNER_COMMAND_HELP})`,
    );
  });

  it('refuses subcommand words a shell would interpret', () => {
    expect(() => runnerCommandHint(null, 'doctor; rm -rf /')).toThrow();
  });
});

describe('RUNNER_COMMAND_HELP words', () => {
  it('says the Guildwise app, and says runner or installer only inside a command', () => {
    expect(RUNNER_COMMAND_HELP).toContain('the Guildwise app');
    const prose = RUNNER_COMMAND_HELP.replace(/\S*guildwise-runner\S*/g, '');
    expect(prose).not.toMatch(/\brunner\b|installer/i);
  });
});

describe('runnerInstallOf', () => {
  it('a short command is the install with its own user, with the name of a named install', () => {
    expect(runnerInstallOf({ shortCli: 'guildwise-runner' })).toEqual({ kind: 'system', instance: null });
    expect(runnerInstallOf({ cli: FULL_UAT, shortCli: 'guildwise-runner-uat' })).toEqual({
      kind: 'system',
      instance: 'uat',
    });
  });

  it('sudo -u guildwise-runner[-name] is the install with its own user', () => {
    expect(runnerInstallOf({ cli: FULL })).toEqual({ kind: 'system', instance: null });
    expect(runnerInstallOf({ cli: FULL_UAT })).toEqual({ kind: 'system', instance: 'uat' });
  });

  it('a bare path is the install in the person’s own account', () => {
    expect(runnerInstallOf({ cli: '/home/sam/.local/bin/guildwise-runner' })).toEqual({
      kind: 'own',
      instance: null,
    });
  });

  it('wsl -d is the install inside Windows’ Linux', () => {
    expect(runnerInstallOf({ cli: 'wsl -d Guildwise -- /root/.local/bin/guildwise-runner' })).toEqual({
      kind: 'wsl',
      instance: null,
    });
    expect(
      runnerInstallOf({
        cli: 'wsl -d Guildwise -u guildwise-runner-uat -- /home/x/.local/bin/guildwise-runner',
      }),
    ).toEqual({ kind: 'wsl', instance: 'uat' });
  });

  it('is unknown for nothing, the bare fallback name or a command that does not pass the check', () => {
    expect(runnerInstallOf(null)).toBeNull();
    expect(runnerInstallOf({})).toBeNull();
    expect(runnerInstallOf({ cli: 'guildwise-runner' })).toBeNull();
    expect(runnerInstallOf({ cli: 'rm -rf / guildwise-runner' })).toBeNull();
  });
});

describe('runnerCommandForms', () => {
  it('gives both forms of the command in one plain phrase', () => {
    const t = runnerCommandForms('doctor');
    expect(t).toBe('guildwise-runner doctor, or guildwise-runner-work doctor on an install named work');
    expect(t).not.toMatch(/[`<>]/);
    expect(t).not.toContain('Settings');
    expect(t).not.toContain(RUNNER_COMMAND_PLACEHOLDER);
  });

  it('refuses subcommands with shell characters or placeholders', () => {
    expect(() => runnerCommandForms('doctor; rm -rf /')).toThrow();
    expect(() => runnerCommandForms('repos add <path>')).toThrow();
  });

  it('leaves the placeholder hint of other texts as it is', () => {
    expect(unknownRunnerHint('doctor')).toBe(`${RUNNER_COMMAND_PLACEHOLDER} doctor (${RUNNER_COMMAND_HELP})`);
  });
});
