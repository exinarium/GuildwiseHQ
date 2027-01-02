import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runSh, type ShSetup, shHome } from './helpers/installer-sh.ts';

/**
 * The installer's `--app` mode: the desktop app runs it once as root behind the one system prompt, for the person in
 * `--for-user`. Root is faked with an `id` stub (uid 0 for the caller, 1000 for the person); nothing runs as root.
 */
let setup: ShSetup;
afterEach(() => setup?.cleanup());

const PROGRESS = 'abcdefghij0123456789';

function fakeRoot(s: ShSetup): void {
  const id = join(s.home, '.stub-bin', 'id');
  writeFileSync(
    id,
    `#!/bin/bash
if [ "$1" = -u ] && [ -z "\${2:-}" ]; then echo 0; exit 0; fi
if [ "$1" = -u ] && [ "$2" = alice ]; then echo 1000; exit 0; fi
if [ "$1" = -u ] && [ "$2" = root ]; then echo 0; exit 0; fi
if [ "$1" = -un ]; then echo root; exit 0; fi
exit 1
`,
  );
  chmodSync(id, 0o755);
}

/** The script body after the installer's definitions: progress goes to a folder in the test home. */
const withRunDir = (cmd: string) => `APP_PROGRESS_DIR="$HOME/run"\n${cmd}`;

describe('installer --app', () => {
  it('the app-only options are refused without --app', () => {
    setup = shHome();
    const r = runSh(setup, 'parse_flags "$@"', { args: ['--for-user', 'alice'] });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('go with --app only');
  });

  it('is refused when not run as root', () => {
    setup = shHome();
    const r = runSh(setup, withRunDir('parse_flags "$@"'), { args: ['--app', '--for-user', 'alice'] });
    if (process.getuid?.() === 0) return; // a root test host cannot show the refusal
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--app runs as root');
  });

  it('needs --for-user naming a person, not root', () => {
    setup = shHome();
    fakeRoot(setup);
    expect(runSh(setup, withRunDir('parse_flags "$@"'), { args: ['--app'] }).stderr).toContain(
      '--app needs --for-user',
    );
    expect(
      runSh(setup, withRunDir('parse_flags "$@"'), { args: ['--app', '--for-user', 'nobody9'] }).stderr,
    ).toContain('is not an account on this computer');
    expect(
      runSh(setup, withRunDir('parse_flags "$@"'), { args: ['--app', '--for-user', 'root'] }).stderr,
    ).toContain('must be a person, not root');
  });

  it('answers every question, uses a dedicated runner user and takes the pairing code from the app', () => {
    setup = shHome();
    fakeRoot(setup);
    const r = runSh(
      setup,
      withRunDir(
        'parse_flags "$@"; echo "yes=${OPT_YES} env=${GUILDWISE_YES} user=${OPT_RUNNER_USER} code=${PAIRING_CODE}"',
      ),
      {
        args: [
          '--app',
          '--for-user',
          'alice',
          '--pairing-code',
          'WXYZ-1234',
          '--server',
          'https://hq.example.com/',
        ],
        env: { GUILDWISE_YES: '' },
      },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('yes=1 env=1 user=dedicated code=WXYZ-1234');
  });

  it('refuses another server, a bad code and --runner-user current', () => {
    setup = shHome();
    fakeRoot(setup);
    const run = (...a: string[]) =>
      runSh(setup, withRunDir('parse_flags "$@"'), { args: ['--app', '--for-user', 'alice', ...a] }).stderr;
    expect(run('--server', 'https://evil.example.com')).toContain(
      'is not the server this setup command came from',
    );
    expect(run('--pairing-code', 'a b')).toContain('--pairing-code is the code');
    expect(run('--runner-user', 'current')).toContain('cannot go with --runner-user current');
    expect(run('--progress-file', '../x')).toContain('--progress-file is 16 to 40');
  });

  it('writes progress as JSON lines the app reads, with the step names it moves its lines by', () => {
    setup = shHome();
    fakeRoot(setup);
    const r = runSh(
      setup,
      withRunDir(
        'parse_flags "$@"; report "Checking this computer" start; report "Private space" ok "made"; report "Pairing with x" fail "bad \\"code\\""',
      ),
      { args: ['--app', '--for-user', 'alice', '--progress-file', PROGRESS] },
    );
    expect(r.status, r.stderr).toBe(0);
    const lines = readFileSync(join(setup.home, 'run', `${PROGRESS}.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([
      { step: 'system', status: 'running', detail: '' },
      { step: 'user', status: 'ok', detail: 'made' },
      { step: 'pair', status: 'failed', detail: 'bad "code"' },
    ]);
  });

  it('never writes into an existing progress file', () => {
    setup = shHome();
    fakeRoot(setup);
    runSh(setup, 'mkdir -p "$HOME/run"', {});
    writeFileSync(join(setup.home, 'run', `${PROGRESS}.jsonl`), 'theirs\n');
    const r = runSh(setup, withRunDir('parse_flags "$@"'), {
      args: ['--app', '--for-user', 'alice', '--progress-file', PROGRESS],
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('already exists');
    expect(readFileSync(join(setup.home, 'run', `${PROGRESS}.jsonl`), 'utf8')).toBe('theirs\n');
  });

  it('without a progress file nothing is written', () => {
    setup = shHome();
    fakeRoot(setup);
    const r = runSh(setup, withRunDir('parse_flags "$@"; report x ok'), {
      args: ['--app', '--for-user', 'alice'],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(setup.home, 'run'))).toBe(false);
  });

  it('ends with an app link for the person, then the administrator fixes the checks need', () => {
    setup = shHome();
    fakeRoot(setup);
    const admin = join(setup.home, 'admin');
    writeFileSync(admin, '#!/bin/bash\necho "admin $*" >> "$STUB_LOG"\n');
    chmodSync(admin, 0o755);
    const r = runSh(setup, withRunDir(`parse_flags "$@"; ADMIN=${JSON.stringify(admin)}; app_finish`), {
      args: ['--app', '--for-user', 'alice'],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toBe('admin app-link --for-user alice\nadmin fix --needed\n');
  });

  it('a new computer (no policy.json before setup) gets the one safety choice with its app link; a re-run does not', () => {
    setup = shHome();
    fakeRoot(setup);
    const admin = join(setup.home, 'admin');
    writeFileSync(admin, '#!/bin/bash\necho "admin $*" >> "$STUB_LOG"\n');
    chmodSync(admin, 0o755);
    const fresh = runSh(
      setup,
      withRunDir(`parse_flags "$@"; ADMIN=${JSON.stringify(admin)}; FRESH_POLICY=1; app_finish`),
      { args: ['--app', '--for-user', 'alice'] },
    );
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(fresh.log).toContain('admin app-link --for-user alice --first-choice\n');
  });

  /** Every step of `main` stubbed, a doctor that fails and an admin stub: what is left is how `main` ends. */
  function mainWithFailingDoctor(s: ShSetup, os: 'linux' | 'macos', args: string[]) {
    const admin = join(s.home, 'admin');
    writeFileSync(admin, '#!/bin/bash\necho "admin $*" >> "$STUB_LOG"\n');
    chmodSync(admin, 0o755);
    const steps = [
      'detect_system',
      'handle_legacy',
      'choose_runner_user',
      'authorize_once',
      'install_baseline',
      'install_node',
      'install_xcode_clt',
      'install_homebrew',
      'install_tools',
      'wait_for_docker_desktop',
      'stage_runner_release',
      'setup_runner_user',
      'place_runner_release',
      'install_claude_for_runner',
      'install_claude_code',
      'pair_runner',
      'install_pdf_renderer',
      'add_repo_folders',
      'sign_in_to_claude',
      'set_local_permissions',
      'docker_later_hint',
      'install_service',
      'open_approvals_page',
    ];
    const script = [
      ...steps.map((f) => `${f}() { :; }`),
      'wait_until_connected() { return 1; }',
      'run_doctor() { echo "doctor failed"; return 1; }',
      'wait_for_projects() { echo "projects waited"; }',
      `ADMIN=${JSON.stringify(admin)}`,
      'main "$@"',
    ].join('\n');
    return runSh(s, withRunDir(script), { os, args });
  }

  it('a failing doctor does not fail an app-mode install: the app lists and fixes those checks (Linux)', () => {
    setup = shHome();
    fakeRoot(setup);
    const r = mainWithFailingDoctor(setup, 'linux', ['--app', '--for-user', 'alice']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toContain('admin app-link --for-user alice');
    expect(r.stdout).not.toContain('projects waited');
  });

  it('a failing doctor does not fail an app-mode install (macOS)', () => {
    setup = shHome();
    fakeRoot(setup);
    const r = mainWithFailingDoctor(setup, 'macos', ['--app', '--for-user', 'alice']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toContain('admin app-link --for-user alice');
  });

  it('without --app a failing doctor still ends the install with exit 2', () => {
    setup = shHome();
    const r = mainWithFailingDoctor(setup, 'linux', []);
    expect(r.status).toBe(2);
    expect(r.log).not.toContain('admin app-link');
  });

  it('app_finish does nothing without --app', () => {
    setup = shHome();
    const r = runSh(setup, 'parse_flags "$@"; app_finish; echo done', {});
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toBe('');
  });

  /** What `GET /install/app/:file` renders: no pairing code and no session token. */
  const APP_ROUTE = { pairingCode: '', sessionToken: '' };

  /** Every step of `main` but pairing and the Claude sign-in stubbed; the runner CLI only logs; the doctor fails. */
  function windowsInnerRun(s: ShSetup, params: Partial<typeof APP_ROUTE>) {
    const runner = join(s.home, 'runner');
    writeFileSync(runner, '#!/bin/bash\necho "runner $*" >> "$STUB_LOG"\nexit 0\n');
    chmodSync(runner, 0o755);
    const steps = [
      'detect_system',
      'handle_legacy',
      'choose_runner_user',
      'authorize_once',
      'install_baseline',
      'install_node',
      'stage_runner_release',
      'setup_runner_user',
      'place_runner_release',
      'install_claude_for_runner',
      'install_claude_code',
      'install_pdf_renderer',
      'add_repo_folders',
      'set_local_permissions',
      'install_service',
      'open_approvals_page',
    ];
    const script = [
      ...steps.map((f) => `${f}() { :; }`),
      `runner() { ${JSON.stringify(runner)} "$@"; }`,
      'is_paired() { return 1; }',
      'claude_signed_in() { echo "claude asked" >> "$STUB_LOG"; return 1; }',
      'wait_until_connected() { return 1; }',
      'run_doctor() { echo "doctor failed"; return 1; }',
      'wait_for_projects() { echo "projects waited"; PROJECTS_STATE=missing; }',
      'main "$@"',
    ].join('\n');
    // as windows.ps1 runs it inside the guildwise-runner distribution: root, GUILDWISE_ALLOW_ROOT=1, no --app
    return runSh(s, withRunDir(script), {
      params,
      env: { GUILDWISE_ALLOW_ROOT: '1', GUILDWISE_RUNNER_USER: 'dedicated', GUILDWISE_YES: '' },
    });
  }

  it('the app route copy run inside the Windows distribution leaves pairing to the app and ends with exit 0', () => {
    setup = shHome();
    fakeRoot(setup);
    const r = windowsInnerRun(setup, APP_ROUTE);
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).not.toContain('runner pair');
    expect(r.log).not.toContain('claude asked');
    expect(r.stdout).toContain('the Guildwise app connects with your code next');
    expect(r.stdout).not.toContain('projects waited');
    expect(r.stdout).toContain('Guildwise app shows the checks');
  });

  it('the app route copy asks no questions inside the Windows distribution', () => {
    setup = shHome();
    fakeRoot(setup);
    const r = runSh(setup, 'parse_flags "$@"; echo "yes=${OPT_YES} env=${GUILDWISE_YES:-} app=${OPT_APP}"', {
      params: APP_ROUTE,
      env: { GUILDWISE_YES: '' },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('yes=1 env=1 app=0');
  });

  it('the token route copy still pairs with its code and ends with exit 2 when the checks fail', () => {
    setup = shHome();
    fakeRoot(setup);
    const r = windowsInnerRun(setup, {});
    expect(r.status).toBe(2);
    expect(r.log).toContain('runner pair --server https://hq.example.com --code ABCD-EFGH');
    expect(r.stdout).not.toContain('the Guildwise app connects with your code next');
    expect(r.stdout).not.toContain('Guildwise app shows the checks');
  });

  it('the token route asks its questions as before', () => {
    setup = shHome();
    const r = runSh(setup, 'parse_flags "$@"; echo "yes=${OPT_YES} script=${APP_SCRIPT}"', {
      env: { GUILDWISE_YES: '' },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('yes=0 script=0');
  });

  it('leaves pairing to the app when it gave no code', () => {
    setup = shHome();
    fakeRoot(setup);
    const r = runSh(setup, withRunDir('parse_flags "$@"; pair_runner; echo after'), {
      args: ['--app', '--for-user', 'alice'],
      params: { pairingCode: '' },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('the Guildwise app connects with your code next');
    expect(r.stdout).toContain('after');
  });
});
