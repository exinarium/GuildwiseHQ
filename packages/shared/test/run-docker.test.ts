import { describe, expect, it } from 'vitest';
import {
  grantPlace,
  RUNNER_COMMAND_HELP,
  RunDockerAccessSchema,
  runDockerLine,
  runDockerOffText,
} from '../src/index.ts';

describe('docker switch-off reasons', () => {
  it('keeps the words of the known reasons', () => {
    expect(runDockerOffText(['project'])).toBe(
      'the project switch "Branch code may use Docker" is off (change it in: Environments > Your app > Notes for DevOps (technical details) > "Branch code may use Docker")',
    );
  });

  it('accepts a reason this version does not know and keeps it as sent', () => {
    const r = RunDockerAccessSchema.safeParse({ allowed: false, off: ['project', 'rootless_only'] });
    expect(r.success).toBe(true);
    expect(r.data?.off).toEqual(['project', 'rootless_only']);
  });

  it('still limits the report to a sane size', () => {
    expect(RunDockerAccessSchema.safeParse({ allowed: false, off: Array(17).fill('x') }).success).toBe(false);
    expect(RunDockerAccessSchema.safeParse({ allowed: false, off: ['x'.repeat(101)] }).success).toBe(false);
    expect(RunDockerAccessSchema.safeParse({ allowed: false, off: [1] }).success).toBe(false);
  });

  it('says a plain line for an unknown or blank reason', () => {
    const text = runDockerOffText(['zz']);
    expect(text).toContain('"zz"');
    expect(text).not.toContain('undefined');
    expect(runDockerOffText([''])).toContain('unnamed');
    expect(runDockerLine({ allowed: false, off: ['zz'] })).toMatch(/^Docker: not allowed: .*zz/);
  });

  it('names the workstation runner command in the places to change it, never a bare program name', () => {
    const uat = (sub: string) => `guildwise-runner-uat ${sub}`;
    expect(runDockerOffText(['ceiling', 'docker_none', 'setup'], uat)).toBe(
      'the workstation\'s Docker limit is off (change it in: Approvals on this computer > "The most DevOps may get" > "Docker", or `guildwise-runner-uat setup --ceiling-docker on`); ' +
        'the workstation has no Docker (Docker mode "none") (change it in: `guildwise-runner-uat setup --docker <mode>` on the workstation); ' +
        'the workstation has not finished setup (change it in: finish `guildwise-runner-uat setup` on the workstation)',
    );
    const full = 'sudo -u guildwise-runner -H /var/guildwise-runner/.local/bin/guildwise-runner';
    expect(runDockerLine({ allowed: false, off: ['setup'] }, (sub) => `${full} ${sub}`)).toContain(
      `\`${full} setup\``,
    );
    // the command of the workstation is not known: the placeholder form
    const unknown = runDockerOffText(['ceiling', 'docker_none', 'setup']);
    expect(unknown).toContain('`<runner command> setup --ceiling-docker on`');
    expect(unknown).not.toMatch(/(^|[\s`])guildwise-runner setup/);
  });
});

describe('the DevOps grant place', () => {
  it('shows the command the runner built', () => {
    const cmd = 'guildwise-runner-uat devops grant org-1 --agent a-1';
    expect(grantPlace(cmd, 'org-1')).toBe(`a one-time step in a terminal on the workstation: \`${cmd}\``);
  });

  it('without one, the placeholder and how to find the command, never a bare program name', () => {
    const text = grantPlace(null, 'org-1');
    expect(text).toContain('`<runner command> devops grant org-1`');
    expect(text).toContain(RUNNER_COMMAND_HELP);
    expect(text).not.toMatch(/`guildwise-runner devops/);
  });
});
