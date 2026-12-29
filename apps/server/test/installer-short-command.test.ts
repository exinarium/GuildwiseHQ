import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runSh, type ShSetup, shHome } from './helpers/installer-sh.ts';

/**
 * The runner's short command (`guildwise-runner`, `guildwise-runner-<name>` in /usr/local/bin): the installer asks
 * guildwise-admin to place it right after the runner itself, on every install, repair and update, and the closing summary
 * shows it. Nothing here runs as root: `as_root` logs its command and answers with `$STUB_RC`.
 */
let setup: ShSetup;
afterEach(() => setup?.cleanup());

const STUB_ROOT = 'as_root() { echo "as_root $*" >> "$STUB_LOG"; return "${STUB_RC:-0}"; }';
const DEDICATED = (name: string) =>
  `RUNNER_MODE=dedicated; RUNNER_AS=${name}; RUNNER_NAME=${name}; BIN_DIR=/home/${name}/.local/bin`;
const SHOW = 'echo "short=[$SHORT_COMMAND] warnings=${#WARNINGS[@]}"';

describe('install_short_command', () => {
  it('asks the instance tools of a named runner to place guildwise-runner-uat', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `parse_flags "$@"; ${STUB_ROOT}; ${DEDICATED('guildwise-runner-uat')}; install_short_command; ${SHOW}`,
      { args: ['--instance', 'uat'] },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toBe(
      'as_root /usr/local/lib/guildwise/uat/guildwise-admin --instance uat command install\n',
    );
    expect(r.stdout).toContain('Command guildwise-runner-uat runs the Guildwise app as guildwise-runner-uat');
    expect(r.stdout).toContain('short=[guildwise-runner-uat] warnings=0');
  });

  it('asks the top-level tools for the single guildwise-runner', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `parse_flags "$@"; ${STUB_ROOT}; ${DEDICATED('guildwise-runner')}; install_short_command; ${SHOW}`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toBe('as_root /usr/local/lib/guildwise/guildwise-admin command install\n');
    expect(r.stdout).toContain('short=[guildwise-runner] warnings=0');
  });

  it('places nothing for a runner that runs as your own user', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `parse_flags "$@"; ${STUB_ROOT}; RUNNER_MODE=current; install_short_command; ${SHOW}`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toBe('');
    expect(r.stdout).toContain('short=[] warnings=0');
  });

  it('places nothing inside WSL (Windows keeps its wsl.exe commands)', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `parse_flags "$@"; ${STUB_ROOT}; ${DEDICATED('guildwise-runner')}; IN_WSL=1; install_short_command; ${SHOW}`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toBe('');
    expect(r.stdout).toContain('short=[] warnings=0');
  });

  it('a file of that name that is not ours (exit 3): a warning naming it and the full form, and the install goes on', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `parse_flags "$@"; ${STUB_ROOT}; ${DEDICATED('guildwise-runner-uat')}; install_short_command; ${SHOW}`,
      { args: ['--instance', 'uat'], env: { STUB_RC: '3' } },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      '/usr/local/bin/guildwise-runner-uat is not a Guildwise command and was left as it is',
    );
    expect(r.stdout).toContain(
      'sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner',
    );
    expect(r.stdout).toContain('short=[] warnings=1');
  });

  it('an older guildwise-admin without the command (exit 64): a warning with the full form, never fatal', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `parse_flags "$@"; ${STUB_ROOT}; ${DEDICATED('guildwise-runner')}; install_short_command; ${SHOW}`,
      { os: 'macos', env: { STUB_RC: '64' } },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Could not place the command /usr/local/bin/guildwise-runner');
    expect(r.stdout).toContain('command install   to see why');
    expect(r.stdout).toContain('short=[] warnings=1');
  });
});

describe('the closing summary', () => {
  const SUMMARY = `app_install() { return 1; }; FAILED=0; DOCTOR_FAILED=0; PROJECTS_STATE=ready; SERVICE_MODE=system`;

  it('shows the short command of this runner once it is in place', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `parse_flags "$@"; ${DEDICATED('guildwise-runner-uat')}; SHORT_COMMAND=guildwise-runner-uat; ${SUMMARY}; summary`,
      { args: ['--instance', 'uat'] },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Its commands: guildwise-runner-uat <command>');
    expect(r.stdout).toContain('guildwise-runner-uat approvals passkey add');
    expect(r.stdout).not.toContain('sudo -u guildwise-runner-uat -H');
  });

  it('keeps the full form when the short command is not in place', () => {
    setup = shHome();
    const r = runSh(setup, `parse_flags "$@"; ${DEDICATED('guildwise-runner')}; ${SUMMARY}; summary`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      'change its permissions with: sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner setup',
    );
    expect(r.stdout).not.toContain('Its commands:');
  });
});

describe('the installer flow', () => {
  const templates = join(import.meta.dirname, '../src/installer/templates');

  it.each(['linux.sh', 'macos.sh'])(
    '%s places the short command right after the runner, on every run',
    (file) => {
      const text = readFileSync(join(templates, file), 'utf8');
      expect(text).toContain(
        'step "Installing the Guildwise app"; place_runner_release; install_short_command\n',
      );
    },
  );

  it('lists the short command among the root actions asked for once', () => {
    setup = shHome();
    const r = runSh(setup, 'for a in "${ROOT_ACTIONS[@]}"; do echo "$a"; done');
    expect(r.stdout).toContain('place the short command of the Guildwise app in /usr/local/bin');
  });
});
