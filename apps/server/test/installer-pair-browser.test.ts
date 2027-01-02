import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renderBash } from '../src/installer/render.ts';
import { runSh, type ShSetup, shHome, shParams } from './helpers/installer-sh.ts';

/**
 * "Pair this browser" at the end of the install: the browser the installer opened is paired by comparing a check text
 * (the runner asks; only a yes pairs), and where a code is typed, the whole pasted command works too. The one-time link
 * is never on a command line: the opener gets a private file.
 */
let setup: ShSetup;
afterEach(() => setup?.cleanup());

const ID = '0123456789abcdef';
const TOKEN = 'A'.repeat(43);
const LINK = `http://127.0.0.1:47613/#pair=${TOKEN}`;

const STUB = (rc: number, extra = '') =>
  [
    'as_runner() { if [ "$1" = cat ]; then echo 47613; else echo "as_runner $*" >> "$STUB_LOG"; fi; }',
    'runner() {',
    '  echo "runner $*" >> "$STUB_LOG"',
    '  case "$*" in',
    '    "approvals --help") echo "  installer-link   a one-time link" ;;',
    `    "approvals installer-link") echo "${ID} ${LINK}" ;;`,
    '  esac',
    '}',
    // the opener gets a file: log its argument and whether the file holds the link with mode 600
    'xdg-open() { echo "xdg-open $*" >> "$STUB_LOG"; }',
    // runs after the opener: the private file holds the link, 600 in a 700 folder
    `pair_browser_installer() { echo "pair --installer $1" >> "$STUB_LOG"; f="$PAIR_OPEN_DIR/open.html"; [ -f "$f" ] && grep -q "#pair=" "$f" && echo "file-mode $(stat -c %a "$f") dir-mode $(stat -c %a "$PAIR_OPEN_DIR")" >> "$STUB_LOG"; return ${rc}; }`,
    'pair_browser() { echo "runner approvals pair $1" >> "$STUB_LOG"; }',
    'RUNNER_HOME=/home/guildwise-runner',
    'OPT_YES=0; interactive() { return 0; }',
    extra,
  ].join('\n');

describe('installer: the browser the installer opened is paired by a check text', () => {
  it('opens a private file (never the token on a command line) and lets the runner ask; a yes pairs', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${STUB(0)}\nask_text() { echo "ASKED" >> "$STUB_LOG"; echo ""; }\nopen_approvals_page; echo "left=$(ls -d "$HOME"/guildwise-pairing.* 2>/dev/null | wc -l)"`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toContain('runner approvals installer-link');
    expect(r.log).toMatch(/xdg-open \S+\/guildwise-pairing\.\w+\/open\.html/);
    expect(r.log).not.toMatch(/xdg-open \S*#/);
    expect(r.log).toContain('file-mode 600 dir-mode 700');
    expect(r.log).toContain(`pair --installer ${ID}`);
    // nothing typed: no code question
    expect(r.log).not.toContain('ASKED');
    expect(r.stdout).toContain('This browser can now open Approvals on this computer');
    expect(r.stdout).toContain('compare a short check text');
    // the file is gone after the step; the token never on screen on a desktop
    expect(r.stdout).toContain('left=0');
    expect(r.stdout).not.toContain(TOKEN);
  });

  it('not paired (no, timeout, Ctrl+C in the runner: exit 2): says so, asks no code, the install goes on', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${STUB(2)}\nask_text() { echo "ASKED" >> "$STUB_LOG"; echo ""; }\nopen_approvals_page; echo after`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Not paired. Open http://127.0.0.1:47613/ any time');
    expect(r.stdout).not.toContain('can now open Approvals');
    expect(r.log).not.toContain('ASKED');
    expect(r.stdout).toContain('after');
  });

  it('no page came (Enter, or 3 minutes: exit 3): goes on to the code prompt, which takes the pasted command', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${STUB(3)}\nask_text() { echo 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner approvals pair k7m2-q9 '; }\nopen_approvals_page`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).toContain('runner approvals pair K7M2-Q9');
  });

  it('WSL (no opener): prints the one-time link on this screen only, never reports it', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${STUB(0)}\nunset -f xdg-open; have() { [ "$1" != xdg-open ] && [ "$1" != open ] && command -v "$1" >/dev/null; }\nWSL_DISTRO_NAME=Guildwise\nreport() { echo "report $*" >> "$STUB_LOG"; }\nopen_approvals_page`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(LINK);
    expect(
      r.log
        .split('\n')
        .filter((l) => l.startsWith('report'))
        .join('\n'),
    ).not.toContain(TOKEN);
    expect(r.log).toContain(`pair --installer ${ID}`);
  });

  it('an older runner (no installer-link) gets the code prompt as before', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${STUB(0, 'runner() { echo "runner $*" >> "$STUB_LOG"; }')}\nask_text() { echo k7m2-q9; }\nopen_approvals_page`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).not.toContain('installer-link');
    expect(r.log).toContain('xdg-open http://127.0.0.1:47613/');
    expect(r.log).toContain('runner approvals pair K7M2-Q9');
  });

  it('a link that is not the expected shape is not opened', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${STUB(0, 'runner() { echo "runner $*" >> "$STUB_LOG"; case "$*" in "approvals --help") echo installer-link ;; "approvals installer-link") echo "0123456789abcdef http://evil.example/#pair=x" ;; esac; }')}\nask_text() { echo ""; }\nopen_approvals_page`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.log).not.toContain('pair --installer');
    expect(r.log).not.toContain('evil');
  });
});

describe('installer: pair_code_from takes the code from a typed code or the pasted command', () => {
  const CASES: ReadonlyArray<[string, string]> = [
    ['K7M2-Q9', 'K7M2-Q9'],
    ['k7m2-q9', 'K7M2-Q9'],
    ['   K7M2-Q9  ', 'K7M2-Q9'],
    ['"K7M2-Q9"', 'K7M2-Q9'],
    ["'k7m2-q9'", 'K7M2-Q9'],
    ['guildwise-runner approvals pair K7M2-Q9', 'K7M2-Q9'],
    [
      'sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner approvals pair K7M2-Q9',
      'K7M2-Q9',
    ],
    ['wsl -d Guildwise -u guildwise-runner -- guildwise-runner approvals pair K7M2-Q9', 'K7M2-Q9'],
    ['; rm -rf ~', ''],
    ['*', ''],
    ['', ''],
  ];
  it('gives the same answers as the shared pairCodeFrom', () => {
    setup = shHome();
    const script = CASES.map(
      ([input], i) =>
        `printf '%s\\n' "${i}=[$(pair_code_from ${JSON.stringify(input).replace(/`/g, '\\`')})]"`,
    ).join('\n');
    const r = runSh(setup, `cd "$HOME"; touch K7M2-Q9.txt\n${script}`);
    expect(r.status, r.stderr).toBe(0);
    CASES.forEach(([, want], i) => {
      expect(r.stdout).toContain(`${i}=[${want}]`);
    });
  });

  it('input with no code keeps the existing error and runs nothing', () => {
    setup = shHome();
    const r = runSh(
      setup,
      `${STUB(3)}\nn=0; ask_text() { n=$((n+1)); [ $n = 1 ] && echo 'guildwise-runner approvals pair' || echo ''; }\nopen_approvals_page`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('That is not a pairing code (like K7M2-Q9).');
    expect(r.log).not.toMatch(/runner approvals pair [A-Z0-9]/);
  });
});

describe('installer templates: the pairing flow is in the shared bash part', () => {
  it('the rendered bash installer has the installer pairing and the paste-tolerant prompt', () => {
    const sh = renderBash('linux', shParams);
    expect(sh).toContain('approvals installer-link');
    expect(sh).toContain('approvals pair --installer');
    expect(sh).toContain('pair_code_from');
    expect(sh).toContain('umask 077');
    expect(sh).not.toMatch(/(xdg-open|open) "\$\{link\}"/);
  });

  it('windows.ps1 has no pairing prompt of its own (it runs this same step inside WSL)', () => {
    const ps = readFileSync(join(__dirname, '../src/installer/templates/windows.ps1'), 'utf8');
    expect(ps).not.toMatch(/approvals pair/);
    expect(ps).not.toMatch(/pairing code the page shows/i);
  });
});
