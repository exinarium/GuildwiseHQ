import { afterEach, describe, expect, it } from 'vitest';
import { runSh, type ShSetup, shHome } from './helpers/installer-sh.ts';

/**
 * easy-runner-setup: the installer passes the one screen's flags to `guildwise-runner setup` (which shows the screen and
 * validates names against the server's offers), signs the dedicated user in during the same run, and after connecting
 * opens the plain approvals URL and pairs this browser with the code typed on the terminal. Nothing runs as root and no
 * secret appears on any command line: `runner`, `as_runner` and the browser opener only log.
 */
let setup: ShSetup;
afterEach(() => setup?.cleanup());

const STUB_SETUP = [
  'setup_supported() { return 0; }',
  'detect_docker() { DOCKER_FOUND=none; DOCKER_SOCKET=""; }',
  'apply_root_choices() { :; }',
  'stop_dedicated_service() { :; }',
  'as_runner() { echo "as_runner $*" >> "$STUB_LOG"; }',
  'runner() { echo "runner $*" >> "$STUB_LOG"; }',
  'interactive() { return 1; }',
  'RUNNER_MODE=dedicated; RUNNER_AS=guildwise-runner; RUNNER_NAME=guildwise-runner; RUNNER_HOME=/home/guildwise-runner',
].join('\n');

describe('installer flags for the one screen', () => {
  it('parses, validates and passes every new flag to guildwise-runner setup', () => {
    setup = shHome();
    const r = runSh(setup, `parse_flags "$@"; ${STUB_SETUP}\nset_local_permissions >/dev/null`, {
      args: [
        '--devops-orgs',
        'Acme Law,Smith & Co',
        '--devops-requests',
        'auto',
        '--allow-scripts',
        'https://github.com/acme/website',
        '--no-ytdlp',
        '--wsl-distro-name',
        'Guildwise',
      ],
    });
    expect(r.status, r.stderr).toBe(0);
    const line = r.log.split('\n').find((l) => l.startsWith('runner setup')) ?? '';
    expect(line).toContain('--devops-orgs Acme Law,Smith & Co');
    expect(line).toContain('--devops-requests auto');
    expect(line).toContain('--allow-scripts https://github.com/acme/website');
    expect(line).toContain('--no-ytdlp');
    expect(line).toContain('--wsl-distro-name Guildwise');
    expect(line).toContain('--yes');
  });

  it('reads the GUILDWISE_* variables (Windows forwards them) and --with-ytdlp', () => {
    setup = shHome();
    const r = runSh(setup, `parse_flags "$@"; ${STUB_SETUP}\nset_local_permissions >/dev/null`, {
      args: ['--with-ytdlp'],
      env: { GUILDWISE_DEVOPS_REQUESTS: 'ask', GUILDWISE_WSL_DISTRO_NAME: 'Ubuntu-24.04' },
    });
    expect(r.status, r.stderr).toBe(0);
    const line = r.log.split('\n').find((l) => l.startsWith('runner setup')) ?? '';
    expect(line).toContain('--with-ytdlp');
    expect(line).toContain('--devops-requests ask');
    expect(line).toContain('--wsl-distro-name Ubuntu-24.04');
  });

  it.each([
    [['--devops-requests', 'maybe'], '--devops-requests is ask or auto'],
    [['--devops-orgs', 'owned'], '--devops-orgs is none or organization names'],
    [['--wsl-distro-name', 'bad;name'], '--wsl-distro-name takes'],
    [['--allow-scripts', 'a b'], '--allow-scripts is repository URLs'],
  ])('refuses %j', (args, msg) => {
    setup = shHome();
    const r = runSh(setup, 'parse_flags "$@"', { args });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(msg);
  });

  it('organisation names are accepted (setup checks them against the offers)', () => {
    setup = shHome();
    const r = runSh(setup, 'parse_flags "$@"; echo "orgs=$OPT_DEVOPS_ORGS"', {
      args: ['--devops-orgs=Acme Law'],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('orgs=Acme Law');
  });
});

describe('approvals on this computer after connecting [B2]', () => {
  const STUB_PAGE = [
    'as_runner() { if [ "$1" = cat ]; then echo 47613; else echo "as_runner $*" >> "$STUB_LOG"; fi; }',
    'runner() { echo "runner $*" >> "$STUB_LOG"; }',
    'xdg-open() { echo "xdg-open $*" >> "$STUB_LOG"; }',
    'RUNNER_HOME=/home/guildwise-runner',
    'pair_browser() { echo "runner approvals pair $1" >> "$STUB_LOG"; }',
  ].join('\n');

  it('interactive: opens the plain URL (no # and no secret) and pairs with the typed code', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${STUB_PAGE}\nOPT_YES=0; interactive() { return 0; }\nask_text() { echo k7m2-q9; }\nopen_approvals_page; echo "url=$APPROVALS_URL"`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toContain('xdg-open http://127.0.0.1:47613/');
    expect(r.log).not.toMatch(/xdg-open \S*#/);
    expect(r.log).toContain('runner approvals pair K7M2-Q9');
    expect(r.stdout).toContain('url=http://127.0.0.1:47613/');
  });

  it('a code that is not one is refused before anything runs; Enter skips', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${STUB_PAGE}\nOPT_YES=0; interactive() { return 0; }\nn=0; ask_text() { n=$((n+1)); [ $n = 1 ] && echo '; rm -rf ~' || echo ''; }\nopen_approvals_page`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).not.toContain('approvals pair');
    expect(r.stdout).toContain('That is not a pairing code');
  });

  it('--yes opens nothing and prints the pairing steps', () => {
    setup = shHome();
    const r = runSh(setup, `${STUB_PAGE}\nOPT_YES=1\nopen_approvals_page`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).not.toContain('xdg-open');
    expect(r.log).not.toContain('approvals pair');
    expect(r.stdout).toContain('open http://127.0.0.1:47613/ in a browser on this computer');
  });
});

describe('one-command installer: Preparing your projects (A12.4)', () => {
  // `runner ready --help` names the verb; `runner ready --wait 900` prints $READY_OUT and exits $READY_RC
  const STUB_READY = [
    'runner() {',
    '  echo "runner $*" >> "$STUB_LOG"',
    '  if [ "$1" = ready ] && [ "$2" = --help ]; then [ "${OLD_RUNNER:-0}" = 1 ] && return 1; echo "Usage: aom-runner ready [options]  --wait <seconds>"; return 0; fi',
    '  if [ "$1" = ready ]; then printf "%b" "$READY_OUT"; return "${READY_RC:-0}"; fi',
    '}',
    'report() { echo "report $1|$2|${3:-}" >> "$STUB_LOG"; }',
    'DOCTOR_FAILED=0',
  ].join('\n');
  const run = (env: Record<string, string>) =>
    runSh(setup, `${STUB_READY}\nwait_for_projects; summary; echo "state=$PROJECTS_STATE"`, { env });

  it('every project ok: doctor progress for each line, then "is ready" (exit 0)', () => {
    setup = shHome();
    const r = run({
      READY_OUT: 'ok    project website, api: Ready (Node.js 22.23.5, pnpm 12.8.1, Docker 29.10.0)\\n',
      READY_RC: '0',
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toContain('runner ready --wait 900');
    expect(r.log).toContain(
      'report doctor:project website, api|ok|Ready (Node.js 22.23.5, pnpm 12.8.1, Docker 29.10.0)',
    );
    expect(r.stdout).toContain('is ready.');
    expect(r.stdout).toContain('state=ready');
    expect(r.log).toContain('report summary|done|success');
  });

  it('no projects yet is Ready too', () => {
    setup = shHome();
    const r = run({
      READY_OUT: 'ok    projects: none for this workstation yet (add a repository)\\n',
      READY_RC: '0',
    });
    expect(r.stdout).toContain('is ready.');
    expect(r.stdout).toContain('state=none');
  });

  it('Docker missing: "still missing" with the plain reason, never "is ready"', () => {
    setup = shHome();
    const r = run({
      READY_OUT:
        'ok    project api: Ready\\nFAIL  project website: Docker is not available to the runner. Fix: run the installer again and choose Docker\\n',
      READY_RC: '1',
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('is ready.');
    expect(r.stdout).toContain('is installed, but these are still missing:');
    expect(r.stdout).toContain(
      '- project website: Docker is not available to the runner. Fix: run the installer again',
    );
    expect(r.stdout).toContain('you do not need to run setup again');
    expect(r.stdout).toContain('state=missing');
    expect(r.log).toContain('report doctor:project website|fail|Docker is not available');
    expect(r.log).toMatch(/report summary\|done\|failed: still missing: project website: Docker/);
  });

  it('a held step is listed as still missing', () => {
    setup = shHome();
    const r = run({
      READY_OUT:
        'held  project api: install the dependencies of api waits for your yes on Approvals on this computer\\n',
      READY_RC: '1',
    });
    expect(r.stdout).toContain('still missing');
    expect(r.stdout).toContain('- project api: install the dependencies of api waits for your yes');
    expect(r.stdout).not.toContain('is ready.');
  });

  it('the wait ran out (exit 4): "still preparing", no Ready, and the wizard is not told success', () => {
    setup = shHome();
    const r = run({
      READY_OUT: 'wait  project website: still preparing (installing pnpm 12.8.1)\\n',
      READY_RC: '4',
    });
    expect(r.stdout).toContain('is installed and still preparing your projects.');
    expect(r.stdout).not.toContain('is ready.');
    expect(r.stdout).toContain('state=preparing');
    expect(r.log).toContain('report doctor:project website|warn|still preparing');
    expect(r.log).toContain('report summary|done|failed: still preparing');
  });

  it("an older runner without `ready`: a note and today's summary", () => {
    setup = shHome();
    const r = run({ OLD_RUNNER: '1', READY_OUT: '', READY_RC: '0' });
    expect(r.stdout).toContain('This version of the Guildwise app cannot check the projects');
    expect(r.log).not.toContain('runner ready --wait');
    expect(r.stdout).toContain('is ready.');
    expect(r.stdout).toContain('state=unknown');
  });

  it('set_local_permissions passes no trust profile flag, even with GUILDWISE_TRUST_PROFILE set', () => {
    setup = shHome();
    const r = runSh(setup, `parse_flags "$@"; ${STUB_SETUP}\nset_local_permissions >/dev/null`, {
      env: { GUILDWISE_TRUST_PROFILE: 'standard', GUILDWISE_STANDARD: '1' },
    });
    expect(r.status, r.stderr).toBe(0);
    const line = r.log.split('\n').find((l) => l.startsWith('runner setup')) ?? '';
    expect(line).toContain('runner setup');
    expect(line).not.toMatch(/trust|standard|profile/i);
  });
});

describe('the one safety question (setup --guided)', () => {
  const HELP = (withGuided: boolean) =>
    `runner() { if [ "$1 $2" = "setup --help" ]; then echo "Usage: guildwise-runner setup [options]"; echo "  --yes"; ${withGuided ? 'echo "  --guided  the terminal installer";' : ''} return 0; fi; echo "runner $*" >> "$STUB_LOG"; }`;

  it('guided_supported reads the runner help: a new runner has --guided, an old one does not', () => {
    setup = shHome();
    const yes = runSh(setup, `${HELP(true)}\nguided_supported && echo GUIDED || echo CLASSIC`);
    expect(yes.stdout).toContain('GUIDED');
    const no = runSh(setup, `${HELP(false)}\nguided_supported && echo GUIDED || echo CLASSIC`);
    expect(no.stdout).toContain('CLASSIC');
  });

  it('with a keyboard and a new runner: setup --guided, and no typed-sentence or one-screen notes', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `parse_flags "$@"; ${STUB_SETUP}\n${HELP(true)}\ninteractive() { return 0; }\nset_local_permissions < /dev/null 2>&1 | cat`,
      { env: { GUILDWISE_YES: '0' } },
    );
    // the runner call itself reads /dev/tty (not open in the test): the notes show which branch ran
    expect(r.stdout).not.toMatch(/typing one sentence|One screen of choices/);
  });

  it('with a keyboard and an old runner: the old call and its notes', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `parse_flags "$@"; ${STUB_SETUP}\n${HELP(false)}\ninteractive() { return 0; }\nset_local_permissions < /dev/null 2>&1 | cat`,
      { env: { GUILDWISE_YES: '0' } },
    );
    const line = r.log.split('\n').find((l) => l.startsWith('runner setup')) ?? '';
    expect(line).not.toContain('--guided');
    expect(r.stdout).toMatch(/typing one sentence/);
  });

  it('with no keyboard or --yes: setup --yes, never --guided', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `parse_flags "$@"; ${STUB_SETUP}\n${HELP(true)}\nset_local_permissions >/dev/null`,
    );
    const line = r.log.split('\n').find((l) => l.startsWith('runner setup')) ?? '';
    expect(line).toContain('--yes');
    expect(line).not.toContain('--guided');
  });
});

describe('a used install link on a computer with no runner (link_preflight)', () => {
  const NONE = 'DEDICATED_USER=gw-test-nobody-x9; DEDICATED_SERVICE=gw-test-nosvc-x9';

  it('stops before any change with the two failed-link lines and reports the failed state', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `report() { echo "report $1|$2|$3" >> "$STUB_LOG"; }\n${NONE}\nPAIRING_CODE=USED-CODE\nlink_preflight\necho AFTER`,
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('This install link has expired or was already used.');
    expect(r.stderr).toContain('/settings/computers > Add a computer, then run the new command.');
    expect(r.stdout).not.toContain('AFTER');
    expect(r.log).toContain('report connected|fail|install link already used');
  });

  it('a computer that already has a runner goes on (a re-run repairs it)', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `report() { :; }\nrunner_installed_here() { return 0; }\nPAIRING_CODE=USED-CODE\nlink_preflight\necho AFTER`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('AFTER');
  });

  it('a fresh code goes on', () => {
    setup = shHome();
    const r = runSh(setup, `report() { :; }\n${NONE}\nPAIRING_CODE=ABCD-EFGH\nlink_preflight\necho AFTER`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('AFTER');
  });

  it('runner_installed_here sees the files of a runner kept for your own user', () => {
    setup = shHome();
    const none = runSh(setup, `${NONE}\nrunner_installed_here && echo YES || echo NO`);
    expect(none.stdout).toContain('NO');
    const kept = runSh(
      setup,
      `${NONE}\nmkdir -p "$HOME/.aom-runner" && echo '{}' > "$HOME/.aom-runner/config.json"\nrunner_installed_here && echo YES || echo NO`,
    );
    expect(kept.stdout).toContain('YES');
  });
});

describe('the sign-ins in the terminal (connect ai|github --terminal)', () => {
  const HELP = (withConnect: boolean) =>
    `runner() { if [ "$1 $2" = "connect --help" ]; then ${withConnect ? 'echo "  --terminal  show the link and the code here";' : 'return 1;'} return 0; fi; echo "runner $*" >> "$STUB_LOG"; return 0; }`;
  const REPORT = 'report() { echo "report $1|$2|$3" >> "$STUB_LOG"; }\napp_install() { return 1; }';

  it('connect_supported reads the runner help: a new runner has connect --terminal, an old one does not', () => {
    setup = shHome();
    expect(runSh(setup, `${HELP(true)}\nconnect_supported && echo NEW || echo OLD`).stdout).toContain('NEW');
    expect(runSh(setup, `${HELP(false)}\nconnect_supported && echo NEW || echo OLD`).stdout).toContain('OLD');
  });

  it('an old runner: the code host is left to Settings > Code hosting, nothing is started', () => {
    setup = shHome();
    const r = runSh(setup, `${REPORT}\n${HELP(false)}\ninteractive() { return 0; }\nconnect_code`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Settings > Code hosting');
    expect(r.log).not.toContain('runner connect');
  });

  it('no keyboard: waits for a later sign-in and starts nothing', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${REPORT}\n${HELP(true)}\ninteractive() { return 1; }\nCURRENT_STEP="Connect your code"\nconnect_code`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).not.toMatch(/^runner connect/m);
    // no short command placed in this test: the full command of this computer, never a bare guildwise-runner
    expect(r.log).toContain('report Connect your code|skipped|no keyboard');
    expect(r.stdout).toMatch(
      /Skipped \(no keyboard\)\. Later: \/\S+\/\.local\/bin\/guildwise-runner connect github --terminal \(or in the app under Settings > Code hosting\)/,
    );
  });

  it('the install page hears only fixed sentences, never the link or the code', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${REPORT}\n${HELP(true)}\ninteractive() { return 0; }\nCURRENT_STEP="Connect your code"\nconnect_code < /dev/null 2>&1 | cat`,
    );
    const reports = r.log.split('\n').filter((l) => l.startsWith('report '));
    expect(reports.length).toBeGreaterThan(0);
    for (const l of reports) expect(l).not.toMatch(/https?:\/\/|[A-Z0-9]{4}-[A-Z0-9]{4}/);
  });

  it('the Linux and macOS steps use the screen words for both sign-ins', () => {
    setup = shHome();
    const r = runSh(setup, 'declare -f connect_code sign_in_runner_user connect_runner connect_later');
    expect(r.stdout).toContain('connect_step github');
    expect(r.stdout).toContain('connect_step ai');
    expect(r.stdout).toContain('runner connect "$@"');
    expect(r.stdout).toContain('connect %s --terminal');
  });
});

describe('where the installer sends people to sign in later', () => {
  it('the AI sign-in points to Settings > AI accounts, never to the Computers page', () => {
    setup = shHome();
    const r = runSh(setup, 'declare -f sign_in_runner_user sign_in_to_claude');
    expect(r.stdout).toContain('(or in the app under Settings > AI accounts)');
    expect(r.stdout).toContain('Skipped: sign in to your AI later in the app under Settings > AI accounts.');
    expect(r.stdout).not.toContain('Computers page');
  });

  it('a desktop-app install skips the AI sign-in with the Settings > AI accounts hint', () => {
    setup = shHome();
    const r = runSh(setup, 'app_install() { return 0; }\nsign_in_to_claude');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Settings > AI accounts');
    expect(r.stdout).not.toContain('Computers page');
  });

  it('the code sign-in points to Settings > Code hosting, never to the Computers page', () => {
    setup = shHome();
    const r = runSh(setup, 'declare -f connect_code');
    expect(r.stdout).toContain('Settings > Code hosting');
    expect(r.stdout).not.toContain('Computers page');
  });
});
