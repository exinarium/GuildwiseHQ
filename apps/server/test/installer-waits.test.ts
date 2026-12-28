import { afterEach, describe, expect, it } from 'vitest';
import { runSh, type ShSetup, shHome } from './helpers/installer-sh.ts';

/**
 * The installer's order (the safety choice right after pairing) and its waits: each says what it waits for, the longest it
 * waits and that S skips it; a skip or a time limit goes on and is listed at the end; Ctrl+C still stops the install.
 */
let setup: ShSetup | undefined;
afterEach(() => {
  setup?.cleanup();
  setup = undefined;
});

/** The curl stub does not log POSTs: every report goes to the log instead (step|status|detail|limit). */
const REPORT = 'report() { echo "report $1|$2|${3:-}|${4:-}" >> "$STUB_LOG"; }';
const WAIT_LINE = /Waiting for .+ \(at most \d+ (seconds?|minutes?)\)\. Press S to skip/;

const reports = (log: string) => log.split('\n').filter((l) => l.startsWith('report '));

describe('the order: the safety choice comes right after pairing, before both sign-ins', () => {
  const LINUX_STEPS = [
    'detect_system',
    'link_preflight',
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
    'pair_runner',
    'add_repo_folders',
    'install_gh',
    'install_pdf_renderer',
    'install_service',
    'open_approvals_page',
    'run_doctor',
    'app_finish',
    'wait_for_projects',
    'summary',
  ];
  const MAC_STEPS = [
    ...LINUX_STEPS,
    'install_xcode_clt',
    'install_homebrew',
    'install_tools',
    'wait_for_docker_desktop',
    'docker_later_hint',
  ];
  const stubs = (names: string[]) =>
    `${REPORT}
for f in ${names.join(' ')}; do eval "$f() { echo \\"step $f\\" >> \\"\\$STUB_LOG\\"; }"; done
wait_until_connected() { echo "step wait_until_connected" >> "$STUB_LOG"; return 0; }
set_local_permissions() { echo "step set_local_permissions" >> "$STUB_LOG"; echo '{"docker":"none"}' > "$HOME/policy.json"; }
policy_seen() { if [ -f "$HOME/policy.json" ]; then echo "step $1 policy present" >> "$STUB_LOG"; else echo "step $1 no policy" >> "$STUB_LOG"; fi; }
sign_in_to_claude() { policy_seen sign_in_to_claude; }
connect_code() { policy_seen connect_code; }
main "$@"`;

  it.each([
    ['linux', LINUX_STEPS],
    ['macos', MAC_STEPS],
  ] as const)('%s: pairing, code folder, safety choice, then the tools and both sign-ins', (os, names) => {
    setup = shHome();
    const r = runSh(setup, stubs(names), { os });
    expect(r.status, r.stderr).toBe(0);
    const order = r.log
      .split('\n')
      .filter((l) => l.startsWith('step '))
      .map((l) => l.slice(5));
    const at = (name: string) => order.findIndex((s) => s.startsWith(name));
    const chain = [
      'pair_runner',
      'add_repo_folders',
      'set_local_permissions',
      'install_gh',
      'install_pdf_renderer',
      'sign_in_to_claude',
      'connect_code',
      'install_service',
    ];
    for (const name of chain) expect(at(name), name).toBeGreaterThanOrEqual(0);
    for (let i = 1; i < chain.length; i += 1)
      expect(at(chain[i - 1] as string), `${chain[i - 1]} < ${chain[i]}`).toBeLessThan(
        at(chain[i] as string),
      );
    // the chosen level is saved before the first sign-in starts and is in force during both
    expect(order).toContain('sign_in_to_claude policy present');
    expect(order).toContain('connect_code policy present');
    // the step titles stay as they are, only moved
    expect(r.stdout).toMatch(/\[\d+\/\d+\] Pairing with .+\n[\s\S]*\[\d+\/\d+\] Choosing your code folder\n/);
    expect(r.stdout.indexOf('Setting local permissions')).toBeLessThan(
      r.stdout.indexOf('Sign in to your AI'),
    );
    expect(r.stdout.indexOf('Sign in to your AI')).toBeLessThan(r.stdout.indexOf('Connect your code'));
  });
});

describe('wait_until: what, the limit and S', () => {
  it('S skips: the step is skipped, listed for the summary, reported, and the installer goes on', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${REPORT}
read_skip_key() { return 0; }
CURRENT_STEP="Checking Docker"
wait_until "Docker Desktop to start" 600 "start Docker Desktop" false; echo "rc=$? result=$WAIT_RESULT"
printf 'listed=%s\\n' "\${SKIPPED[@]}"; echo NEXT`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Waiting for Docker Desktop to start (at most 10 minutes). Press S to skip.');
    expect(r.stdout).toContain('rc=1 result=skipped');
    expect(r.stdout).toContain('Skipped (you pressed S). Later: start Docker Desktop');
    expect(r.stdout).toContain('listed=Checking Docker: start Docker Desktop');
    expect(r.stdout).toContain('NEXT');
    expect(reports(r.log)).toEqual([
      'report Checking Docker|waiting|Docker Desktop to start|600',
      'report Checking Docker|skipped|you pressed S|',
    ]);
  });

  it('the time limit behaves like a skip: the check runs limit+1 times, then the installer goes on', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${REPORT}
read_skip_key() { return 1; }
n=0; never() { n=$((n+1)); return 1; }
CURRENT_STEP="X"
wait_until "something" 3 "do it later" never; echo "rc=$? result=$WAIT_RESULT checks=$n"; echo NEXT`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('rc=1 result=timeout checks=4');
    expect(r.stdout).toContain('Skipped (nothing came within 3 seconds). Later: do it later');
    expect(r.stdout).toContain('NEXT');
    expect(reports(r.log)).toContain('report X|skipped|nothing came within 3 seconds|');
  });

  it('no keyboard: the wait ends on its time limit by itself (nothing to press)', () => {
    setup = shHome();
    // GUILDWISE_YES=1 (the helper's default): not interactive, the real read_skip_key only sleeps (stubbed)
    const r = runSh(
      setup,
      `${REPORT}\nCURRENT_STEP="X"\nwait_until "something" 5 "" false; echo "rc=$? result=$WAIT_RESULT n=\${#SKIPPED[@]}"`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('rc=1 result=timeout n=0');
  });

  it('a check that passes ends the wait at once', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${REPORT}\nwait_until "something" 5 "later" true; echo "rc=$? result=$WAIT_RESULT"`,
    );
    expect(r.stdout).toContain('rc=0 result=done');
    expect(r.stdout).not.toContain('Skipped');
  });

  it('human_secs words', () => {
    setup = shHome();
    const r = runSh(setup, 'for n in 1 10 30 60 90 300 900 1800; do echo "$n=$(human_secs $n)"; done');
    expect(r.stdout.trim().split('\n')).toEqual([
      '1=1 second',
      '10=10 seconds',
      '30=30 seconds',
      '60=1 minute',
      '90=90 seconds',
      '300=5 minutes',
      '900=15 minutes',
      '1800=30 minutes',
    ]);
  });
});

describe('every wait prints what, the limit and the skip key', () => {
  const NO_KEY = `${REPORT}\nread_skip_key() { return 1; }`;

  it.each([
    [
      'the runner connecting (W5)',
      'runner() { return 1; }\nwait_until_connected',
      'the Guildwise app to connect to https://hq.example.com',
      30,
    ],
    [
      'the approvals page (W7)',
      'OPT_APP=0; as_runner() { return 1; }\nopen_approvals_page',
      'the approvals page on this computer to start',
      10,
    ],
  ])('%s', (_name, body, what, limit) => {
    setup = shHome();
    const r = runSh(setup, `${NO_KEY}\nCURRENT_STEP=S\n${body}\necho END`);
    expect(r.stdout).toMatch(WAIT_LINE);
    expect(r.stdout).toContain(`Waiting for ${what} (at most`);
    expect(reports(r.log)).toContain(`report S|waiting|${what}|${limit}`);
  });
});

describe('the two waits the install cannot go on without: no skip key, a clear stop at the limit', () => {
  /** read_skip_key must never be asked: if it were, S would be "pressed". */
  const KEY_PRESSED = `${REPORT}\nread_skip_key() { echo "asked for S" >> "$STUB_LOG"; return 0; }`;

  it('the old runner stopping (W9): says it cannot be skipped, ignores S, goes on once it has stopped', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${KEY_PRESSED}
CURRENT_STEP="Old runner"
stop_legacy_services() { :; }; kill() { :; }
# legacy_pids runs in a subshell: count its calls in a file. The process is gone from the fourth call on.
legacy_pids() { echo x >> "$HOME/pid-calls"; [ "$(wc -l < "$HOME/pid-calls")" -le 3 ] && echo 4242; return 0; }
stop_legacy_runner; echo "rc=$? result=$WAIT_RESULT"`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      'Waiting for the old Guildwise app to stop (at most 10 seconds). This step cannot be skipped; Ctrl+C stops the install.',
    );
    expect(r.stdout).not.toContain('Press S');
    expect(r.stdout).toContain('rc=0 result=done');
    expect(r.log).not.toContain('asked for S');
    expect(reports(r.log)).toEqual(['report Old runner|waiting|the old Guildwise app to stop|10']);
  });

  it('the old runner stopping (W9): at the limit the install stops with how to finish, reported as failed', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${KEY_PRESSED}
CURRENT_STEP="Old runner"
stop_legacy_services() { :; }; legacy_pids() { echo 4242; }; kill() { :; }
stop_legacy_runner; echo AFTER`,
    );
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('AFTER');
    expect(r.stdout).toContain('This step cannot be skipped; Ctrl+C stops the install.');
    expect(r.stderr).toContain(
      'The old Guildwise app is still running (process 4242) after 10 seconds; setup cannot go on while it runs.',
    );
    expect(r.stderr).toContain(
      'Stop the old Guildwise app yourself (or restart the computer), then run the command again.',
    );
    expect(r.log).not.toContain('asked for S');
    const sent = reports(r.log);
    expect(sent[0]).toBe('report Old runner|waiting|the old Guildwise app to stop|10');
    expect(sent).toContainEqual(
      expect.stringMatching(/^report Old runner\|fail\|The old Guildwise app is still running/),
    );
    expect(sent.some((l) => l.includes('|skipped|'))).toBe(false);
  });

  it('the Command Line Tools (W12, Mac): says it cannot be skipped, ignores S, goes on once they are there', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${KEY_PRESSED}
interactive() { return 0; }
OPT_SKIP_BASELINE=0
n=0; xcode-select() { [ "$1" = -p ] || return 0; n=$((n+1)); [ "$n" -ge 4 ]; }
CURRENT_STEP=X
install_xcode_clt; echo "rc=$?"`,
      { os: 'macos' },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      'Waiting for the Command Line Tools installer to finish (at most 30 minutes). This step cannot be skipped; Ctrl+C stops the install.',
    );
    expect(r.stdout).not.toContain('Press S');
    expect(r.stdout).toContain('The Xcode Command Line Tools are installed');
    expect(r.stdout).toContain('rc=0');
    expect(r.log).not.toContain('asked for S');
  });

  it('the Command Line Tools (W12, Mac): at the limit the install stops with how to finish, reported as failed', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${KEY_PRESSED}
interactive() { return 0; }
OPT_SKIP_BASELINE=0
xcode-select() { return 1; }
CURRENT_STEP=X
install_xcode_clt; echo AFTER`,
      { os: 'macos' },
    );
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('AFTER');
    expect(r.stdout).toContain(
      'Waiting for the Command Line Tools installer to finish (at most 30 minutes). This step cannot be skipped; Ctrl+C stops the install.',
    );
    expect(r.stderr).toContain(
      'The Xcode Command Line Tools are not installed yet (waited 30 minutes); the install cannot go on without them.',
    );
    expect(r.stderr).toContain(
      'Finish the Command Line Tools install (or run `xcode-select --install`), then run the command again.',
    );
    expect(r.log).not.toContain('asked for S');
    const sent = reports(r.log);
    expect(sent).toContain('report X|waiting|the Command Line Tools installer to finish|1800');
    expect(sent).toContain(
      'report X|fail|The Xcode Command Line Tools are not installed yet (waited 30 minutes); the install cannot go on without them.|',
    );
    expect(sent.some((l) => l.includes('|skipped|'))).toBe(false);
  });
});

describe('the projects wait', () => {
  it('the projects (W6): S stops the wait, the install goes on and the projects carry on by themselves', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${REPORT}
read_skip_key() { return 0; }
runner() { if [ "$1 $2" = "ready --help" ]; then echo "ready --wait"; return 0; fi; exec sleep 30; }
CURRENT_STEP="Preparing your projects"
wait_for_projects; echo "rc=$? state=$PROJECTS_STATE"`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      'Waiting for your projects to be cloned and prepared (it carries on by itself after that) (at most 15 minutes). Press S to skip.',
    );
    expect(r.stdout).toContain('rc=0 state=preparing');
    expect(reports(r.log)).toContain(
      'report Preparing your projects|skipped|you pressed S; it carries on by itself|',
    );
  });

  it('the projects (W6): a finished runner ready keeps its lines and exit code', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${REPORT}
read_skip_key() { return 1; }
runner() { if [ "$1 $2" = "ready --help" ]; then echo "ready --wait"; return 0; fi; printf 'ok    web: ready\\n'; return 0; }
wait_for_projects; echo "rc=$? state=$PROJECTS_STATE"`,
    );
    expect(r.stdout).toContain('rc=0 state=ready');
    expect(reports(r.log)).toContain('report doctor:web|ok|ready|');
  });
});

describe('the sign-ins: connect_step maps the runner exit codes', () => {
  const RUNNER = (rc: number, help = '--terminal  --code-timeout <seconds>') =>
    `${REPORT}
runner() { if [ "$1 $2" = "connect --help" ]; then echo "${help}"; return 0; fi; return 0; }
connect_runner() { echo "connect_runner $*" >> "$STUB_LOG"; return ${rc}; }
interactive() { return 0; }
app_install() { return 1; }
CURRENT_STEP="Connect your code"`;

  it.each([
    [0, 'ok', 'Your code is connected'],
    [5, 'skipped', 'you pressed S'],
    [3, 'skipped', 'nothing came within the time limit'],
    [6, 'skipped', 'GitHub did not answer'],
    [2, 'fail', 'not signed in'],
  ])('exit %i: %s (%s); the installer goes on', (rc, status, detail) => {
    setup = shHome();
    const r = runSh(
      setup,
      `${RUNNER(rc)}\nconnect_code; echo "rc=$?"; printf 'listed=%s\\n' "\${SKIPPED[@]}"`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('rc=0');
    expect(r.log).toContain('connect_runner github --terminal');
    const rs = reports(r.log);
    expect(rs[0]).toBe(
      "report Connect your code|waiting|GitHub's sign-in code, then your approval in a browser|",
    );
    expect(rs).toContain(`report Connect your code|${status}|${detail}|`);
    if (rc !== 0)
      expect(r.stdout).toContain(
        `listed=Connect your code: ${setup.home}/.local/bin/guildwise-runner connect github --terminal (or in the app under Settings > Code hosting)`,
      );
    else expect(r.stdout).not.toContain('listed=Connect');
  });

  it('GitHub did not answer: says so and how to connect later', () => {
    setup = shHome();
    const r = runSh(setup, `${RUNNER(6)}\nconnect_code`);
    expect(r.stdout).toContain(
      `Skipped (GitHub did not answer). Later: ${setup.home}/.local/bin/guildwise-runner connect github --terminal (or in the app under Settings > Code hosting)`,
    );
  });

  it('Ctrl+C in the runner (exit 130) stops the whole installation', () => {
    setup = shHome();
    const r = runSh(setup, `${RUNNER(130)}\nconnect_code; echo AFTER`);
    expect(r.status).toBe(130);
    expect(r.stdout).not.toContain('AFTER');
  });

  it('an older runner (no --code-timeout): a stated 3-minute limit, no skip key', () => {
    setup = shHome();
    const r = runSh(setup, `${RUNNER(0, '--terminal')}\nconnect_code`);
    expect(r.log).toContain('connect_runner github --terminal --timeout 180');
    expect(r.stdout).toContain(
      "Waiting for GitHub's sign-in code, then your approval in a browser (at most 3 minutes). This version of the Guildwise app has no skip key",
    );
    expect(reports(r.log)).toContain(
      "report Connect your code|waiting|GitHub's sign-in code, then your approval in a browser|180",
    );
  });

  it('a dedicated runner: the later command runs as the runner account', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${RUNNER(5)}\nRUNNER_AS=x; RUNNER_NAME=guildwise-runner; RUNNER_HOME=/home/guildwise-runner; BIN_DIR=/home/guildwise-runner/.local/bin\nconnect_code`,
    );
    expect(r.stdout).toContain(
      'Later: sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner connect github --terminal',
    );
  });

  it('the AI sign-in of the runner account: a skip goes on and is listed', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${RUNNER(5)}
CURRENT_STEP="Sign in to your AI"
RUNNER_AS=x; RUNNER_NAME=guildwise-runner; RUNNER_HOME=/home/guildwise-runner
detect_ai_signins() { :; }; claude_signed_in() { return 1; }; choose_ai_provider() { return 1; }; connect_supported() { return 0; }
sign_in_runner_user; echo "rc=$?"; printf 'listed=%s\\n' "\${SKIPPED[@]}"`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toContain('connect_runner ai --terminal');
    expect(reports(r.log)).toContain('report Sign in to your AI|skipped|you pressed S|');
    expect(r.stdout).toContain('listed=Sign in to your AI: sudo -u guildwise-runner');
  });
});

describe('steps switched off and the summary', () => {
  it('GUILDWISE_SKIP_GITHUB=1 is reported off', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${REPORT}\napp_install() { return 1; }\nCURRENT_STEP="Connect your code"\nconnect_code`,
      {
        env: { GUILDWISE_SKIP_GITHUB: '1' },
      },
    );
    expect(reports(r.log)).toEqual(['report Connect your code|off|GUILDWISE_SKIP_GITHUB=1|']);
  });

  it('GUILDWISE_SKIP_CLAUDE=1 is reported off', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${REPORT}\napp_install() { return 1; }\nRUNNER_AS=""\nCURRENT_STEP="Sign in to your AI"\nsign_in_to_claude`,
      { env: { GUILDWISE_SKIP_CLAUDE: '1' } },
    );
    expect(reports(r.log)).toEqual(['report Sign in to your AI|off|GUILDWISE_SKIP_CLAUDE=1|']);
  });

  it('macOS --docker none: "Checking Docker" is off, not done', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${REPORT}\nparse_flags "$@"\nCURRENT_STEP="Checking Docker"\nwait_for_docker_desktop`,
      { os: 'macos', args: ['--docker', 'none'] },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Off: --docker none');
    expect(reports(r.log)).toEqual(['report Checking Docker|off|--docker none|']);
  });

  it('Linux --docker none: the Docker report is off; another mode is ok', () => {
    setup = shHome();
    const none = runSh(
      setup,
      `${REPORT}\nparse_flags "$@"\nRUNNER_MODE=current; ADMIN_TOOLS_READY=0\npolicy_value() { [ "$1" = docker ] && echo none; return 0; }\napply_root_choices`,
      { args: ['--docker', 'none'] },
    );
    expect(none.status, none.stderr).toBe(0);
    expect(reports(none.log)).toContain('report Docker|off|--docker none|');
    const chosen = runSh(
      setup,
      `${REPORT}\nRUNNER_MODE=current; ADMIN_TOOLS_READY=0\npolicy_value() { [ "$1" = docker ] && echo none; return 0; }\napply_root_choices`,
    );
    expect(reports(chosen.log)).toContain('report Docker|off|chosen in setup|');
    const host = runSh(
      setup,
      `${REPORT}\nRUNNER_MODE=current; ADMIN_TOOLS_READY=0; OPT_ACCEPT_ROOT_EQ=1\npolicy_value() { [ "$1" = docker ] && echo host; return 0; }\ninstall_admin_tools() { :; }; run_admin() { :; }\napply_root_choices`,
    );
    expect(reports(host.log)).toContain('report Docker|ok|host|');
  });

  it('the summary lists every skipped step with how to finish it; the result stays success', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${REPORT}
app_install() { return 1; }
SKIPPED=("Connect your code: guildwise-runner connect github --terminal" "Checking Docker: start Docker Desktop")
summary; echo "rc=$?"`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('is ready.');
    expect(r.stdout).toContain('Not finished yet; you can finish each one later:');
    expect(r.stdout).toContain('    - Connect your code: guildwise-runner connect github --terminal');
    expect(r.stdout).toContain('    - Checking Docker: start Docker Desktop');
    expect(reports(r.log)).toContain('report summary|done|success|');
  });

  it('nothing skipped: no "Not finished yet" list', () => {
    setup = shHome();
    const r = runSh(setup, `${REPORT}\napp_install() { return 1; }\nsummary`);
    expect(r.stdout).not.toContain('Not finished yet');
  });
});

describe('the progress report', () => {
  const CURL = `server_curl() { for a in "$@"; do case "$a" in '{'*) echo "post $a" >> "$STUB_LOG" ;; esac; done; }`;

  it('sends limitSeconds only with waiting, and only a whole number', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${CURL}
report "Connect your code" waiting "GitHub's sign-in code" 30
report "Connect your code" skipped "you pressed S" 30
report "X" waiting "y" 1.5
report "X" waiting "y" 0`,
    );
    const posts = r.log.split('\n').filter((l) => l.startsWith('post '));
    expect(posts).toEqual([
      'post {"step":"Connect your code","status":"waiting","detail":"GitHub\'s sign-in code","limitSeconds":30}',
      'post {"step":"Connect your code","status":"skipped","detail":"you pressed S"}',
      'post {"step":"X","status":"waiting","detail":"y"}',
      'post {"step":"X","status":"waiting","detail":"y"}',
    ]);
  });

  it('the desktop app file maps waiting to running and skipped/off to ok', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `APP_PROGRESS="$HOME/p.jsonl"; : > "$APP_PROGRESS"
app_report "Checking Docker" off "--docker none"
app_report "Connect your code" waiting "x"
app_report "Connect your code" skipped "y"
cat "$APP_PROGRESS"`,
    );
    expect(r.stdout.trim().split('\n')).toEqual([
      '{"step":"tools","status":"ok","detail":"--docker none"}',
      '{"step":"Connect your code","status":"running","detail":"x"}',
      '{"step":"Connect your code","status":"ok","detail":"y"}',
    ]);
  });
});
